/**
 * 语音聊天（自建 SFU）：每位成员一条到服务端的 RTCPeerConnection，服务端发 offer，客户端只应答。
 * 信令走 socket.io 的 `voice` 事件；answer 必须带回 offer 的 revision，且只列自己发的那条 m-line。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'
import {
  buildAnswerPayload,
  ownSendMid,
  peerOfPublication,
  type VoiceDescription,
} from '../lib/protocol'
import { detectTransportProtocol } from '../lib/transport'
import { publishMicAnalyser } from '../lib/mic-level'
import { openVoiceMicrophone } from '../native/voiceMic'
import { useMicDeviceStore } from '../micDeviceStore'
import type {
  UseVoiceChatOptions,
  VoiceChatController,
  VoiceMember,
  VoiceTransport,
} from '../types'

/** 语音在 socket.io 上的唯一事件名，与服务端一致 */
const VOICE_EVENT = 'voice'

/** ICE 连通判定窗口（ms） */
const MEDIA_WATCHDOG_TIMEOUT_MS = 10_000

/** state 或远端描述到达前的信令暂存上限 */
const MAX_PENDING_SIGNALS = 64
const MAX_PENDING_CANDIDATES = 64

/** 服务端下发的中继信令 */
interface VoiceSignalMessage {
  t: 'voice.signal'
  roomId: string
  connectionId: string
  kind: 'description' | 'candidate'
  payload: unknown
}

/** 服务端下发的状态快照 */
interface VoiceStateMessage {
  t: 'voice.state'
  roomId: string
  revision: number
  self: { peerId: string; connectionId: string; muted: boolean }
  members: { peerId: string; name?: string; muted: boolean }[]
}

interface VoiceMutedMessage {
  t: 'voice.muted'
  peerId: string
  muted: boolean
}

interface VoiceKickedMessage {
  t: 'voice.kicked'
  peerId: string
  reason: string
}

interface VoiceErrorMessage {
  t: 'voice.error'
  code: string
  message: string
}

type VoiceServerMessage =
  | VoiceSignalMessage
  | VoiceStateMessage
  | VoiceMutedMessage
  | VoiceKickedMessage
  | VoiceErrorMessage

/** 当前可用的本机采集链：麦克风流 + 增益/反送/电平节点 */
interface MicCapture {
  track: MediaStreamTrack
  stream: MediaStream
  context: AudioContext
  micGain: GainNode
  monitorGain: GainNode
  analyser: AnalyserNode
}

function destroyMicCapture(capture: MicCapture): void {
  capture.stream.getTracks().forEach((track) => track.stop())
  void capture.context.close().catch(() => undefined)
  try {
    capture.track.stop()
  } catch {
    /* 已经停止 */
  }
}

