package inputroute

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/sctp"
	"github.com/pion/webrtc/v4"
)

func TestClosedDownstreamBindingAllowsReplacement(t *testing.T) {
	received := make(chan Packet, 10)
	relay := New(func(_ string, p Packet, _ func() bool) { received <- p })
	defer relay.Close()
	oldSend, oldChannel := inputChannelPair(t)
	oldLoss := relay.AttachDown("same-edge", oldChannel)
	oldPacket := Packet{ID: strings.Repeat("a", 32), Epoch: strings.Repeat("b", 32), Data: "old"}
	send(oldSend, oldPacket)
	if p := receiveInputPacket(t, received); p != oldPacket {
		t.Fatalf("old packet = %+v", p)
	}
	released, closed := make(chan struct{}), make(chan struct{})
	var once sync.Once
	release := func() { once.Do(func() { close(released) }) }
	defer release()
	// Hold the actual SCTP callback after its channel has entered Closed.
	oldChannel.OnClose(func() {
		<-released
		relay.loseDown("same-edge", oldChannel, true)
		close(closed)
	})
	if err := oldSend.Close(); err != nil {
		t.Fatal(err)
	}
	waitInputChannel(t, "old SCTP closes", func() bool { return oldChannel.ReadyState() == webrtc.DataChannelStateClosed })
	newSend, newChannel := inputChannelPair(t)
	relay.AttachDown("same-edge", newChannel)
	if p := receiveInputPacket(t, received); p != (Packet{ID: oldPacket.ID, Epoch: oldPacket.Epoch, Closed: true}) {
		t.Fatalf("old endpoint was not retired: %+v", p)
	}
	packet := Packet{ID: strings.Repeat("c", 32), Epoch: strings.Repeat("d", 32), Data: "new"}
	checkReplacement := func() {
		t.Helper()
		send(newSend, packet)
		if p := receiveInputPacket(t, received); p != packet {
			t.Fatalf("replacement packet = %+v", p)
		}
	}
	checkReplacement()
	release()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("old OnClose did not finish")
	}
	checkReplacement() // Late cleanup must not detach the replacement.
	oldLoss()
	checkReplacement() // A queued ICE loss also belongs only to the old channel.
	_, duplicate := inputChannelPair(t)
	relay.AttachDown("same-edge", duplicate)
	waitInputChannel(t, "live duplicate rejected", func() bool { return duplicate.ReadyState() == webrtc.DataChannelStateClosed })
	checkReplacement()
}

func TestBranchLossRetiresEveryUnclosedEpoch(t *testing.T) {
	for _, oldClosed := range []bool{false, true} {
		t.Run(map[bool]string{false: "late-old-data", true: "late-old-closure"}[oldClosed], func(t *testing.T) {
			received := make(chan Packet, 10)
			relay := New(func(_ string, p Packet, _ func() bool) { received <- p })
			defer relay.Close()
			viewer, branch := inputChannelPair(t)
			loseBranch := relay.AttachDown("shared-branch", branch)
			old := Packet{ID: strings.Repeat("a", 32), Epoch: strings.Repeat("b", 32), Data: "old"}
			current := Packet{ID: old.ID, Epoch: strings.Repeat("c", 32), Data: "current"}
			// Two routes may converge on this leg. The old longer route's last
			// packet can follow a newer epoch without becoming current at Host.
			for _, p := range []Packet{old, current, old} {
				send(viewer, p)
				if got := receiveInputPacket(t, received); got != p {
					t.Fatalf("relayed packet = %+v, want %+v", got, p)
				}
			}
			if oldClosed {
				p := Packet{ID: old.ID, Epoch: old.Epoch, Closed: true}
				send(viewer, p)
				if got := receiveInputPacket(t, received); got != p {
					t.Fatalf("old closure = %+v", got)
				}
			}
			loseBranch()
			retired := map[string]bool{}
			for len(received) > 0 {
				p := <-received
				if p.ID != current.ID || !p.Closed {
					t.Fatalf("branch retirement = %+v", p)
				}
				retired[p.Epoch] = true
			}
			if !retired[current.Epoch] || retired[old.Epoch] == oldClosed {
				t.Fatalf("retired epochs = %v, old already closed = %v", retired, oldClosed)
			}
		})
	}
}

