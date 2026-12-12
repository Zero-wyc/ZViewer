/**
 * 共享的媒体端点：一条边一个 RTCPeerConnection。
 *
 * 与语音的 `VoiceEndpoint` 同构，但共享只有**单向**媒体：父节点发、子节点收。
 * 所以这一层比语音简单——不需要「中间节点转发」，也不需要按 publication 拆轨。
 *
 * 拓扑完全由服务端的 `route-update` 决定：
 *  - `assignment.childPeerIds` 里有 candidate 的 childPeerId → 我是父，主动 offer；
 *  - `assignment.upstream` 指向某个 peer → 我是子，等对方 offer。
 *
 * 结算由**子节点**发起：PC 连上后发 `route-transport-connected`，服务端把它
 * 记成候选成功并把这条边广播成 active。父节点发这个没人认。
 */
import {
  type PiikClientMessage,
  type PiikIceConfig,
  type PiikRouteAssignment,
  type PiikRouteUpdate,
  type PiikServerMessage,
  type PiikServerSignalMessage,
  type PiikSfuConfigMessage,
  type PiikSfuSignalMessage,
  type PiikSignalPayload,
  type SfuMedia,
} from '../piik-signal/protocol.ts'
import type { EncoderHealthSample } from '../screen-sharing/core/encoder-health.ts'
import type { ShareEdgeStats } from '../screen-sharing/core/edge-stats.ts'
import {
  samplePeerQuality,
  type PeerQualityBaseline,
} from '../screen-sharing/core/peer-quality.ts'
import {
  sampleShareStats,
  type StatsBaseline,
} from '../screen-sharing/core/stats.ts'
import {
  configureVideoSender,
  type QualityProfile,
  type VideoSenderParameterReadback,
} from '../screen-sharing/core/quality.ts'
import {
  CONNECTION_LOG_LIMIT,
  candidateFromInit,
  describeCandidate,
  describeSelectedPair,
  type ConnectionLogEntry,
  type ConnectionLogLevel,
} from './connection-log.ts'
import type { VideoCodec } from './encoder-choice.ts'
import { t } from '../../i18n/index.ts'

export interface ShareEndpointHandlers {
  send: (message: PiikClientMessage) => boolean
  /** 这条边收到了远端媒体。 */
  onStream: (connectionId: string, stream: MediaStream) => void
  onStateChange: (connectionId: string, state: RTCPeerConnectionState) => void
  /**
   * 一条连接日志。不传就不收集——测试和不需要面板的调用方省掉这批事件，
   * 也不让日志数组常驻内存。
   */
  onLog?: (entry: ConnectionLogEntry) => void
}

interface Edge {
  pc: RTCPeerConnection
  connectionId: string
  /** 对端 peerId。 */
  remotePeerId: string
  /** 我是父节点（发起方）。 */
  offerer: boolean
  /** 最近一次 route-update 的版本，结算候选时原样带回。 */
  revision: number
  /** 远端描述还没到之前先攒着候选。 */
  pendingCandidates: RTCIceCandidateInit[]
  remoteReady: boolean
  /** 已发过 `route-ready`；一条边只结算一次。 */
  settled: boolean
  /** 已报过 `route-failed`。 */
  reported: boolean
  stream: MediaStream
}

/**
 * 一条 SFU 边：房主发布到服务器，或观众从服务器订阅。
 *
 * 与直连边分开存：直连的边按 `remotePeerId`/`offerer` 做换父与结算，
 * 而 SFU 边的对端永远是服务器，换父时不该被 `applyAssignment` 顺手关掉。
 * `connectionId` 由服务端给：发布端是发布代际，订阅端是订阅边，二者不同。
 */
interface SfuEdge {
  pc: RTCPeerConnection
  connectionId: string
  publicationGeneration: string
  /** `sfu-config` / offer 里的版本，结算时原样带回。 */
  revision: number
  role: 'publisher' | 'subscriber'
  pendingCandidates: RTCIceCandidateInit[]
  remoteReady: boolean
  /** 订阅端已发过 `route-ready`。 */
  settled: boolean
  stream: MediaStream
  /** 发布端最近一次声明的编码层，画质档变化时随 `kind:'media'` 更新。 */
  media: SfuMedia | null
}

/** 最近一次 SFU 候选：等 `sfu-config` / `sfu-signal` 到达后再开工。 */
interface SfuRoute {
  revision: number
  publicationGeneration: string
  connectionId: string
  /** 我是发布端（房主）还是订阅端（观众）。 */
  role: 'publisher' | 'subscriber'
}

/**
 * 一条出边的编码健康采样。
 *
 * `EncoderHealthSample` 是按连接判定的（基线、窗口），共享是多条边同时出，
 * 所以采样必须带上 `connectionId`——否则两条边的计数器会互相污染，
 * 心跳式的一高一低会让判据永远得不出结论。
 */
/** 观众等不到服务端 offer 时，隔多久补一次 `subscribe`。 */
const SFU_SUBSCRIBE_RETRY_MS = 3_000

export interface ShareHealthSample extends EncoderHealthSample {
  connectionId: string
}

export class ShareEndpoint {
  private iceConfig: PiikIceConfig
  private localStream: MediaStream | null
  private readonly handlers: ShareEndpointHandlers
  private readonly edges = new Map<string, Edge>()
  /** SFU 边：键是服务端给的 connectionId。 */
  private readonly sfuEdges = new Map<string, SfuEdge>()
  /** 等 sfu-config / sfu-signal 的 SFU 候选。 */
  private sfuRoute: SfuRoute | null = null
  /** 观众侧的补订阅定时器：服务端推 offer 丢了才用到。 */
  private sfuSubscribeTimer: ReturnType<typeof setTimeout> | null = null
  /** 上游推过来的流；观众当中转节点时，把它原样转给下游。 */
  private incoming: MediaStream | null = null
  /** 每条边的统计基线；边关掉就跟着丢，避免连接码复用后拿旧基线做差。 */
  private readonly statBaselines = new Map<string, StatsBaseline>()
  /** 出边的观众侧反馈基线（`remote-inbound-rtp`，房主才能拿到）。 */
  private readonly qualityBaselines = new Map<string, PeerQualityBaseline>()
  /** 当前上游（父）的 peerId；换父时用来判断哪条入边该关。 */
  private upstreamPeerId = ''
  private revision = 0
  private closed = false
  /** 房主是否暂停了共享：暂停期间新建的边也要立刻停发。 */
  private sendingPaused = false
  /** 最近的连接日志，面板晚于会话挂载时用来补历史。 */
  private readonly logEntries: ConnectionLogEntry[] = []
  private logSeq = 0
  /**
   * 发布用的视频编码。
   *
   * 服务端按 `media.codec` 校验实际轨的 mimeType（见 backend-go
   * `piik/media.go`），与 SDP 里协商出来的编码必须一致，所以它同时决定
   * codec 偏好顺序与 media 声明，不能只改其中一处。
   */
  private videoCodec: VideoCodec

