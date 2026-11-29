package route

import "testing"

// ZViewer 的浏览器客户端同一时刻只保留一路上游画面：一旦控制器开始直连收敛，
// 观众那边正在工作的中继就已经被拆掉了。收敛失败后如果控制器还认为中继边
// Usable/PhysicalActive，selectNextChild 就再也不会挑中这个观众——现场表现是
// 「中继连通过、然后一直黑屏，直到观众重进房间」。
//
// 这个用例锁住两件事：
//  1. 收敛超时后那条中继边必须被判废，Reconcile 要能重新为它分配上游；
//  2. 重新分配时必须还能拿到 SFU 候选——旧连接作废会把 (childSession, hostSession)
//     这一格机会账本一起耗尽，所以恢复路径必须显式归还中继机会。
func TestFailedDirectConvergenceRestoresRelayForSingleIncomingClients(t *testing.T) {
	routes := newController(2, Options{SfuEnabled: true, RelayRestoreAfterDirectFailure: true})
	routes.hydrateHostPublication("publication_generation", res("publication_resource"), "")
	addViewer(routes, A, 0, nil)
	routes.hydrateEdge(A, sfuEdge("publication_generation", "a_sfu", "a_subscription"))

	convergence := must(t, routes.Reconcile(0).Operation)
	eq(t, convergence.Reason, DemandDirectConvergence)
	eq(t, convergence.ChildPeerID, A)
	beginOperation(t, routes, BeginInput{NowMs: 1, ConnectionID: "a_from_host", Reservation: direct()})

	eq(t, routes.OperationExpired(convergence.DeadlineAtMs).Accepted, true)

	// 中继边被判废（物理连接已经没了，只是控制器还没意识到）。
	edge, _ := routes.upstreamByViewer.Get(A)
	if edge == nil || edge.Usable {
		t.Fatalf("expected the displaced relay edge to be invalidated, got %+v", edge)
	}

	// 下一轮必须重新装中继，而不是原地停住。
	restored := must(t, routes.Reconcile(convergence.DeadlineAtMs+1).Operation)
	eq(t, restored.ChildPeerID, A)
	if got := restored.Candidates[0].Tuple; got.Kind != UpstreamSfu || got.Publication != PublicationReuse {
		t.Fatalf("expected sfu:reuse to head the restored candidates, got %+v", got)
	}
	prepared := beginOperation(t, routes, BeginInput{
		NowMs: convergence.DeadlineAtMs + 2, ConnectionID: "a_sfu_reuse", Reservation: sfuReuse("a_subscription"),
	})
	guard := guardFor(A, prepared.Current.Revision, "a_sfu_reuse")
	eq(t, routes.CandidateReady(guard, convergence.DeadlineAtMs+3, nil, CandidateProof{}).Accepted, true)
	restoredEdge := edgeOf(t, routes, A)
	eq(t, restoredEdge.Kind, UpstreamSfu)
	eq(t, restoredEdge.ConnectionID, "a_sfu_reuse")
	eq(t, restoredEdge.Usable, true)
}

// 默认（上游参考客户端，可以并行保留中继）语义不变：收敛失败不动中继边。
func TestFailedDirectConvergenceKeepsRelayForOverlappingClients(t *testing.T) {
	routes := newController(2, Options{SfuEnabled: true})
	routes.hydrateHostPublication("publication_generation", res("publication_resource"), "")
	addViewer(routes, A, 0, nil)
	routes.hydrateEdge(A, sfuEdge("publication_generation", "a_sfu", "a_subscription"))

	convergence := must(t, routes.Reconcile(0).Operation)
	eq(t, convergence.Reason, DemandDirectConvergence)
	beginOperation(t, routes, BeginInput{NowMs: 1, ConnectionID: "a_from_host", Reservation: direct()})
	routes.OperationExpired(convergence.DeadlineAtMs)

	edge := edgeOf(t, routes, A)
	eq(t, edge.Kind, UpstreamSfu)
	eq(t, edge.ConnectionID, "a_sfu")
	eq(t, edge.Usable, true)
}