func TestBranchLossRetiresOverlappingEpochsWithoutInterruptingInput(t *testing.T) {
	// One more than the old per-branch cutoff.
	const epochCount = 129
	received := make(chan Packet, epochCount+1)
	relay := New(func(_ string, p Packet, _ func() bool) { received <- p })
	defer relay.Close()
	viewer, branch := inputChannelPair(t)
	loseBranch := relay.AttachDown("branch", branch)
	tracked := make(map[string]Packet)
	for i := range epochCount {
		p := Packet{ID: fmt.Sprintf("%032x", i%20), Epoch: fmt.Sprintf("%032x", i), Data: "input"}
		send(viewer, p)
		if got := receiveInputPacket(t, received); got != p {
			t.Fatalf("epoch %d: got %+v, want %+v", i, got, p)
		}
		tracked[p.Epoch] = p
	}
	loseBranch()
	for range epochCount {
		closed := receiveInputPacket(t, received)
		p, ok := tracked[closed.Epoch]
		if !ok || !closed.Closed || closed.ID != p.ID {
			t.Fatalf("unexpected branch retirement: %+v", closed)
		}
		delete(tracked, closed.Epoch)
	}
	if branch.ReadyState() != webrtc.DataChannelStateOpen {
		t.Fatal("input channel did not survive transient branch loss")
	}
}

func TestResetDownInvalidatesReadBindingAcrossSameEpoch(t *testing.T) {
	permits := make(chan func() bool, 4)
	relay := New(func(_ string, _ Packet, current func() bool) { permits <- current })
	defer relay.Close()
	viewer, branch := inputChannelPair(t)
	relay.AttachDown("branch", branch)
	p := Packet{ID: strings.Repeat("a", 32), Epoch: strings.Repeat("b", 32), Data: "input"}
	readPermit := func() func() bool {
		t.Helper()
		send(viewer, p)
		select {
		case current := <-permits:
			return current
		case <-time.After(2 * time.Second):
			t.Fatal("missing root delivery")
			return nil
		}
	}
	old := readPermit()
	if !old() || !relay.ResetDown("branch", branch) {
		t.Fatal("current input binding was unavailable")
	}
	current := readPermit() // The same epoch can send a fresh request after ICE recovery.
	if old() || !current() {
		t.Fatal("re-registering the same epoch revived a pre-loss delivery")
	}
	if relay.ResetDown("branch", viewer) || !current() {
		t.Fatal("another physical channel retired the current binding")
	}
}

func TestRelayRetiresChildEpochWhileUpstreamUnavailable(t *testing.T) {
	received := make(chan Packet, 8)
	root := New(func(_ string, p Packet, _ func() bool) { received <- p })
	defer root.Close()
	relay := New(nil)
	defer relay.Close()
	up, rootLeg := inputChannelPair(t)
	relay.AttachUp(up)
	root.AttachDown("relay", rootLeg)
	leaf, child := inputChannelPair(t)
	states := make(chan Packet, 8)
	leaf.OnMessage(func(message webrtc.DataChannelMessage) {
		if p, ok := decode(message); ok && p.Ready != nil {
			states <- p
		}
	})
	relay.AttachDown("leaf", child)
	waitReady := func(ready bool) {
		t.Helper()
		for *receiveInputPacket(t, states).Ready != ready {
		}
	}
	waitReady(true)
	old := Packet{ID: strings.Repeat("a", 32), Epoch: strings.Repeat("b", 32), Data: "old"}
	send(leaf, old)
	if got := receiveInputPacket(t, received); got != old {
		t.Fatalf("initial input = %+v", got)
	}
	root.Reply(Packet{Ready: boolPointer(false)})
	waitReady(false)
	fresh := Packet{ID: old.ID, Epoch: strings.Repeat("c", 32), Data: "fresh"}
	closed := Packet{ID: old.ID, Epoch: old.Epoch, Closed: true}
	send(leaf, fresh)
	send(leaf, closed)
	if got := receiveInputPacket(t, received); got != closed {
		t.Fatalf("while unavailable, wanted retirement, got %+v", got)
	}
	root.Reply(Packet{Ready: boolPointer(true)})
	waitReady(true)
	send(leaf, fresh)
	if got := receiveInputPacket(t, received); got != fresh {
		t.Fatalf("recovered relay input = %+v", got)
	}
}