  constructor(
    iceConfig: PiikIceConfig,
    localStream: MediaStream | null,
    handlers: ShareEndpointHandlers,
    videoCodec: VideoCodec = 'vp8'
  ) {
    this.iceConfig = iceConfig
    this.localStream = localStream
    this.handlers = handlers
    this.videoCodec = videoCodec
  }

  /** 本端发布用的编码：换编码要重新发布，调用方靠它判断。 */
  get publishedCodec(): VideoCodec {
    return this.videoCodec
  }

  setIceConfig(config: PiikIceConfig): void {
    this.iceConfig = config
  }

  /**
   * 记一条连接日志。
   *
   * `message` 是 i18n key（中文原文），`vars` 负责插值；`detail` 放不翻译的
   * 原始信息（连接 ID、错误码），复制日志时一并带走。只有接了 `onLog` 的
   * 调用方才会收到。
   */
  private log(
    level: ConnectionLogLevel,
    message: string,
    vars?: Record<string, string | number>,
    detail?: string
  ): void {
    const entry: ConnectionLogEntry = {
      id: ++this.logSeq,
      at: Date.now(),
      level,
      message,
    }
    if (vars) entry.vars = vars
    if (detail) entry.detail = detail
    this.logEntries.push(entry)
    if (this.logEntries.length > CONNECTION_LOG_LIMIT) this.logEntries.shift()
    this.handlers.onLog?.(entry)
  }

  /** 已记录的日志（面板挂载晚于会话时用来补历史）。 */
  connectionLog(): ConnectionLogEntry[] {
    return [...this.logEntries]
  }

  /**
   * 换本地推出去的流（换采集源 / 换分辨率）。
   *
   * 走 `replaceTrack` 而不是 `addTrack`：前者不重协商，观众端无感；
   * 后者会触发出价方重新 offer，四五个观众就是四五次重协商。
   * 首帧之前建的边可能还没有对应 sender（`addTrack` 时机早于视频轨），
   * 这种情况退化成 `addTrack`，由浏览器自己补一次协商。
   */
  async replaceLocalStream(stream: MediaStream | null): Promise<void> {
    this.localStream = stream
    if (!stream) return
    // 暂停中换源：只记住新流，别把轨挂回去——恢复时按当前流统一换上。
    if (this.sendingPaused) return
    const tracks = stream.getTracks()
    for (const edge of this.edges.values()) {
      if (!edge.offerer) continue
      for (const track of tracks) {
        const sender = edge.pc
          .getSenders()
          .find((item) => item.track?.kind === track.kind)
        if (sender) {
          try {
            await sender.replaceTrack(track)
          } catch {
            /* 连接已经关了 */
          }
          continue
        }
        try {
          edge.pc.addTrack(track, stream)
        } catch {
          /* 连接已经关了 */
        }
      }
    }
    // SFU 发布端换源同样走 replaceTrack，不重协商；共享的系统声音也跟着换。
    const video = tracks.find((track) => track.kind === 'video') ?? null
    const audio = tracks.find((track) => track.kind === 'audio') ?? null
    for (const edge of this.sfuEdges.values()) {
      if (edge.role !== 'publisher') continue
      for (const sender of edge.pc.getSenders()) {
        const kind = sender.track?.kind
        if (kind !== 'video' && kind !== 'audio') continue
        try {
          await sender.replaceTrack(kind === 'video' ? video : audio)
        } catch {
          /* 连接已经关了 */
        }
      }
      if (!video) continue
      const media = this.sfuMediaFor(video, null, audio)
      if (
        edge.media?.audio === media.audio &&
        edge.media?.layers[0]?.width === media.layers[0]?.width &&
        edge.media?.layers[0]?.height === media.layers[0]?.height
      ) {
        continue
      }
      edge.media = media
      this.sendSfuSignal(edge, { kind: 'media', media })
    }
  }

  /**
   * 把档位写到所有出边的发送参数上，并**回读**浏览器实际接受了什么。
   *
   * 不重采集也不重协商，只是让编码器改目标：`maxFramerate` 与
   * `scaleResolutionDownBy`（自动降档靠它把画面缩小，不重新采集——
   * 重开会弹一次画面选择器，观众端也会黑一帧）。码率不下发：屏幕共享
   * 不设上限，带宽由浏览器拥塞控制与中继的逐边 pacing 决定。
   *
   * 返回每条出边的回读结果：`setParameters` 只是请求，浏览器可以按自己的
   * 策略钉住帧率甚至忽略降采样。不回读就等于默认一切照办，用户看到的档位
   * 和真正发出去的画面会不一致，界面上还毫无提示。
   */
  async applyEncoding(
    profile: QualityProfile
  ): Promise<VideoSenderParameterReadback[]> {
    const readbacks: VideoSenderParameterReadback[] = []
    for (const edge of this.edges.values()) {
      if (!edge.offerer) continue
      for (const sender of edge.pc.getSenders()) {
        if (sender.track?.kind !== 'video') continue
        try {
          readbacks.push(await configureVideoSender(sender, profile))
        } catch {
          /* 浏览器不接受这组参数，或连接已经关了：不该让调用方当成失败 */
        }
      }
    }
    // 中转时房主的编码器只挂在 sfu 发布边上。画质档换了要同时做两件事：
    // 把新参数设到 sender，再把新的层尺寸报给服务端——带宽按声明分配，
    // 不更新的话服务端还在按旧分辨率留余量。
    for (const edge of this.sfuEdges.values()) {
      if (edge.role !== 'publisher') continue
      const sender = edge.pc
        .getSenders()
        .find((item) => item.track?.kind === 'video')
      if (!sender) continue
      try {
        readbacks.push(await configureVideoSender(sender, profile))
      } catch {
        /* 同上 */
      }
      const audioSender = edge.pc
        .getSenders()
        .find((item) => item.track?.kind === 'audio')
      const media = this.sfuMediaFor(
        sender.track,
        profile.resolution,
        audioSender?.track ?? null
      )
      const previous = edge.media?.layers[0]
      if (
        previous &&
        previous.width === media.layers[0]?.width &&
        previous.height === media.layers[0]?.height
      ) {
        continue
      }
      edge.media = media
      this.sendSfuSignal(edge, { kind: 'media', media })
    }
    return readbacks
  }