export function useSfuVoice({
  roomId,
  username,
  socket,
  enabled = true,
}: UseVoiceChatOptions & {
  socket: Socket | null
  enabled?: boolean
}): VoiceChatController {
  const [joined, setJoined] = useState(false)
  const [joining, setJoining] = useState(false)
  const [micEnabled, setMicEnabled] = useState(true)
  const [members, setMembers] = useState<VoiceMember[]>([])
  const [globalVolume, setGlobalVolumeState] = useState(1)
  const [peerVolumes, setPeerVolumes] = useState<Map<string, number>>(new Map())
  const [audioLevels, setAudioLevels] = useState<Map<string, number>>(new Map())
  const [voiceMutedIds, setVoiceMutedIds] = useState<Set<string>>(new Set())
  const [monitorEnabled, setMonitorEnabled] = useState(false)
  const [micVolume, setMicVolumeState] = useState(1)
  const [transport, setTransport] = useState<VoiceTransport | null>(null)
  const [mediaConnected, setMediaConnected] = useState(false)
  const [selfId, setSelfId] = useState<string | null>(null)
  /** 采集链重建后递增，让反送 effect 重新挂上新流 */
  const [captureRevision, setCaptureRevision] = useState(0)

  // socket 走 ref 保持 sendVoice 引用稳定；赋值放 effect，避免 render 期写 ref
  const socketRef = useRef<Socket | null>(null)
  useEffect(() => {
    socketRef.current = socket
  }, [socket])
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const connectionIdRef = useRef('')
  const micTrackRef = useRef<MediaStreamTrack | null>(null)
  const captureCtxRef = useRef<AudioContext | null>(null)
  const micGainRef = useRef<GainNode | null>(null)
  const monitorAudioRef = useRef<HTMLAudioElement | null>(null)
  const monitorGainRef = useRef<GainNode | null>(null)
  const localStreamRef = useRef<MediaStream | null>(null)
  const levelsCtxRef = useRef<AudioContext | null>(null)
  const localAnalyserRef = useRef<AnalyserNode | null>(null)
  /** 当前生效的采集链；设备切换时先建新链，替换成功才提交 */
  const activeCaptureRef = useRef<MicCapture | null>(null)
  const micSwitchingRef = useRef(false)
  const micSwitchPendingRef = useRef(false)
  /** 成员 id → 播放 / 分析状态 */
  const remoteRef = useRef<
    Map<
      string,
      {
        audio: HTMLAudioElement
        stream: MediaStream
        analyser: AnalyserNode | null
      }
    >
  >(new Map())
  /** mid → publicationId，来自最近一次 offer */
  const midMapRef = useRef<Map<string, string>>(new Map())
  /** state 到达前的信令：此时没有 connectionId，丢弃会丢掉首个 offer */
  const pendingSignalsRef = useRef<VoiceSignalMessage[]>([])
  /** 早于 offer 到达的 ICE 候选（服务端 trickle） */
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([])
  /** 应答必须原样带回 offer 的 revision */
  const offerRevisionRef = useRef(0)
  const lastRevisionRef = useRef(0)
  /** 协商串行化：多次 re-offer 的应答需排队 */
  const descriptionTailRef = useRef<Promise<void>>(Promise.resolve())
  /** 用户想待在语音里，socket 重连后据此恢复 */
  const wantJoinedRef = useRef(false)
  const globalVolumeRef = useRef(1)
  const peerVolumesRef = useRef<Map<string, number>>(new Map())
  const micVolumeRef = useRef(1)
  const micEnabledRef = useRef(true)
  const selfIdRef = useRef<string | null>(null)

  const sendVoice = useCallback((payload: Record<string, unknown>): void => {
    const active = socketRef.current
    if (!active?.connected) return
    // 直接发对象：Socket.IO 已做 JSON 编码，再 stringify 会被服务端判 INVALID_MESSAGE
    active.emit(VOICE_EVENT, payload)
  }, [])

  const applyVolume = useCallback((id: string) => {
    const entry = remoteRef.current.get(id)
    if (!entry) return
    entry.audio.volume = Math.max(
      0,
      Math.min(
        1,
        (peerVolumesRef.current.get(id) ?? 1) * globalVolumeRef.current
      )
    )
  }, [])

  const cleanupRemote = useCallback((id: string) => {
    const entry = remoteRef.current.get(id)
    if (!entry) return
    remoteRef.current.delete(id)
    entry.audio.pause()
    entry.audio.srcObject = null
    entry.audio.remove()
  }, [])

  /** 远端音轨挂到成员专属 <audio>，重订阅不重复建 */
  const attachRemote = useCallback(
    (id: string, track: MediaStreamTrack) => {
      let entry = remoteRef.current.get(id)
      if (!entry) {
        const stream = new MediaStream()
        const audio = document.createElement('audio')
        audio.autoplay = true
        audio.dataset.voiceMember = id
        audio.style.display = 'none'
        document.body.appendChild(audio)
        let analyser: AnalyserNode | null = null
        try {
          if (!levelsCtxRef.current) levelsCtxRef.current = new AudioContext()
          const source = levelsCtxRef.current.createMediaStreamSource(stream)
          analyser = levelsCtxRef.current.createAnalyser()
          analyser.fftSize = 256
          analyser.smoothingTimeConstant = 0.6
          source.connect(analyser) // 仅观测，出声由 <audio> 负责
        } catch {
          /* 电平分析失败不影响收听 */
        }
        entry = { audio, stream, analyser }
        remoteRef.current.set(id, entry)
        applyVolume(id)
      }
      if (!entry.stream.getTracks().includes(track)) {
        entry.stream.addTrack(track)
      }
      entry.audio.srcObject = entry.stream
      // 自动播放可能被浏览器拦，失败静默；用户可点面板音量重试
      void entry.audio.play().catch(() => {})
    },
    [applyVolume]
  )

  const watchdogRef = useRef<number | null>(null)

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current !== null) {
      window.clearInterval(watchdogRef.current)
      watchdogRef.current = null
    }
  }, [])

  const armWatchdog = useCallback(() => {
    clearWatchdog()
    const startedAt = Date.now()
    watchdogRef.current = window.setInterval(() => {
      const pc = pcRef.current
      const connected =
        !!pc &&
        (pc.connectionState === 'connected' ||
          pc.iceConnectionState === 'connected' ||
          pc.iceConnectionState === 'completed')
      if (connected) {
        clearWatchdog()
        setMediaConnected(true)
        return
      }
      if (Date.now() - startedAt > MEDIA_WATCHDOG_TIMEOUT_MS) {
        clearWatchdog()
        setMediaConnected(false)
        message.warning(t('媒体通道未建立，请检查网络（可尝试关闭代理/VPN）'), {
          duration: 8000,
        })
      }
    }, 500)
  }, [clearWatchdog])

  /** 依次处理应答，避免两次 offer 的 createAnswer 交错 */
  const enqueue = useCallback((task: () => Promise<void>) => {
    descriptionTailRef.current = descriptionTailRef.current
      .then(task)
      .catch((err: unknown) => {
        console.warn('[voice] negotiation failed', err)
      })
  }, [])

  /** 排队候选补进已就位的远端描述，过期候选忽略 */
  const flushCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const candidates = pendingCandidatesRef.current.splice(0)
    for (const candidate of candidates) {
      try {
        await pc.addIceCandidate(candidate)
      } catch {
        /* 过期/重复候选不影响后续连通 */
      }
    }
  }, [])

  const answerOffer = useCallback(
    async (description: VoiceDescription) => {
      const pc = pcRef.current
      if (!pc) return
      if (pc.signalingState === 'have-local-offer') return
      if (description.revision <= lastRevisionRef.current) {
        return
      }
      // mid 映射必须在 setRemoteDescription 前就位，ontrack 在其中触发
      const midMap = new Map<string, string>()
      for (const track of description.tracks) {
        midMap.set(track.mid, track.publicationId)
      }
      midMapRef.current = midMap
      offerRevisionRef.current = description.revision

      await pc.setRemoteDescription(description.sdp)
      await flushCandidates(pc)

      // 麦克风必须在 createAnswer 前挂上，否则 answer 会标为不发送
      const self = selfIdRef.current
      const sendMid = ownSendMid(description, self)
      const track = micTrackRef.current
      let bound = false
      if (sendMid && track) {
        const transceiver = pc
          .getTransceivers()
          .find((item) => item.mid === sendMid)
        if (transceiver?.sender) {
          track.enabled = micEnabledRef.current
          if (transceiver.sender.track !== track) {
            await transceiver.sender.replaceTrack(track)
          }
          // 浏览器可能把 m-line 方向留成 recvonly，显式改为 sendonly
          if (transceiver.direction === 'recvonly') {
            transceiver.direction = 'sendonly'
          }
          bound = true
        }
      }

      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      lastRevisionRef.current = description.revision

      sendVoice({
        t: 'voice.signal',
        roomId,
        connectionId: connectionIdRef.current,
        kind: 'description',
        payload: buildAnswerPayload({
          description,
          sdp: pc.localDescription?.sdp ?? answer.sdp,
          selfPeerID: self,
          sendMid,
          bound,
        }),
      })
    },
    [flushCandidates, roomId, sendVoice]
  )

  /** 把一条已确认 connectionId 的信令喂给 PC */
  const dispatchSignal = useCallback(
    (incoming: VoiceSignalMessage) => {
      if (incoming.kind === 'description') {
        const description = incoming.payload as VoiceDescription
        if (!description?.sdp || description.sdp.type !== 'offer') return
        enqueue(() => answerOffer(description))
        return
      }
      const candidate = incoming.payload as RTCIceCandidateInit
      if (!candidate?.candidate) return
      const pc = pcRef.current
      if (!pc) return
      // trickle 候选可能早于 offer，先排队，setRemoteDescription 后再补
      if (!pc.remoteDescription) {
        if (pendingCandidatesRef.current.length < MAX_PENDING_CANDIDATES) {
          pendingCandidatesRef.current.push(candidate)
        }
        return
      }
      void pc.addIceCandidate(candidate).catch(() => {})
    },
    [answerOffer, enqueue]
  )

  const handleSignal = useCallback(
    (incoming: VoiceSignalMessage) => {
      // state 未到时先缓存信令，避免丢掉首个 offer
      if (!connectionIdRef.current) {
        if (pendingSignalsRef.current.length < MAX_PENDING_SIGNALS) {
          pendingSignalsRef.current.push(incoming)
        }
        return
      }
      // 只处理自己 connectionId 的信令；回错误会暴露 id 是否存在
      if (incoming.connectionId !== connectionIdRef.current) return
      dispatchSignal(incoming)
    },
    [dispatchSignal]
  )

  const applyState = useCallback(
    (state: VoiceStateMessage) => {
      connectionIdRef.current = state.self.connectionId
      setSelfId(state.self.peerId)
      selfIdRef.current = state.self.peerId

      // 身份确定后再处理缓存信令：answerOffer 需要 selfId 认出自己那条 m-line
      const buffered = pendingSignalsRef.current.splice(0)
      for (const signal of buffered) {
        if (signal.connectionId !== state.self.connectionId) continue
        dispatchSignal(signal)
      }

      const nextMembers: VoiceMember[] = state.members.map((member) => ({
        id: member.peerId,
        username:
          member.peerId === state.self.peerId
            ? t('我')
            : member.name?.trim() || t('成员'),
      }))
      setMembers(nextMembers)

      const muted = new Set<string>()
      for (const member of state.members) {
        if (member.muted) muted.add(member.peerId)
      }
      setVoiceMutedIds(muted)

      // 强制静音时同时关闭本地轨
      const selfMuted = muted.has(state.self.peerId)
      const track = micTrackRef.current
      if (track) {
        track.enabled = !selfMuted && micEnabledRef.current
      }
      if (selfMuted && micEnabledRef.current) setMicEnabled(false)
      if (!selfMuted && !micEnabledRef.current) setMicEnabled(true)

      // 清理离会成员的播放元素
      const alive = new Set(state.members.map((member) => member.peerId))
      for (const id of Array.from(remoteRef.current.keys())) {
        if (!alive.has(id)) cleanupRemote(id)
      }
    },
    [cleanupRemote, dispatchSignal]
  )

  const teardownMedia = useCallback(() => {
    clearWatchdog()
    pcRef.current?.close()
    pcRef.current = null
    connectionIdRef.current = ''
    midMapRef.current = new Map()
    lastRevisionRef.current = 0
    pendingSignalsRef.current = []
    pendingCandidatesRef.current = []
    for (const id of Array.from(remoteRef.current.keys())) cleanupRemote(id)
  }, [clearWatchdog, cleanupRemote])

  const applyMicCapture = useCallback((capture: MicCapture) => {
    activeCaptureRef.current = capture
    micTrackRef.current = capture.track
    captureCtxRef.current = capture.context
    micGainRef.current = capture.micGain
    monitorGainRef.current = capture.monitorGain
    localStreamRef.current = capture.stream
    localAnalyserRef.current = capture.analyser
  }, [])

  const releaseCapture = useCallback(() => {
    const capture = activeCaptureRef.current
    activeCaptureRef.current = null
    micTrackRef.current = null
    captureCtxRef.current = null
    micGainRef.current = null
    monitorGainRef.current = null
    localAnalyserRef.current = null
    localStreamRef.current = null
    // 无采集时发布 null 电平，口型据此停止
    publishMicAnalyser(null)
    if (capture) destroyMicCapture(capture)
    if (monitorAudioRef.current) {
      monitorAudioRef.current.pause()
      monitorAudioRef.current.srcObject = null
      monitorAudioRef.current.remove()
      monitorAudioRef.current = null
    }
  }, [])

  const leave = useCallback(() => {
    wantJoinedRef.current = false
    if (socketRef.current?.connected && roomId) {
      sendVoice({ t: 'voice.leave', roomId })
    }
    teardownMedia()
    releaseCapture()
    setJoined(false)
    setMediaConnected(false)
    setMembers([])
    setVoiceMutedIds(new Set())
    setMonitorEnabled(false)
    setTransport(null)
    setSelfId(null)
    selfIdRef.current = null
    setAudioLevels(new Map())
  }, [releaseCapture, roomId, sendVoice, teardownMedia])

  /** 采一条带增益与反送通路的麦克风流；不改变当前生效的采集链 */
  const buildMicCapture = useCallback(async (): Promise<MicCapture> => {
    const micPrefs = useMicDeviceStore.getState()
    const stream = await openVoiceMicrophone(micPrefs.selectedId, {
      echoCancellation: micPrefs.echoCancellation,
      noiseSuppression: micPrefs.noiseSuppression,
    })
    // 授权后设备 label 才完整：刷新一次列表供面板显示设备名。
    void useMicDeviceStore.getState().refresh()
    let ctx: AudioContext | null = null
    try {
      // 不强制 AudioContext 采样率：44.1k 硬件强制 48k 会双重重采样导致卡顿
      ctx = new AudioContext()
      const source = ctx.createMediaStreamSource(stream)
      const micGain = ctx.createGain()
      micGain.gain.value = micVolumeRef.current
      source.connect(micGain)
      const produceDest = ctx.createMediaStreamDestination()
      micGain.connect(produceDest)
      const monitorGain = ctx.createGain()
      monitorGain.gain.value = 0
      micGain.connect(monitorGain)
      monitorGain.connect(ctx.destination)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.6
      micGain.connect(analyser)
      await ctx.resume()
      const track = produceDest.stream.getAudioTracks()[0]
      if (!track) throw new Error(t('麦克风未产生音轨'))
      return {
        track,
        stream,
        context: ctx,
        micGain,
        monitorGain,
        analyser,
      }
    } catch (error) {
      stream.getTracks().forEach((item) => item.stop())
      if (ctx) void ctx.close().catch(() => undefined)
      throw error
    }
  }, [])

  /** 设备或处理开关变化：先建新采集并替换发送轨，成功后再释放旧采集 */
  const restartMicForDeviceChange = useCallback(async (): Promise<void> => {
    if (!activeCaptureRef.current) return
    if (micSwitchingRef.current) {
      micSwitchPendingRef.current = true
      return
    }
    micSwitchingRef.current = true
    try {
      let rerun = true
      while (rerun) {
        rerun = false
        micSwitchPendingRef.current = false
        const oldCapture = activeCaptureRef.current
        if (!oldCapture) return
        let next: MicCapture
        try {
          next = await buildMicCapture()
        } catch (error) {
          console.warn('[voice] switch microphone failed:', error)
          message.warning(t('切换麦克风失败，继续使用原麦克风'))
          return
        }
        if (activeCaptureRef.current !== oldCapture) {
          destroyMicCapture(next)
          return
        }
        const oldTrack = oldCapture.track
        next.track.enabled = oldTrack.enabled
        const sender = pcRef.current
          ?.getTransceivers()
          .find((item) => item.sender.track === oldTrack)?.sender
        if (sender) {
          try {
            await sender.replaceTrack(next.track)
          } catch (error) {
            console.warn('[voice] switch microphone failed:', error)
            destroyMicCapture(next)
            message.warning(t('切换麦克风失败，继续使用原麦克风'))
            return
          }
        }
        // 采集/替换期间可能刚切换过静音，以旧轨此刻的状态为准
        next.track.enabled = oldTrack.enabled
        if (activeCaptureRef.current !== oldCapture) {
          destroyMicCapture(next)
          return
        }
        applyMicCapture(next)
        publishMicAnalyser(next.track.enabled ? next.analyser : null)
        destroyMicCapture(oldCapture)
        setCaptureRevision((revision) => revision + 1)
        rerun = micSwitchPendingRef.current
      }
    } finally {
      micSwitchingRef.current = false
    }
  }, [applyMicCapture, buildMicCapture])

  // 语音进行中切换设备或回声消除/降噪开关：自动重采并替换发送轨
  useEffect(() => {
    return useMicDeviceStore.subscribe((state, previous) => {
      if (
        state.selectedId === previous.selectedId &&
        state.echoCancellation === previous.echoCancellation &&
        state.noiseSuppression === previous.noiseSuppression
      ) {
        return
      }
      void restartMicForDeviceChange()
    })
  }, [restartMicForDeviceChange])

  /** 建 PC 并发出 join，麦克风轨收到 offer 后挂上 */
  const startSession = useCallback(() => {
    const active = socketRef.current
    if (!active?.connected || !roomId || !micTrackRef.current) return
    teardownMedia()

    // iceServers 留空，服务端直接给可连通候选；NAT 后由 SHARE_MEDIA_PUBLIC_IP 提供地址
    const pc = new RTCPeerConnection({ iceServers: [] })
    pcRef.current = pc
    // 先 addTrack 再等 offer：否则 recvonly m-line 只 replaceTrack 不会产生 sendonly，服务端收不到声音
    const track = micTrackRef.current
    if (track) pc.addTrack(track)

    pc.onicecandidate = (event) => {
      if (!event.candidate) return
      sendVoice({
        t: 'voice.signal',
        roomId,
        connectionId: connectionIdRef.current,
        kind: 'candidate',
        payload: event.candidate.toJSON(),
      })
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') setMediaConnected(true)
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        setMediaConnected(false)
      }
    }
    pc.ontrack = (event) => {
      const mid = event.transceiver.mid
      if (!mid) return
      const publication = midMapRef.current.get(mid)
      const peer = publication ? peerOfPublication(publication) : null
      if (!peer) return
      attachRemote(peer, event.track)
    }

    sendVoice({
      t: 'voice.join',
      roomId,
      name: username ?? '',
    })
    armWatchdog()
  }, [armWatchdog, attachRemote, roomId, sendVoice, teardownMedia, username])

  const join = useCallback(async () => {
    // enabled=false 表示这条链路没被选中（当前语音由 Piik 承载）
    if (!enabled || !roomId || joining || joined) return
    if (!socketRef.current?.connected) {
      message.error(t('实时连接未就绪，请稍后重试'))
      return
    }
    setJoining(true)
    try {
      const capture = await buildMicCapture()
      capture.track.enabled = micEnabledRef.current
      applyMicCapture(capture)
      publishMicAnalyser(capture.track.enabled ? capture.analyser : null)
      wantJoinedRef.current = true
      startSession()
      setJoined(true)
      setMicEnabled(capture.track.enabled)
    } catch (err) {
      console.error('[voice] join error:', err)
      message.error(err instanceof Error ? err.message : t('加入语音聊天失败'))
      releaseCapture()
    } finally {
      setJoining(false)
    }
  }, [
    enabled,
    joined,
    joining,
    applyMicCapture,
    buildMicCapture,
    releaseCapture,
    roomId,
    startSession,
  ])

  useEffect(() => {
    if (!socket) return

    const onMessage = (raw: unknown) => {
      // 服务端发 JSON 对象；字符串分支兼容二次编码的代理
      let parsed: VoiceServerMessage | null = null
      if (typeof raw === 'string') {
        try {
          parsed = JSON.parse(raw) as VoiceServerMessage
        } catch {
          return
        }
      } else if (raw !== null && typeof raw === 'object') {
        parsed = raw as VoiceServerMessage
      }
      if (!parsed || typeof parsed.t !== 'string') return
      switch (parsed.t) {
        case 'voice.state':
          applyState(parsed)
          return
        case 'voice.signal':
          handleSignal(parsed)
          return
        case 'voice.muted':
          if (parsed.peerId === selfIdRef.current) {
            if (parsed.muted) {
              message.warning(t('您已被管理员语音禁言'))
            } else {
              message.success(t('语音禁言已解除'))
            }
          }
          return
        case 'voice.kicked':
          if (parsed.peerId === selfIdRef.current) {
            message.warning(t('您已被移出语音聊天'))
            leave()
          }
          return
        case 'voice.error':
          // voice 事件即发即忘，失败靠 voice.error 返回
          if (parsed.message) message.error(parsed.message)
          return
        default:
          return
      }
    }

    const onDisconnect = () => {
      // 断连时摘掉 PC 但保留采集，重连后直接重建会话
      teardownMedia()
      setMediaConnected(false)
      if (wantJoinedRef.current) {
        message.warning(t('与服务器的连接已断开，正在重连...'), {
          duration: 5000,
        })
      }
    }

    const onConnect = () => {
      if (wantJoinedRef.current && micTrackRef.current && !pcRef.current) {
        startSession()
      }
    }

    socket.on(VOICE_EVENT, onMessage)
    socket.on('disconnect', onDisconnect)
    socket.on('connect', onConnect)
    return () => {
      socket.off(VOICE_EVENT, onMessage)
      socket.off('disconnect', onDisconnect)
      socket.off('connect', onConnect)
    }
  }, [applyState, handleSignal, leave, socket, startSession, teardownMedia])

  const toggleMic = useCallback(() => {
    if (voiceMutedIds.has(selfIdRef.current ?? '')) {
      message.warning(t('您已被管理员语音禁言'))
      return
    }
    const track = micTrackRef.current
    if (!track) return
    track.enabled = !track.enabled
    setMicEnabled(track.enabled)
    micEnabledRef.current = track.enabled
    // 静音时停止发布电平
    publishMicAnalyser(track.enabled ? localAnalyserRef.current : null)
  }, [voiceMutedIds])

  const toggleMonitor = useCallback(() => {
    setMonitorEnabled((prev) => !prev)
  }, [])

  // 反送按浏览器分派：Firefox 元素播放实时流有缓冲积压，改走 AudioContext 直连
  const isFirefox = /firefox/i.test(navigator.userAgent)
  useEffect(() => {
    const on = joined && monitorEnabled
    if (isFirefox) {
      if (monitorGainRef.current) monitorGainRef.current.gain.value = on ? 1 : 0
      monitorAudioRef.current?.pause()
      return
    }
    if (!on) {
      monitorAudioRef.current?.pause()
      return
    }
    const stream = localStreamRef.current
    if (!stream) return
    if (!monitorAudioRef.current) {
      const audio = document.createElement('audio')
      audio.autoplay = true
      audio.dataset.voiceMonitor = 'self'
      audio.style.display = 'none'
      document.body.appendChild(audio)
      monitorAudioRef.current = audio
    }
    const audio = monitorAudioRef.current
    if (audio.srcObject !== stream) audio.srcObject = stream
    audio.volume = micVolumeRef.current
    void audio.play().catch(() => {})
    // captureRevision：切换麦克风后重新把新流挂给反送节点
  }, [captureRevision, joined, monitorEnabled, isFirefox])

  const setGlobalVolume = useCallback(
    (value: number) => {
      const clamped = Math.max(0, Math.min(1, value))
      setGlobalVolumeState(clamped)
      globalVolumeRef.current = clamped
      for (const id of Array.from(remoteRef.current.keys())) applyVolume(id)
    },
    [applyVolume]
  )

  const setPeerVolume = useCallback((id: string, value: number) => {
    const clamped = Math.max(0, Math.min(1, value))
    setPeerVolumes((prev) => new Map(prev).set(id, clamped))
    peerVolumesRef.current.set(id, clamped)
    const entry = remoteRef.current.get(id)
    if (entry)
      entry.audio.volume = Math.max(
        0,
        Math.min(1, clamped * globalVolumeRef.current)
      )
  }, [])

  const setMicVolume = useCallback((value: number) => {
    const clamped = Math.max(0, Math.min(1, value))
    setMicVolumeState(clamped)
    micVolumeRef.current = clamped
    if (micGainRef.current) micGainRef.current.gain.value = clamped
    if (monitorAudioRef.current) monitorAudioRef.current.volume = clamped
  }, [])

  const muteVoiceMember = useCallback(
    async (id: string, muted: boolean) => {
      if (!roomId) return { success: false, message: t('未在房间中') }
      sendVoice({ t: 'voice.mute', roomId, peerId: id, muted })
      // 结果由 voice.state / voice.error 推回，无 ack
      return { success: true }
    },
    [roomId, sendVoice]
  )

  const kickVoiceMember = useCallback(
    async (id: string) => {
      if (!roomId) return { success: false, message: t('未在房间中') }
      sendVoice({ t: 'voice.kick', roomId, peerId: id })
      return { success: true }
    },
    [roomId, sendVoice]
  )

  useEffect(() => {
    if (!joined) return
    const read = (analyser: AnalyserNode | null): number => {
      if (!analyser) return 0
      const data = new Uint8Array(analyser.frequencyBinCount)
      analyser.getByteTimeDomainData(data)
      let sum = 0
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128
        sum += v * v
      }
      return Math.min(1, Math.sqrt(sum / data.length) * 4)
    }
    const timer = window.setInterval(() => {
      const next = new Map<string, number>()
      next.set('self', read(localAnalyserRef.current))
      for (const [id, entry] of remoteRef.current)
        next.set(id, read(entry.analyser))
      setAudioLevels(next)
    }, 200)
    return () => window.clearInterval(timer)
  }, [joined])

  useEffect(() => {
    if (!joined) return
    let cancelled = false
    const run = async () => {
      const protocol = await detectTransportProtocol(pcRef.current)
      if (cancelled || !protocol) return
      setTransport(protocol)
    }
    const timer = window.setTimeout(() => void run(), 2500)
    const interval = window.setInterval(() => void run(), 15000)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.clearInterval(interval)
    }
  }, [joined])

  // 卸载时 close 可能二次调用，需 catch Promise 拒绝
  useEffect(() => {
    return () => {
      clearWatchdog()
      pcRef.current?.close()
      pcRef.current = null
      captureCtxRef.current?.close().catch(() => {})
      captureCtxRef.current = null
      levelsCtxRef.current?.close().catch(() => {})
      levelsCtxRef.current = null
    }
  }, [clearWatchdog])

  return {
    joined,
    joining,
    micEnabled,
    mediaConnected,
    selfId,
    members,
    transport,
    globalVolume,
    peerVolumes,
    micVolume,
    monitorEnabled,
    audioLevels,
    voiceMutedIds,
    join,
    leave,
    toggleMic,
    toggleMonitor,
    setGlobalVolume,
    setPeerVolume,
    setMicVolume,
    muteVoiceMember,
    kickVoiceMember,
  }
}
