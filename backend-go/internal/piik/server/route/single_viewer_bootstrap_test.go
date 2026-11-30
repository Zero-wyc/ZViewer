package route

import "testing"

// 诊断里有一个常见误读：把 SFU 当成「必须由某个能直连房主的观众当 carrier
// 才能推流」。实际上 carrier（DemandSfuBootstrap）只在房主**发布名额已满**时
// 才启用；房主自己还有一个空闲名额时，直接由房主向 SFU 发布。
//
// 这条用例锁两个行为：
//  1. 单观众、直连打不通时，中继不需要第三方载体；
//  2. 打不通的地址对必须被记账，下一轮直接轮到中继，而不是再试一次直连。
//
// 第 2 点曾经是缺陷：natPrediction 关掉后失败记账整条链变成空操作，
// 候选每轮都从同一个坏地址对重新开始。
func TestSingleViewerReachesSfuWithoutCarrier(t *testing.T) {
	routes := newController(1, Options{SfuEnabled: true, OperationTimeoutMs: 20_000})
	addViewer(routes, A, 1, ms(0))

	// 第一轮先试直连：房主是唯一上游。
	op := must(t, routes.Reconcile(0).Operation)
	eq(t, op.ChildPeerID, A)
	eq(t, op.Candidates[op.Cursor].Tuple, peerTuple(HOST))

	directAttempt := beginOperation(t, routes, BeginInput{
		NowMs: 1, ConnectionID: "failed_direct", Reservation: direct(),
	})
	eq(t, routes.CandidateFailed(guardFor(A, directAttempt.Current.Revision, "failed_direct"), 2).Accepted, true)

	// 直连打不通，房主自己向 SFU 发布——不需要任何观众当载体。
	next := must(t, routes.Reconcile(3).Operation)
	eq(t, next.ChildPeerID, A)
	eq(t, next.DemandPeerID, A)
	if next.Reason == DemandSfuBootstrap {
		t.Fatalf("单观众场景不该走 carrier bootstrap，reason=%q", next.Reason)
	}
	current := next.Candidates[next.Cursor]
	eq(t, current.Tuple.Kind, UpstreamSfu)
	eq(t, current.Tuple.Publication, PublicationCreate)
	// 发布者仍是房主，观众只是订阅方。
	eq(t, *current.EndpointTransition.ProducerPeerID, HOST)
}