  /**
   * 每条出边采一次编码健康。
   *
   * 取 `outbound-rtp`(video) 的 `framesEncoded` 与它挂的 `media-source.frames`，
   * 加上 `qualityLimitationReason`——CPU 受限时浏览器已经明说编不动了，
   * 不必等帧数。采样是观测性的：任何一步失败都只跳过这条边，不影响媒体。
   */
  async healthSamples(): Promise<ShareHealthSample[]> {
    const samples: ShareHealthSample[] = []
    // 统计报告的 timestamp 精度因浏览器而异，统一用本地时钟算窗口长度。
    for (const [connectionId, edge] of this.edges) {
      if (!edge.offerer) continue
      const sample = await this.sampleEncoder(edge.pc)
      if (sample)
        samples.push({ connectionId, ...sample, timestamp: Date.now() })
    }
    // 走中转时房主的编码器在 sfu 发布边上，直连边可能一条都没有；漏掉它
    // 会让健康监控以为「没有画面在编码」，把正常的共享判成异常。
    for (const [connectionId, edge] of this.sfuEdges) {
      if (edge.role !== 'publisher') continue
      const sample = await this.sampleEncoder(edge.pc)
      if (sample)
        samples.push({ connectionId, ...sample, timestamp: Date.now() })
    }
    return samples
  }

  /** 读一条连接的视频编码量；没有 outbound-rtp 时返回 null。 */
  private async sampleEncoder(
    pc: RTCPeerConnection
  ): Promise<Omit<ShareHealthSample, 'connectionId' | 'timestamp'> | null> {
    const report = await pc.getStats().catch(() => null)
    if (!report) return null

    let framesEncoded: number | null = null
    let outboundId: string | null = null
    let sourceId: string | null = null
    let limitation: EncoderHealthSample['limitation'] = null
    report.forEach((entry) => {
      const stat = entry as {
        type?: string
        kind?: string
        id?: string
        framesEncoded?: number
        mediaSourceId?: string
        qualityLimitationReason?: string
      }
      if (stat.type !== 'outbound-rtp' || stat.kind !== 'video') return
      if (typeof stat.framesEncoded !== 'number') return
      // simulcast 时同一路会有多条 outbound-rtp，取编码量最大的一条
      // （全尺寸那层），与旧实现 HostPeer 的口径一致。
      if (framesEncoded !== null && stat.framesEncoded <= framesEncoded) return
      framesEncoded = stat.framesEncoded
      outboundId = stat.id ?? null
      sourceId = stat.mediaSourceId ?? null
      limitation =
        (stat.qualityLimitationReason as EncoderHealthSample['limitation']) ??
        null
    })
    if (framesEncoded === null) return null

    const source = sourceId
      ? (report.get(sourceId) as { frames?: number } | undefined)
      : undefined
    return {
      outboundId,
      sourceId,
      framesEncoded,
      sourceFrames: typeof source?.frames === 'number' ? source.frames : null,
      limitation,
    }
  }

  async stats(): Promise<ShareEdgeStats[]> {
    const out: ShareEdgeStats[] = []
    for (const [connectionId, edge] of this.edges) {
      const report = await edge.pc.getStats().catch(() => null)
      if (!report) continue
      const sample = sampleShareStats(
        this.statBaselines.get(connectionId) ?? null,
        report
      )
      this.statBaselines.set(connectionId, sample.baseline)
      // 出边额外读一份 `remote-inbound-rtp`：观众丢了几个包、报的 RTT 是多少，
      // 只有这侧的回传报告里有；入边没有这行，跳过。
      let quality: ShareEdgeStats['quality']
      if (edge.offerer) {
        const peer = samplePeerQuality(
          this.qualityBaselines.get(connectionId) ?? null,
          report
        )
        this.qualityBaselines.set(connectionId, peer.baseline)
        quality = peer.quality
      }
      out.push({
        connectionId,
        direction: edge.offerer ? 'outbound' : 'inbound',
        state: edge.pc.connectionState,
        stats: sample.stats,
        quality,
      })
    }
    // 中转边同样要进统计：只报直连会让「只有一个观众、走 sfu」的房间看起来
    // 一条连接都没有，码率/丢包面板整片空白。
    for (const [connectionId, edge] of this.sfuEdges) {
      const report = await edge.pc.getStats().catch(() => null)
      if (!report) continue
      const outbound = edge.role === 'publisher'
      const sample = sampleShareStats(
        this.statBaselines.get(connectionId) ?? null,
        report
      )
      this.statBaselines.set(connectionId, sample.baseline)
      let quality: ShareEdgeStats['quality']
      if (outbound) {
        const peer = samplePeerQuality(
          this.qualityBaselines.get(connectionId) ?? null,
          report
        )
        this.qualityBaselines.set(connectionId, peer.baseline)
        quality = peer.quality
      }
      out.push({
        connectionId,
        direction: outbound ? 'outbound' : 'inbound',
        state: edge.pc.connectionState,
        stats: sample.stats,
        quality,
      })
    }
    return out
  }

  /**
   * 暂停/恢复所有出边的发送。
   *
   * 服务端的 `set-sharing-paused` 只管路由拓扑（不再分配新候选、中止正在
   * 进行的分配），已经连上的直连边它碰不到——媒体是浏览器之间直接走的，
   * 服务端不发包也就停不了包。所以「暂停」要真的冻结画面，必须由发送端
   * 把轨摘掉：`replaceTrack(null)` 停发但保留 PC 与 transceiver，恢复时
   * 换回当前流即可，不用重新协商，观众也不会掉线。
   *
   * 用 transceiver 找 sender 而不是 `getSenders().find(s => s.track.kind)`：
   * 摘掉轨之后 `sender.track` 就是 null，找不回它是音频还是视频。
   */
  async setSending(paused: boolean): Promise<void> {
    this.sendingPaused = paused
    for (const edge of this.edges.values()) {
      if (!edge.offerer) continue
      await this.applySending(edge.pc, paused)
    }
    // SFU 发布端同样要摘轨：媒体走服务器，服务端的暂停管不到这条连接。
    for (const edge of this.sfuEdges.values()) {
      if (edge.role !== 'publisher') continue
      await this.applySending(edge.pc, paused)
    }
  }

