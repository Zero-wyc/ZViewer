package whip

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// signalMessage 是 Piik 下行消息里 WHIP 虚拟会话关心的字段子集
//
// 服务端消息经过严格 schema 校验，客户端只需按 JSON 形状读取，不参与写侧协议校验
type signalMessage struct {
	Type                  string            `json:"type"`
	PeerID                string            `json:"peerId"`
	ShareGeneration       string            `json:"shareGeneration"`
	Revision              int64             `json:"revision"`
	PublicationGeneration string            `json:"publicationGeneration"`
	ConnectionID          string            `json:"connectionId"`
	Kind                  string            `json:"kind"`
	Phase                 string            `json:"phase"`
	Assignment            *signalAssignment `json:"assignment"`
	Description           *signalSDP        `json:"description"`
	Candidate             *signalCandidate  `json:"candidate"`
	ActiveCount           *int              `json:"activeCount"`
	Code                  string            `json:"code"`
	Message               string            `json:"message"`
}

// signalAssignment 是 route-update 里与 WHIP 发布相关的字段子集
type signalAssignment struct {
	SFUPublicationGeneration *string `json:"sfuPublicationGeneration"`
}

type signalSDP struct {
	Type string `json:"type"`
	SDP  string `json:"sdp"`
}

type signalCandidate struct {
	Candidate        string  `json:"candidate"`
	SDPMid           *string `json:"sdpMid"`
	SDPMLineIndex    *int    `json:"sdpMLineIndex"`
	UsernameFragment *string `json:"usernameFragment"`
}

// signalClient 是一条到 Piik /signal 的进程内 WebSocket 连接
// 读循环常驻，所有消息进入队列，等待方按条件取，未匹配的消息保留不丢
type signalClient struct {
	conn    *websocket.Conn
	cancel  context.CancelFunc
	writeMu sync.Mutex

	pending []signalMessage
	inbox   chan signalMessage
	done    chan struct{}
	readErr error
	mu      sync.Mutex
}

func dialSignal(ctx context.Context, origin, ticket string) (*signalClient, error) {
	wsBase := "ws" + strings.TrimPrefix(origin, "http")
	if strings.HasPrefix(origin, "https") {
		wsBase = "wss" + strings.TrimPrefix(origin, "https")
	}
	url := wsBase + "/signal?site=" + ticket
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: map[string][]string{"Origin": {origin}},
	})
	if err != nil {
		return nil, fmt.Errorf("连接进程内信令失败: %w", err)
	}
	conn.SetReadLimit(4 << 20)
	clientCtx, cancel := context.WithCancel(context.Background())
	c := &signalClient{
		conn:   conn,
		cancel: cancel,
		inbox:  make(chan signalMessage, 256),
		done:   make(chan struct{}),
	}
	go func() {
		defer close(c.done)
		for {
			_, data, err := conn.Read(clientCtx)
			if err != nil {
				c.mu.Lock()
				c.readErr = err
				c.mu.Unlock()
				return
			}
			var message signalMessage
			if json.Unmarshal(data, &message) != nil {
				continue
			}
			if message.Type == "ping" || message.Type == "pong" {
				continue
			}
			select {
			case c.inbox <- message:
			case <-clientCtx.Done():
				return
			}
		}
	}()
	return c, nil
}

func (c *signalClient) send(v any) error {
	encoded, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return c.conn.Write(ctx, websocket.MessageText, encoded)
}

// next 取一条消息，优先消费此前被 waitFor 跳过的
func (c *signalClient) next(timeout time.Duration) (signalMessage, error) {
	if len(c.pending) > 0 {
		message := c.pending[0]
		c.pending = c.pending[1:]
		return message, nil
	}
	return c.nextInbox(timeout)
}

// nextInbox 只读网络队列，不看暂存区，避免 waitFor 反复取回刚跳过的消息
func (c *signalClient) nextInbox(timeout time.Duration) (signalMessage, error) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case message := <-c.inbox:
		return message, nil
	case <-c.done:
		// 读循环结束前可能还有排队消息
		select {
		case message := <-c.inbox:
			return message, nil
		default:
		}
		c.mu.Lock()
		err := c.readErr
		c.mu.Unlock()
		if err == nil {
			err = errors.New("信令连接已关闭")
		}
		return signalMessage{}, err
	case <-timer.C:
		return signalMessage{}, errors.New("等待信令消息超时")
	}
}

// waitFor 读取直到匹配条件；不匹配的消息暂存，供后续阶段继续消费
func (c *signalClient) waitFor(timeout time.Duration, match func(signalMessage) bool) (signalMessage, error) {
	// 先看此前暂存的消息，匹配即取走；剩余仍按原顺序保留
	for i, message := range c.pending {
		if match(message) {
			c.pending = append(c.pending[:i], c.pending[i+1:]...)
			return message, nil
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return signalMessage{}, errors.New("等待信令消息超时")
		}
		message, err := c.nextInbox(remaining)
		if err != nil {
			return signalMessage{}, err
		}
		if match(message) {
			return message, nil
		}
		c.pending = append(c.pending, message)
	}
}

func (c *signalClient) close() {
	if c == nil {
		return
	}
	c.cancel()
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = c.conn.Close(websocket.StatusNormalClosure, "session closed")
	_ = closeCtx
}
