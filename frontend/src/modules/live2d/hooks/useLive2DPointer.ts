import { useEffect } from 'react'
import type { Socket } from 'socket.io-client'
import {
  LIVE2D_EVENT,
  LIVE2D_STATE_EPSILON,
  LIVE2D_STATE_INTERVAL_MS,
} from '../constants'
import { normalizePointer, roundCoord } from '../core/pointer-map'
import { setFace, setLocalPointer, setVoiceMouth } from '../core/scene'
import {
  LIVE2D_VOICE_EPSILON,
  LIVE2D_VOICE_KEEPALIVE_MS,
  micLevelToMouth,
} from '../core/lip-sync'
import { hasMicLevel, readMicLevel } from '@/modules/voice-chat/lib/mic-level'
import { LIVE2D_POSE_FLAG } from '../types'
import type { FaceTracker } from '../core/face-tracker'

// 本机输入 → 15Hz 上行
//
// 优先级：摄像头动捕（有脸时最高，鼠标与语音让位）> 语音口型（无脸时只推嘴，
// 眼与表情仍归引擎）> 鼠标/触摸（视线来源）。动捕的张嘴幅度与睁眼程度走同一条
// live2d-state，不额外开事件。
// 本地先写场景再上行；移动量小于阈值不发，服务端还有 40ms 门限

export interface UseLive2DPointerOptions {
  socket: Socket | null
  roomId: string
  sid: string
  active: boolean
  /** 摄像头动捕实例，null 时只用鼠标 */
  tracker?: FaceTracker | null
  /**
   * 语音口型：用本机麦克风响度推动嘴型
   *
   * 只在没有摄像头脸时生效，摄像头测出的嘴更准。电平取自语音模块已有的
   * AnalyserNode，不额外开设备也不上传音频（见 voice-chat/lib/mic-level）
   */
  lipSync?: boolean
}

/** 上行 live2d-state 的形状，m/e/p 只在动捕时有 */
interface Live2DStatePayload {
  roomId: string
  x: number
  y: number
  a: number
  m?: number
  e?: number
  /**
   * 面部姿态数组，0~1 编码
   *
   * 前 3 项为嘴形、眉毛、滚转，后 9 项为 3D 头部与眼球，末位是
   * LIVE2D_POSE_FLAG 位掩码。追加在末尾而非新开字段：服务端按长度解析，
   * 老客户端只发 3 项也照样能用
   */
  p?: number[]
}

/** 一帧面部采样，全部 0~1，与协议同口径 */
interface Live2DFaceSample {
  mouth: number
  eyes: number
  eyeLeft: number
  eyeRight: number
  form: number
  brow: number
  roll: number
  headX: number
  headY: number
  offX: number
  offY: number
  depth: number
  gazeX: number
  gazeY: number
  headActive: boolean
  eyeActive: boolean
}

/** 一帧面部采样里的 3D 与眼球字段，本地场景与上行共用同一份编码 */
interface Live2DFaceExtras {
  headX: number
  headY: number
  offX: number
  offY: number
  depth: number
  gazeX: number
  gazeY: number
  eyeLeft: number
  eyeRight: number
  /** 这一帧 3D 头部、眼球是否有效，决定接收端要不要接管 */
  headActive: boolean
  eyeActive: boolean
}

/**
 * -1~1 映射到 0~1
 *
 * 本地算的是带方向的偏离量（-1 撇嘴、+1 笑），协议统一用 0~1 编码，
 * 服务端只需一次 clamp
 */
function encodeSigned(v: number): number {
  const n = Number.isFinite(v) ? v : 0
  return Math.min(1, Math.max(0, n / 2 + 0.5))
}

/** 把「这一帧两个通道是否有效」压成 p 数组最后一位 */
function poseFlags(face: Live2DFaceSample): number {
  return (
    (face.headActive ? LIVE2D_POSE_FLAG.HEAD : 0) |
    (face.eyeActive ? LIVE2D_POSE_FLAG.EYE : 0)
  )
}