  private async applySending(
    pc: RTCPeerConnection,
    paused: boolean
  ): Promise<void> {
    const tracks = this.localStream?.getTracks() ?? []
    for (const transceiver of pc.getTransceivers()) {
      if (transceiver.direction === 'stopped') continue
      const kind = transceiver.receiver.track.kind
      const desired = paused
        ? null
        : (tracks.find((track) => track.kind === kind) ?? null)
      try {
        await transceiver.sender.replaceTrack(desired)
      } catch {
        /* 连接已经关了 */
      }
    }
  }

  /** 一条边的连接状态，用于面板展示。 */
  stateOf(connectionId: string): RTCPeerConnectionState | null {
    return (
      this.edges.get(connectionId)?.pc.connectionState ??
      this.sfuEdges.get(connectionId)?.pc.connectionState ??
      null
    )
  }

  connectionIds(): string[] {
    return [...this.edges.keys(), ...this.sfuEdges.keys()]
  }

  /** 房主的共享是否正走服务端转发（还有一条未关闭的 sfu 发布边）。 */
  get relayPublishing(): boolean {
    for (const edge of this.sfuEdges.values()) {
      if (edge.role === 'publisher' && edge.pc.connectionState !== 'closed')
        return true
    }
    return false
  }

  /** 观众的共享是否来自服务端转发。 */
  get relaySubscribed(): boolean {
    for (const edge of this.sfuEdges.values()) {
      if (edge.role === 'subscriber' && edge.pc.connectionState !== 'closed')
        return true
    }
    return false
  }

  close(): void {
    this.closed = true
    this.log('info', t('会话已关闭'))
    for (const edge of this.edges.values()) {
      try {
        edge.pc.close()
      } catch {
        /* 已经关了 */
      }
    }
    this.edges.clear()
    for (const edge of this.sfuEdges.values()) {
      try {
        edge.pc.close()
      } catch {
        /* 已经关了 */
      }
    }
    this.clearSfuSubscribe()
    this.sfuEdges.clear()
    this.sfuRoute = null
    this.statBaselines.clear()
    this.qualityBaselines.clear()
  }

  /** 处理一条下行消息；不认识的直接忽略。 */
  handle(message: PiikServerMessage): void {
    if (this.closed) return
    switch (message.type) {
      case 'authenticated':
        return
      case 'route-update':
        this.applyRoute(message as PiikRouteUpdate)
        return
      case 'signal':
        this.applySignal(message as PiikServerSignalMessage)
        return
      case 'sfu-config':
        this.applySfuConfig(message as unknown as PiikSfuConfigMessage)
        return
      case 'sfu-signal':
        this.applySfuSignal(message as unknown as PiikSfuSignalMessage)
        return
      default:
        return
    }
  }

  // ==================== 路由 ====================

  private applyRoute(update: PiikRouteUpdate): void {
    this.revision = Math.max(this.revision, update.revision)
    // 服务端只把 route-update 发给当事人，所以拿到手的 assignment 就是自己那份。
    // 换父完全靠这里发现：父节点掉线后 controller 重新分配，我会收到一条
    // upstream 指向新父的 prepare（以及随后的 active 广播）。
    if (update.assignment) this.applyAssignment(update.assignment)
    if (update.phase !== 'prepare') return
    const candidate = update.candidate
    if (!candidate) return
    // Piik 的候选有两种传输：`direct`（浏览器直连）与 `sfu`（服务端中转），
    // 服务端按「直连优先、sfu 兜底」的顺序下发。sfu 候选本身不带 SDP：
    // 先记下这次的门闩，等 `sfu-config` / `sfu-signal` 到达再建连接。
    if (candidate.transport === 'sfu') {
      const upstream = update.assignment.upstream
      this.sfuRoute = {
        revision: update.revision,
        publicationGeneration: update.assignment.sfuPublicationGeneration ?? '',
        connectionId: candidate.connectionId,
        role: upstream && upstream.kind === 'sfu' ? 'subscriber' : 'publisher',
      }
      this.armSfuSubscribe(this.sfuRoute)
      this.log(
        'warn',
        this.sfuRoute.role === 'subscriber'
          ? t('直连不可用，改为从服务器接收')
          : t('直连不可用，改为推流到服务器'),
        undefined,
        candidate.connectionId
      )
      return
    }
    if (candidate.transport !== 'direct') return
    // 我只在「我是父」的时候主动发起。子节点等 offer，由 signal 分支建边。
    if (!update.assignment.childPeerIds.includes(candidate.childPeerId)) return
    if (this.edges.has(candidate.connectionId)) return

    const edge = this.createEdge(
      candidate.connectionId,
      candidate.childPeerId,
      true,
      update.revision
    )
    if (!edge) return
    void this.offer(edge, candidate.connectionId)
  }

  /**
   * 对齐自己的上游。
   *
   * 父节点离开时，controller 会把它的子树重新挂到别处；新父会收到
   * prepare 并主动 offer，我这边只要把旧父的边关掉、等新 offer 即可。
   * 关边必须**不发** `route-failed`——报失败会让 controller 把这次的
   * 重新分配也判死，子节点会一直重连不上。
   */
  private applyAssignment(assignment: PiikRouteAssignment): void {
    const upstream = assignment.upstream
    const nextPeerId =
      upstream && upstream.kind === 'peer' ? String(upstream.peerId ?? '') : ''
    const changed = nextPeerId !== this.upstreamPeerId
    this.upstreamPeerId = nextPeerId
    // 上游换成 sfu（空 peerId）时同样要把直连的入边关掉。
    for (const [connectionId, edge] of [...this.edges]) {
      if (edge.offerer) continue
      if (nextPeerId && edge.remotePeerId === nextPeerId) continue
      this.dropEdge(connectionId, edge)
    }
    // 上游改回直连的 peer 时，SFU 订阅边必须跟着关：否则它会继续把
    // 服务器的流推给 onStream，和新的直连画面互相覆盖。
    if (nextPeerId) {
      for (const [connectionId, edge] of [...this.sfuEdges]) {
        if (edge.role === 'subscriber') this.dropSfuEdge(connectionId, edge)
      }
    }
    if (changed) {
      // 旧的上游流已经作废，等新父的 track 到达再接管转发。
      this.incoming = null
    }
  }