func TestInputReplyWriteFailureRetiresOnlyFailedLeg(t *testing.T) {
	root := New(func(string, Packet, func() bool) {})
	defer root.Close()
	relay := New(nil)
	defer relay.Close()
	upstream, rootLeg := inputChannelPairWithLocalMessageLimit(t, 256)
	relay.AttachUp(upstream)
	root.AttachDown("relay", rootLeg)

	leaf, childLeg := inputChannelPair(t)
	leafMessages := make(chan Packet, 8)
	leaf.OnMessage(func(message webrtc.DataChannelMessage) {
		if packet, ok := decode(message); ok {
			leafMessages <- packet
		}
	})
	relay.AttachDown("leaf", childLeg)
	for {
		packet := receiveInputPacket(t, leafMessages)
		if packet.Ready != nil && *packet.Ready {
			break
		}
	}

	healthy, healthyLeg := inputChannelPair(t)
	replies := make(chan Packet, 8)
	healthy.OnMessage(func(message webrtc.DataChannelMessage) {
		if packet, ok := decode(message); ok && packet.Ready == nil {
			replies <- packet
		}
	})
	root.AttachDown("healthy", healthyLeg)

	// A real Pion write rejects this small relay packet against the injected
	// receive limit advertised by upstream. Production uses a larger limit.
	reply := Packet{ID: strings.Repeat("a", 32), Epoch: strings.Repeat("b", 32), Data: strings.Repeat("x", 256)}
	data, err := json.Marshal(reply)
	if err != nil {
		t.Fatal(err)
	}
	waitInputChannel(t, "initial readiness did not drain", func() bool {
		return rootLeg.BufferedAmount() == 0
	})
	if err := rootLeg.SendText(string(data)); !errors.Is(err, sctp.ErrOutboundPacketTooLarge) {
		t.Fatalf("expected Pion to reject the reply before enqueue, got %v", err)
	}
	if rootLeg.ReadyState() != webrtc.DataChannelStateOpen || rootLeg.BufferedAmount() != 0 {
		t.Fatal("injected write failure closed the input leg or enqueued the rejected reply")
	}
	root.Reply(reply)
	if got := receiveInputPacket(t, replies); got != reply {
		t.Fatalf("healthy input leg got %+v", got)
	}
	packet := receiveInputPacket(t, leafMessages)
	if packet.Ready == nil || *packet.Ready {
		t.Fatalf("leaf did not lose readiness: %+v", packet)
	}
	if rootLeg.Transport().State() != webrtc.SCTPTransportStateConnected || leaf.ReadyState() != webrtc.DataChannelStateOpen {
		t.Fatal("input write failure retired the shared transport or the leaf's own channel")
	}
}

func receiveInputPacket(t *testing.T, packets <-chan Packet) Packet {
	t.Helper()
	select {
	case p := <-packets:
		return p
	case <-time.After(2 * time.Second):
		t.Fatal("no relayed input packet")
		return Packet{}
	}
}

func waitInputChannel(t *testing.T, label string, ready func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if ready() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal(label)
}

func inputChannelPair(t *testing.T) (*webrtc.DataChannel, *webrtc.DataChannel) {
	t.Helper()
	return inputChannelPairWithLocalMessageLimit(t, 0)
}

func inputChannelPairWithLocalMessageLimit(t *testing.T, maxMessageSize uint32) (*webrtc.DataChannel, *webrtc.DataChannel) {
	t.Helper()
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	localSettings := settings
	localSettings.SetSCTPMaxMessageSize(maxMessageSize)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(localSettings))
	a, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close() })
	receiverAPI := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	b, err := receiverAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Close() })
	remote := make(chan *webrtc.DataChannel, 1)
	b.OnDataChannel(func(c *webrtc.DataChannel) { remote <- c })
	local, err := a.CreateDataChannel(Label, nil)
	if err != nil {
		t.Fatal(err)
	}
	offer, err := a.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gather := webrtc.GatheringCompletePromise(a)
	if err = a.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gather:
	case <-time.After(5 * time.Second):
		t.Fatal("offer gather")
	}
	if err = b.SetRemoteDescription(*a.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	answer, err := b.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gather = webrtc.GatheringCompletePromise(b)
	if err = b.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gather:
	case <-time.After(5 * time.Second):
		t.Fatal("answer gather")
	}
	if err = a.SetRemoteDescription(*b.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	var other *webrtc.DataChannel
	select {
	case other = <-remote:
	case <-time.After(5 * time.Second):
		t.Fatal("remote data channel")
	}
	waitInputChannel(t, "SCTP opens", func() bool {
		return local.ReadyState() == webrtc.DataChannelStateOpen && other.ReadyState() == webrtc.DataChannelStateOpen
	})
	return local, other
}