export function useLive2DPointer({
  socket,
  roomId,
  sid,
  active,
  tracker = null,
  lipSync = false,
}: UseLive2DPointerOptions): void {
  useEffect(() => {
    if (!active || !socket || !roomId || !sid) return

    let lastAt = 0
    let lastX = -1
    let lastY = -1
    // 是否已经发过面部数据：决定关闭动捕时要不要补一帧「闭嘴、睁眼」
    let sentFace = false
    // 是否发过语音嘴型：卸载时要补一帧闭嘴，否则别人那边角色会一直张着嘴
    let sentVoice = false
    // 上一次上报的语音嘴型；-1 表示还没发过（0 也是合法值，不能用 0 当哨兵）
    let lastVoice = -1
    // 上一次发语音帧的时刻：拖长元音时响度几乎不动，只靠「变了才发」会在
    // 句子中间合上嘴（服务端 voiceAt 600ms 过期）
    let lastVoiceAt = 0

    /**
     * 采样与上行间隔
     *
     * 高精度档 20Hz（50ms），给服务端 40ms 门限留余量；标准与流畅档 15Hz，
     * 再提高只会更早被门限丢弃
     */
    const sendGap = () =>
      tracker?.getConfig().quality === 'precise' ? 50 : LIVE2D_STATE_INTERVAL_MS

    const send = (
      x: number,
      y: number,
      ar: number,
      face: Live2DFaceSample | null,
      voice: number | null
    ) => {
      const now = performance.now()
      if (now - lastAt < sendGap()) return
      const pointerMoved =
        Math.abs(x - lastX) >= LIVE2D_STATE_EPSILON ||
        Math.abs(y - lastY) >= LIVE2D_STATE_EPSILON
      // 语音变了才发，静音段抖动不值得占上行；动捕开着则固定上报，
      // 否则面部数据过期后对方模型会自己眨眼
      const voiceChanged =
        voice !== null && Math.abs(voice - lastVoice) >= LIVE2D_VOICE_EPSILON
      // 正在发声就按保活间隔补帧；静音（0）不补——嘴本来就该闭着
      const voiceDue =
        voice !== null &&
        voice > 0 &&
        now - lastVoiceAt >= LIVE2D_VOICE_KEEPALIVE_MS
      if (!pointerMoved && face === null && !voiceChanged && !voiceDue) return

      lastAt = now
      lastX = x
      lastY = y
      setLocalPointer(sid, x, y)
      const payload: Live2DStatePayload = {
        roomId,
        x: roundCoord(x),
        y: roundCoord(y),
        a: roundCoord(ar, 2),
      }
      if (face) {
        sentFace = true
        setFace(sid, face.mouth, face.eyes, {
          form: face.form,
          brow: face.brow,
          roll: face.roll,
          headX: face.headX,
          headY: face.headY,
          offX: face.offX,
          offY: face.offY,
          depth: face.depth,
          gazeX: face.gazeX,
          gazeY: face.gazeY,
          eyeLeft: face.eyeLeft,
          eyeRight: face.eyeRight,
          headActive: face.headActive,
          eyeActive: face.eyeActive,
        })
        payload.m = roundCoord(face.mouth)
        payload.e = roundCoord(face.eyes)
        payload.p = [
          roundCoord(face.form),
          roundCoord(face.brow),
          roundCoord(face.roll),
          roundCoord(face.headX),
          roundCoord(face.headY),
          roundCoord(face.offX),
          roundCoord(face.offY),
          roundCoord(face.depth),
          roundCoord(face.gazeX),
          roundCoord(face.gazeY),
          roundCoord(face.eyeLeft),
          roundCoord(face.eyeRight),
          poseFlags(face),
        ]
      } else if (voice !== null) {
        // 只带 m 不带 e/p：服务端据此归到语音口型通道，给 e 等于宣称眼睛也
        // 归我管，模型整段说话都不会眨眼
        sentVoice = true
        lastVoice = voice
        lastVoiceAt = now
        setVoiceMouth(sid, voice)
        payload.m = roundCoord(voice)
      }
      socket.emit(LIVE2D_EVENT.STATE, payload)
    }

    const emitPointer = (clientX: number, clientY: number) => {
      // 动捕在跟踪时，鼠标不再抢控制权
      if (tracker?.hasFace()) return
      const sample = normalizePointer(
        clientX,
        clientY,
        window.innerWidth,
        window.innerHeight
      )
      send(sample.x, sample.y, sample.ar, null, null)
    }

    // 摄像头与语音采样定时器，节流由 send 判断；用 setInterval 而非 rAF，
    // 页面切后台时也保持 15Hz 不发生空档
    const sampler =
      (tracker || lipSync) &&
      window.setInterval(() => {
        const pose = tracker?.getPose() ?? null
        if (pose) {
          const ar = window.innerWidth / Math.max(1, window.innerHeight)
          send(
            pose.gaze.x,
            pose.gaze.y,
            ar,
            {
              mouth: pose.mouth,
              eyes: pose.eyes,
              eyeLeft: pose.eyeLeft,
              eyeRight: pose.eyeRight,
              form: encodeSigned(pose.form),
              brow: encodeSigned(pose.brow),
              roll: encodeSigned(pose.roll),
              headX: encodeSigned(pose.head.x),
              headY: encodeSigned(pose.head.y),
              offX: encodeSigned(pose.offset.x),
              offY: encodeSigned(pose.offset.y),
              depth: encodeSigned(pose.depth),
              gazeX: encodeSigned(pose.eye.x),
              gazeY: encodeSigned(pose.eye.y),
              headActive: pose.headActive,
              eyeActive: pose.eyeActive,
            },
            null
          )
          return
        }
        // 动捕开着但没有脸（人走开、光线太暗）：退回语音口型，别让嘴僵在最后一帧
        if (!lipSync || !hasMicLevel()) return
        const ar = window.innerWidth / Math.max(1, window.innerHeight)
        // 还没收到指针时用画面中心：发 0.5 而不是 -1，否则模型会盯左下角
        send(
          lastX >= 0 ? lastX : 0.5,
          lastY >= 0 ? lastY : 0.5,
          ar,
          null,
          micLevelToMouth(readMicLevel())
        )
      }, 33)

    const onPointer = (event: PointerEvent) =>
      emitPointer(event.clientX, event.clientY)
    const onTouch = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (touch) emitPointer(touch.clientX, touch.clientY)
    }

    // passive：房间里有滚动容器，不能因为这里监听就让滚动变卡
    window.addEventListener('pointermove', onPointer, { passive: true })
    window.addEventListener('touchmove', onTouch, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onPointer)
      window.removeEventListener('touchmove', onTouch)
      if (sampler) window.clearInterval(sampler)
      // 关掉动捕时补一帧闭嘴、睁眼、中性表情，否则对方模型停在最后一帧
      // （服务端只在收到面部数据时才转发 m/e/p）
      if (sentFace) {
        // 中性帧要连 3D 与眼球一起归位，否则对方模型停在你最后转头或斜眼的角度
        const neutral: Live2DFaceExtras = {
          headX: 0.5,
          headY: 0.5,
          offX: 0.5,
          offY: 0.5,
          depth: 0.5,
          gazeX: 0.5,
          gazeY: 0.5,
          eyeLeft: 1,
          eyeRight: 1,
          headActive: false,
          eyeActive: false,
        }
        setFace(sid, 0, 1, { form: 0.5, brow: 0.5, roll: 0.5, ...neutral })
        socket.emit(LIVE2D_EVENT.STATE, {
          roomId,
          x: roundCoord(Math.max(0, lastX)),
          y: roundCoord(Math.max(0, lastY)),
          a: roundCoord(window.innerWidth / Math.max(1, window.innerHeight), 2),
          m: 0,
          e: 1,
          p: [
            0.5,
            0.5,
            0.5,
            neutral.headX,
            neutral.headY,
            neutral.offX,
            neutral.offY,
            neutral.depth,
            neutral.gazeX,
            neutral.gazeY,
            neutral.eyeLeft,
            neutral.eyeRight,
            0,
          ],
        })
      } else if (sentVoice) {
        // 只发过语音嘴型的（没开摄像头），补一帧闭嘴，只带 m
        setVoiceMouth(sid, 0)
        socket.emit(LIVE2D_EVENT.STATE, {
          roomId,
          x: roundCoord(Math.max(0, lastX)),
          y: roundCoord(Math.max(0, lastY)),
          a: roundCoord(window.innerWidth / Math.max(1, window.innerHeight), 2),
          m: 0,
        })
      }
    }
  }, [socket, roomId, sid, active, tracker, lipSync])
}