  private applySignal(message: PiikServerSignalMessage): void {
    const payload = message.payload
    if (!payload || typeof payload.connectionId !== 'string') return
    const connectionId = payload.connectionId
    const from = String(message.fromPeerId ?? '')
    let edge = this.edges.get(connectionId)

    if (payload.kind === 'candidate') {
      const candidate = payload.candidate
      if (!candidate) return
      if (!edge) return
      const summary = candidateFromInit(candidate)
      if (summary && edge.remoteReady)
        this.log(
          'info',
          t('收到远端候选：{{candidate}}'),
          { candidate: summary },
          connectionId
        )
      if (!edge.remoteReady) {
        edge.pendingCandidates.push(candidate)
        return
      }
      void edge.pc.addIceCandidate(candidate).catch(() => {
        /* 过期候选：对端已经重协商掉了，丢掉即可 */
      })
      return
    }

    if (payload.kind !== 'description') return
    const description = payload.description
    if (!description) return

    if (description.type === 'offer') {
      // 子节点：收到 offer 才建边。父节点不会收到 offer（一条边只有一个方向）。
      if (!edge) {
        edge = this.createEdge(connectionId, from, false, this.revision)
        if (!edge) return
      }
      void this.answer(edge, connectionId, description.sdp)
      return
    }

    if (!edge) return
    void this.acceptAnswer(edge, description.sdp)
  }

  // ==================== SFU 中转 ====================

  /**
   * 服务端授权了一条 SFU 连接。
   *
   * 发布端（房主）拿到的是「发布连接」，由它自己 offer 并声明媒体；
   * 订阅端（观众）拿到的是「订阅边」，只是告知门闩——offer 由服务端推，
   * 这里不主动发 `subscribe`，避免和自动准备的订阅抢跑。
   */
  private applySfuConfig(config: PiikSfuConfigMessage): void {
    const route = this.sfuRoute
    this.sfuRoute = null
    // 门闩只认最近一次候选：旧代际的配置晚到就别再建连接了。
    if (
      route?.publicationGeneration &&
      config.publicationGeneration !== route.publicationGeneration
    ) {
      return
    }
    const role =
      route?.role ??
      (this.localStream?.getTracks().some((track) => track.kind === 'video')
        ? 'publisher'
        : 'subscriber')
    // 换了一条 SFU 连接就把同角色的旧连接关掉，否则旧 PC 会一直占着。
    for (const [connectionId, edge] of [...this.sfuEdges]) {
      if (edge.role === role && connectionId !== config.connectionId)
        this.dropSfuEdge(connectionId, edge)
    }
    if (role === 'subscriber') {
      // 配置比 offer 先到：把门闩换成配置里的那组，等 offer 期间同样要补订阅。
      this.armSfuSubscribe({
        revision: config.revision,
        publicationGeneration: config.publicationGeneration,
        connectionId: config.connectionId,
        role: 'subscriber',
      })
      return
    }
    void this.publishToSfu(config)
  }

  private applySfuSignal(message: PiikSfuSignalMessage): void {
    if (!message.connectionId) return
    if (message.kind === 'candidate') {
      const candidate = message.candidate
      // 候选结束（null）是协议允许的，服务端不再有候选可发。
      if (!candidate) return
      const edge = this.sfuEdges.get(message.connectionId)
      if (!edge) return
      const summary = candidateFromInit(candidate)
      if (summary && edge.remoteReady)
        this.log(
          'info',
          t('收到远端候选：{{candidate}}'),
          { candidate: summary },
          message.connectionId
        )
      if (!edge.remoteReady) {
        edge.pendingCandidates.push(candidate)
        return
      }
      void edge.pc.addIceCandidate(candidate).catch(() => {
        /* 过期候选：连接已经重协商掉了 */
      })
      return
    }
    if (message.kind !== 'description') return
    const description = message.description
    if (!description) return
    if (description.type === 'offer') {
      void this.acceptSfuOffer(message, description.sdp)
      return
    }
    const edge = this.sfuEdges.get(message.connectionId)
    if (!edge || edge.role !== 'publisher') return
    void this.acceptSfuAnswer(edge, description.sdp)
  }

  /**
   * 房主侧：把本地视频轨推到服务器。
   *
   * 只做单层（`rid` 为空字符串）——共享只有一个编码器，分层由服务器按
   * `layers` 里的实际尺寸决定。offer 与媒体声明必须一起发，服务端靠
   * `media` 预约发布资源，缺了会被直接丢掉。
   */
  private async publishToSfu(config: PiikSfuConfigMessage): Promise<void> {
    if (this.sfuEdges.has(config.connectionId)) return
    const tracks = this.localStream?.getTracks() ?? []
    const track = tracks.find((item) => item.kind === 'video')
    if (!track) return
    const audio = tracks.find((item) => item.kind === 'audio') ?? null
    const edge = this.createSfuEdge(
      config.connectionId,
      config.publicationGeneration,
      config.revision,
      'publisher'
    )
    if (!edge) return
    try {
      const video = edge.pc.addTransceiver(track, { direction: 'sendonly' })
      // 必须在 createOffer 之前排好序：SDP 生成后再改设置不会影响这次协商。
      // 老实现/测试替身可能不返回 transceiver，拿不到就跳过排序。
      if (video) this.preferVideoCodec(video)
      // 共享系统声音时加一路音频：服务端按 media.audio 决定是否转发，
      // 不发这条 transceiver 的话中转过去只有画面。
      if (audio) edge.pc.addTransceiver(audio, { direction: 'sendonly' })
      const offer = await edge.pc.createOffer()
      await edge.pc.setLocalDescription(offer)
      if (this.sendingPaused) await this.applySending(edge.pc, true)
      edge.media = this.sfuMediaFor(track, null, audio)
      this.sendSfuSignal(edge, {
        kind: 'description',
        description: { type: 'offer', sdp: offer.sdp ?? '' },
        media: edge.media,
      })
    } catch {
      this.dropSfuEdge(edge.connectionId, edge)
    }
  }

  private async acceptSfuOffer(
    message: PiikSfuSignalMessage,
    sdp: string
  ): Promise<void> {
    this.clearSfuSubscribe()
    let edge = this.sfuEdges.get(message.connectionId)
    if (!edge) {
      edge = this.createSfuEdge(
        message.connectionId,
        message.publicationGeneration,
        message.revision,
        'subscriber'
      )
      if (!edge) return
    }
    try {
      await edge.pc.setRemoteDescription({ type: 'offer', sdp })
      edge.remoteReady = true
      for (const candidate of edge.pendingCandidates.splice(0))
        await edge.pc.addIceCandidate(candidate)
      const answer = await edge.pc.createAnswer()
      await edge.pc.setLocalDescription(answer)
      this.sendSfuSignal(edge, {
        kind: 'description',
        description: { type: 'answer', sdp: answer.sdp ?? '' },
      })
    } catch {
      this.dropSfuEdge(edge.connectionId, edge)
    }
  }

  private async acceptSfuAnswer(edge: SfuEdge, sdp: string): Promise<void> {
    try {
      await edge.pc.setRemoteDescription({ type: 'answer', sdp })
      edge.remoteReady = true
      for (const candidate of edge.pendingCandidates.splice(0))
        await edge.pc.addIceCandidate(candidate)
    } catch {
      this.dropSfuEdge(edge.connectionId, edge)
    }
  }

  private createSfuEdge(
    connectionId: string,
    publicationGeneration: string,
    revision: number,
    role: 'publisher' | 'subscriber'
  ): SfuEdge | null {
    let pc: RTCPeerConnection
    try {
      pc = new RTCPeerConnection({
        iceServers: this.iceConfig.iceServers ?? [],
      })
    } catch {
      return null
    }
    const edge: SfuEdge = {
      pc,
      connectionId,
      publicationGeneration,
      revision,
      role,
      pendingCandidates: [],
      remoteReady: false,
      settled: false,
      stream: new MediaStream(),
      media: null,
    }
    this.sfuEdges.set(connectionId, edge)
    this.log(
      'info',
      role === 'publisher' ? t('开始向服务器推流') : t('开始从服务器拉流'),
      undefined,
      connectionId
    )

    pc.onicecandidate = (event) => {
      const candidate = event.candidate
      if (!candidate) return
      const summary = describeCandidate(candidate)
      if (summary)
        this.log(
          'info',
          t('收集到本地候选：{{candidate}}'),
          { candidate: summary },
          connectionId
        )
      this.sendSfuSignal(edge, {
        kind: 'candidate',
        candidate: candidate.toJSON(),
      })
    }
    pc.onicecandidateerror = (event) => {
      this.log(
        'warn',
        t('STUN 服务器不可达：{{url}}'),
        { url: event.url || '-' },
        `code=${event.errorCode}${event.errorText ? ` ${event.errorText}` : ''}`
      )
    }
    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState
      this.log(
        state === 'failed' ? 'error' : 'info',
        t('ICE 状态：{{state}}'),
        { state },
        connectionId
      )
    }
    pc.ontrack = (event) => {
      if (edge.role !== 'subscriber') return
      const track = event.track
      if (!edge.stream.getTracks().includes(track)) edge.stream.addTrack(track)
      if (!this.incoming) this.incoming = edge.stream
      this.handlers.onStream(connectionId, edge.stream)
      this.log(
        'ok',
        track.kind === 'audio' ? t('收到远端声音') : t('收到远端画面'),
        undefined,
        connectionId
      )
      this.relayToChildren(track)
    }
    pc.onconnectionstatechange = () => {
      this.handlers.onStateChange(connectionId, pc.connectionState)
      if (pc.connectionState === 'connected') {
        this.log('ok', t('服务器转发已建立'), undefined, connectionId)
        this.settleSfu(edge)
        void this.logSelectedPair(connectionId, pc)
      }
      // SFU 失败不上报 `route-failed`：服务端自己按超时判定，重复上报
      // 会把这次重新分配判死。这里只关本地连接。
      if (pc.connectionState === 'failed') {
        this.log('error', t('服务器转发失败'), undefined, connectionId)
        this.dropSfuEdge(connectionId, edge)
      }
    }
    return edge
  }

  /** 订阅端连上后结算，口径与直连边一致。 */
  private settleSfu(edge: SfuEdge): void {
    if (edge.settled || edge.role !== 'subscriber') return
    edge.settled = true
    const revision = edge.revision || this.revision
    this.handlers.send({
      type: 'route-transport-connected',
      revision,
      connectionId: edge.connectionId,
    })
    this.handlers.send({ type: 'route-ready', revision, phase: 'prepare' })
  }

  private dropSfuEdge(connectionId: string, edge: SfuEdge): void {
    if (this.sfuEdges.get(connectionId) !== edge) return
    this.sfuEdges.delete(connectionId)
    if (
      edge.role === 'subscriber' &&
      this.sfuRoute?.connectionId === connectionId
    ) {
      this.sfuRoute = null
    }
    this.statBaselines.delete(connectionId)
    this.qualityBaselines.delete(connectionId)
    if (this.incoming === edge.stream) this.incoming = null
    try {
      edge.pc.close()
    } catch {
      /* 已经关了 */
    }
    this.handlers.onStateChange(connectionId, 'closed')
  }

  /**
   * 把发布编码排到 SDP 的第一位。
   *
   * 只调顺序、不删别的编码：对端若没有首选编码，浏览器还能退回其余候选，
   * 不会把整条发布谈崩。必须在 createOffer/createAnswer 之前调用。
   */
  private preferVideoCodec(transceiver: RTCRtpTransceiver): void {
    if (typeof transceiver.setCodecPreferences !== 'function') return
    // 还没协商的 transceiver 上 kind 可能为空，按挂在它上面的轨判断。
    const kind =
      transceiver.sender.track?.kind || transceiver.receiver.track?.kind
    if (kind !== 'video') return
    const capabilities = RTCRtpSender.getCapabilities?.('video')?.codecs ?? []
    if (capabilities.length === 0) return
    type CodecEntry = (typeof capabilities)[number]
    const split = (codecName: VideoCodec) => {
      const wanted: CodecEntry[] = []
      const rest: CodecEntry[] = []
      for (const codec of capabilities) {
        const same = codec.mimeType.toLowerCase() === `video/${codecName}`
        ;(same ? wanted : rest).push(codec)
      }
      return { wanted, rest }
    }
    let { wanted, rest } = split(this.videoCodec)
    if (wanted.length === 0 && this.videoCodec !== 'vp8') {
      // 这个浏览器没提供所选编码（H.264 被裁掉的构建）。声明一旦写了 H.264
      // 而实际谈成 VP8，服务端会按 mime 不符把发布丢掉，所以这里退回 VP8。
      console.warn(`[share] 浏览器不支持 ${this.videoCodec}，退回 VP8 发布`)
      this.videoCodec = 'vp8'
      ;({ wanted, rest } = split('vp8'))
    }
    if (wanted.length === 0) return
    try {
      transceiver.setCodecPreferences([...wanted, ...rest])
    } catch {
      // 浏览器不认这份候选（或实现不支持）：退回默认顺序，不影响共享。
    }
  }

  /** 发布声明：宽高优先取画质档，其次轨道实际设置，拿不到时按 1080p 兜底。 */
  private sfuMediaFor(
    track: MediaStreamTrack,
    resolution?: { width: number; height: number } | null,
    audio?: MediaStreamTrack | null
  ): SfuMedia {
    let width = resolution?.width ?? 0
    let height = resolution?.height ?? 0
    if (width <= 0 || height <= 0) {
      try {
        const settings = track.getSettings()
        width = settings.width ?? 0
        height = settings.height ?? 0
      } catch {
        /* 某些实现不提供尺寸 */
      }
    }
    return {
      codec: this.videoCodec,
      layers: [
        {
          rid: '',
          width: width > 0 ? Math.round(width) : 1920,
          height: height > 0 ? Math.round(height) : 1080,
          bitrate: 4_000_000,
        },
      ],
      audio: Boolean(audio),
      // 屏幕共享的系统声是立体声 Opus，64kbps 足够；协议上限 510kbps。
      audioBitrate: audio ? 64_000 : 0,
    }
  }

  /**
   * 观众侧补订阅。
   *
   * 正常时序是发布就绪后服务端主动推 offer；弱网下这条 offer 可能丢，
   * 而前端只等不催就会一路耗到路由超时。3 秒还没建边就发一次
   * `subscribe`（服务端走 `RestartSubscriber`），只补一次，避免刷屏。
   */
  private armSfuSubscribe(route: SfuRoute): void {
    this.clearSfuSubscribe()
    if (route.role !== 'subscriber') return
    this.sfuSubscribeTimer = setTimeout(() => {
      this.sfuSubscribeTimer = null
      if (this.closed || this.sfuEdges.has(route.connectionId)) return
      this.handlers.send({
        type: 'sfu-signal',
        revision: route.revision,
        publicationGeneration: route.publicationGeneration,
        connectionId: route.connectionId,
        kind: 'subscribe',
      })
    }, SFU_SUBSCRIBE_RETRY_MS)
  }

  private clearSfuSubscribe(): void {
    if (this.sfuSubscribeTimer !== null) {
      clearTimeout(this.sfuSubscribeTimer)
      this.sfuSubscribeTimer = null
    }
  }

  private sendSfuSignal(
    edge: SfuEdge,
    payload: Pick<
      PiikSfuSignalMessage,
      'kind' | 'description' | 'candidate' | 'media'
    >
  ): void {
    this.handlers.send({
      type: 'sfu-signal',
      revision: edge.revision,
      publicationGeneration: edge.publicationGeneration,
      connectionId: edge.connectionId,
      ...payload,
    })
  }

  // ==================== 协商 ====================

  private createEdge(
    connectionId: string,
    remotePeerId: string,
    offerer: boolean,
    revision: number
  ): Edge | null {
    let pc: RTCPeerConnection
    try {
      pc = new RTCPeerConnection({
        iceServers: this.iceConfig.iceServers ?? [],
      })
    } catch {
      return null
    }
    const edge: Edge = {
      pc,
      connectionId,
      remotePeerId,
      offerer,
      revision,
      pendingCandidates: [],
      remoteReady: false,
      settled: false,
      reported: false,
      stream: new MediaStream(),
    }
    this.edges.set(connectionId, edge)

    // 房主发自己的屏幕；观众当中间节点时发的是上游推过来的流。
    // 服务端不复制媒体，中间节点必须自己把收到的轨挂到下游连接上。
    const source = this.localStream ?? this.incoming
    if (source) {
      for (const track of source.getTracks()) pc.addTrack(track, source)
      // 房主发的是自己的屏幕：直连也按选的编码排序，否则浏览器默认让 VP8 抢先。
      // 观众当中转节点时发的是上游来的流，编码必须跟上游一致，不给它排序。
      if (this.localStream) {
        for (const transceiver of pc.getTransceivers())
          this.preferVideoCodec(transceiver)
      }
      // 暂停期间新进来的观众不该看到画面：挂上轨后立刻摘掉。
      if (this.sendingPaused) void this.applySending(pc, true)
    }

    this.log(
      'info',
      offerer ? t('开始建立直连（发起方）') : t('开始建立直连（接收方）'),
      undefined,
      connectionId
    )

    pc.onicecandidate = (event) => {
      const candidate = event.candidate
      // 候选结束（null）不转发：协议允许，但服务端只认真正的候选。
      if (!candidate) return
      const summary = describeCandidate(candidate)
      if (summary)
        this.log(
          'info',
          t('收集到本地候选：{{candidate}}'),
          { candidate: summary },
          connectionId
        )
      this.sendSignal(remotePeerId, {
        kind: 'candidate',
        connectionId,
        candidate: candidate.toJSON(),
      })
    }
    // STUN 服务器不可达时浏览器会在这里报 701：这是「为什么没有公网候选」
    // 的唯一直接线索，比事后猜 NAT 类型可靠得多。
    pc.onicecandidateerror = (event) => {
      this.log(
        'warn',
        t('STUN 服务器不可达：{{url}}'),
        { url: event.url || '-' },
        `code=${event.errorCode}${event.errorText ? ` ${event.errorText}` : ''}`
      )
    }
    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState
      this.log(
        state === 'failed' ? 'error' : 'info',
        t('ICE 状态：{{state}}'),
        { state },
        connectionId
      )
    }
    pc.ontrack = (event) => {
      const track = event.track
      if (!edge.stream.getTracks().includes(track)) edge.stream.addTrack(track)
      // 只有入边的流算「上游」。换父后 incoming 被清空，新父的 track
      // 到达时会重新接管；旧边的 track 已随连接关闭而 ended。
      if (!edge.offerer && !this.incoming) this.incoming = edge.stream
      this.handlers.onStream(connectionId, edge.stream)
      this.log(
        'ok',
        track.kind === 'audio' ? t('收到远端声音') : t('收到远端画面'),
        undefined,
        connectionId
      )
      this.relayToChildren(track)
    }
    pc.onconnectionstatechange = () => {
      this.handlers.onStateChange(connectionId, pc.connectionState)
      if (pc.connectionState === 'connected') {
        this.settle(edge, connectionId)
        void this.logSelectedPair(connectionId, pc)
      }
      if (pc.connectionState === 'failed') {
        this.log('error', t('直连失败，等待重新分配'), undefined, connectionId)
        this.fail(edge, connectionId)
      }
    }
    return edge
  }

  private async offer(edge: Edge, connectionId: string): Promise<void> {
    try {
      const offer = await edge.pc.createOffer()
      await edge.pc.setLocalDescription(offer)
      this.sendSignal(edge.remotePeerId, {
        kind: 'description',
        connectionId,
        description: { type: 'offer', sdp: offer.sdp ?? '' },
      })
    } catch {
      this.fail(edge, connectionId)
    }
  }

  private async answer(
    edge: Edge,
    connectionId: string,
    sdp: string
  ): Promise<void> {
    try {
      await edge.pc.setRemoteDescription({ type: 'offer', sdp })
      edge.remoteReady = true
      for (const candidate of edge.pendingCandidates.splice(0))
        await edge.pc.addIceCandidate(candidate)
      const answer = await edge.pc.createAnswer()
      await edge.pc.setLocalDescription(answer)
      this.sendSignal(edge.remotePeerId, {
        kind: 'description',
        connectionId,
        description: { type: 'answer', sdp: answer.sdp ?? '' },
      })
    } catch {
      this.fail(edge, connectionId)
    }
  }

  private async acceptAnswer(edge: Edge, sdp: string): Promise<void> {
    try {
      await edge.pc.setRemoteDescription({ type: 'answer', sdp })
      edge.remoteReady = true
      for (const candidate of edge.pendingCandidates.splice(0))
        await edge.pc.addIceCandidate(candidate)
    } catch {
      this.fail(edge, edge.connectionId)
    }
  }

  // ==================== 结算 ====================

  /**
   * 把上游刚到的轨补挂到已经建好的下游连接上。
   *
   * 中间节点的 offer 可能在首帧之前就发出去了，那时 `incoming` 还是空的；
   * 等轨到了再 addTrack，浏览器会自动触发一次重协商（offerer 侧）。
   */
  private relayToChildren(track: MediaStreamTrack | null): void {
    if (!track) return
    for (const edge of this.edges.values()) {
      if (!edge.offerer) continue
      const already = edge.pc
        .getSenders()
        .some((sender) => sender.track === track)
      if (already) continue
      try {
        edge.pc.addTrack(track, new MediaStream([track]))
      } catch {
        /* 连接已经关了 */
      }
    }
  }

  /**
   * 记下最终选中的候选对。
   *
   * connected 之后 stats 才稳定，这里异步补一条：`srflx → srflx` 说明打洞
   * 成功，`host → host` 是同网段直连，出现 `relay` 则已经在走中继。RTT 一并
   * 带上，弱网排查不用再翻统计面板。
   */
  private async logSelectedPair(
    connectionId: string,
    pc: RTCPeerConnection
  ): Promise<void> {
    // 测试桩与个别老实现没有 getStats：日志少一条，不影响协商。
    if (typeof pc.getStats !== 'function') return
    const report = await pc.getStats().catch(() => null)
    const pair = describeSelectedPair(report)
    if (!pair) return
    this.log(
      'ok',
      t('打洞成功：{{local}} ↔ {{remote}}'),
      { local: pair.local, remote: pair.remote },
      pair.rttMs === null
        ? connectionId
        : `${connectionId} · RTT ${pair.rttMs} ms`
    )
  }

  private settle(edge: Edge, connectionId: string): void {
    if (edge.settled || edge.offerer) return
    edge.settled = true
    const revision = edge.revision || this.revision
    this.handlers.send({
      type: 'route-transport-connected',
      revision,
      connectionId,
    })
    this.handlers.send({ type: 'route-ready', revision, phase: 'prepare' })
  }

  /**
   * 边失败。
   *
   * 只在「当前上游还是这条边的对端」时上报，对齐 Piik 的
   * `reportActivePeerRouteFailure`：换父之后旧边会自然断开，这时候再报
   * `route-failed` 会把 controller 刚做完的重新分配判死，子节点反复重连不上。
   * 父侧的出边也不报——服务端只认候选的子端点。
   */
  private fail(edge: Edge, connectionId: string): void {
    if (edge.reported) return
    edge.reported = true
    if (!edge.offerer && this.upstreamPeerId === edge.remotePeerId) {
      this.handlers.send({
        type: 'route-failed',
        revision: edge.revision || this.revision,
        phase: 'active',
        connectionId,
      })
    }
    this.dropEdge(connectionId, edge)
  }

  /** 本地关掉一条边；不向服务端上报。 */
  private dropEdge(connectionId: string, edge: Edge): void {
    if (this.edges.get(connectionId) !== edge) return
    this.edges.delete(connectionId)
    this.statBaselines.delete(connectionId)
    this.qualityBaselines.delete(connectionId)
    if (this.incoming === edge.stream) this.incoming = null
    try {
      edge.pc.close()
    } catch {
      /* 已经关了 */
    }
    this.handlers.onStateChange(connectionId, 'closed')
  }

  private sendSignal(targetPeerId: string, payload: PiikSignalPayload): void {
    this.handlers.send({
      type: 'signal',
      targetPeerId,
      payload,
    })
  }
}

export type { PiikRouteAssignment }
