import { captureDisplay } from '../screen-sharing/core/capture'
import type { QualityProfile } from '../screen-sharing/core/quality'
import {
  captureNativeDisplay,
  desktopShellOrigin,
  isNativeCaptureCancelled,
  isNativeCaptureFailed,
  type NativeCaptureRequest,
  type NativeDisplayHandle,
} from './desktop-video'
import {
  captureAudioParams,
  captureOptionsForProfile,
  captureVideoParams,
  type CaptureAudioParams,
  type CapturePrefs,
} from './capture-prefs'
import { t as translate } from '@/i18n'

/**
 * 一条采集流上登记的原生资源释放动作（壳画面 / 声音图）。
 * 调用点只认 releaseRoomDisplay(stream)，不必知道这条流底下是 canvas 还是 getDisplayMedia。
 */
const releases = new WeakMap<MediaStream, () => void>()

export function releaseRoomDisplay(stream?: MediaStream | null) {
  if (!stream) return
  const release = releases.get(stream)
  if (!release) return
  releases.delete(stream)
  release()
}

/** 追加释放动作：先登记的先生效（壳画面先停，再拆声音图）。 */
function addRelease(stream: MediaStream, release: () => void) {
  const previous = releases.get(stream)
  releases.set(
    stream,
    previous
      ? () => {
          previous()
          release()
        }
      : release
  )
}

/**
 * 在点击任务里就建 AudioContext 并起 resume。
 * 跨源 WebView 里，用户手势过后才建的 context 会一直 suspended，等选择器关掉再 resume 已经来不及。
 */
function startRoomAudio() {
  const ctx = new AudioContext({ sampleRate: 48000 })
  const resumed = ctx.resume().then(
    () => true,
    () => false
  )
  return { ctx, resumed }
}

/** 已经接通的原生系统声：音轨（可能是 null，表示用户选了不共享声音）+ 停止方法。 */
interface RoomAudioHandle {
  track: MediaStreamTrack | null
  release: () => void
}

/**
 * 向壳申请原生系统声并等接线完成：PCM 经 MessageChannel 送进来，
 * 由 AudioContext 排进输出音轨。失败时自己收拾干净再抛错。
 *
 * 带 params 时壳直接按「捕获设置」里的声音来源开采集（mode/pid），
 * 不再弹它自己的声音确认框；不带则保持旧行为，由壳弹框让用户选。
 */
async function openRoomAudio(
  origin: string,
  ctx: AudioContext,
  resumed: Promise<boolean>,
  params?: CaptureAudioParams
): Promise<RoomAudioHandle> {
  const { port1, port2 } = new MessageChannel()
  const output = ctx.createMediaStreamDestination()
  let next = 0,
    closed = false
  function release() {
    if (closed) return
    closed = true
    try {
      port1.postMessage({ type: 'stop' })
    } catch {
      // 父窗口已经卸载
    }
    port1.close()
    void ctx.close().catch(() => {})
    output.stream.getTracks().forEach((t) => t.stop())
    window.removeEventListener('pagehide', release)
  }
  window.addEventListener('pagehide', release, { once: true })
  try {
    if (
      !(await Promise.race([
        resumed,
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 3000)
        ),
      ]))
    ) {
      throw new Error(
        translate('桌面声音未能启动，请重新点击共享或关闭共享声音')
      )
    }
    await new Promise<void>((resolve, reject) => {
      // 壳弹框等用户选的时候要等比 45s 久得多，所以允许「pending」把死线放宽。
      let timeout: ReturnType<typeof setTimeout> = setTimeout(
        () => reject(new Error(translate('桌面音频授权超时'))),
        45000
      )
      const arm = (ms: number, message: string) => {
        clearTimeout(timeout)
        timeout = setTimeout(() => reject(new Error(message)), ms)
      }
      port1.onmessage = ({ data }) => {
        if (data?.type === 'pending') {
          // 壳已经弹出声音/画面选择框：等用户动手，别催。
          arm(300000, translate('等待选择共享内容超时'))
          return
        }
        if (data?.type === 'ready') {
          clearTimeout(timeout)
          if (data.mode === 'pcm') resolve()
          else {
            // 用户选了「不共享声音」：画面照常，只把声音图拆掉。
            release()
            resolve()
          }
        } else if (data?.type === 'error') {
          clearTimeout(timeout)
          reject(new Error(data.message))
        } else if (
          data?.type === 'pcm' &&
          data.data instanceof ArrayBuffer &&
          data.data.byteLength % 4 === 0 &&
          data.data.byteLength > 0
        ) {
          const pcm = new Int16Array(data.data),
            frames = pcm.length / 2
          if (next > ctx.currentTime + 0.25) return
          const buffer = ctx.createBuffer(2, frames, 48000)
          for (let c = 0; c < 2; c++) {
            const out = buffer.getChannelData(c)
            for (let i = 0; i < frames; i++) out[i] = pcm[2 * i + c] / 32768
          }
          const source = ctx.createBufferSource()
          source.buffer = buffer
          source.connect(output)
          if (next < ctx.currentTime) next = ctx.currentTime + 0.045
          source.start(next)
          next += buffer.duration
        }
      }
      window.parent.postMessage(
        params
          ? { type: 'zv-room-audio', action: 'open', request: { params } }
          : { type: 'zv-room-audio', action: 'open' },
        origin,
        [port2]
      )
    })
    return { track: output.stream.getAudioTracks()[0] ?? null, release }
  } catch (error) {
    release()
    throw error
  }
}

/** 把接通的系统声挂到画面流上，并把释放动作登记到这条流。 */
function attachRoomAudio(
  stream: MediaStream,
  audio: RoomAudioHandle
): MediaStream {
  addRelease(stream, audio.release)
  stream
    .getVideoTracks()[0]
    ?.addEventListener('ended', audio.release, { once: true })
  if (audio.track) stream.addTrack(audio.track)
  return stream
}

/** 壳里退回系统选择器：画面用 getDisplayMedia，声音用已经接通的原生 loopback。 */
async function captureDisplayWithRoomAudio(
  profile: QualityProfile,
  room: RoomAudioHandle
): Promise<MediaStream> {
  let stream: MediaStream
  try {
    stream = await captureDisplay(profile, { systemAudio: false })
  } catch (error) {
    room.release()
    throw error
  }
  return attachRoomAudio(stream, room)
}

/**
 * 画面来自系统选择器 + 壳原生系统声（旧的壳内采集路径）。
 * 不在壳里、或调用方不要系统声时，原样走 captureDisplay。
 */
export async function captureRoomDisplay(
  profile: QualityProfile,
  options: { systemAudio?: boolean } = {}
): Promise<MediaStream> {
  const origin = desktopShellOrigin()
  if (!origin || options.systemAudio === false) {
    return captureDisplay(profile, options)
  }
  const audio = startRoomAudio()
  const room = await openRoomAudio(origin, audio.ctx, audio.resumed)
  return captureDisplayWithRoomAudio(profile, room)
}

/**
 * 房主侧采集入口：桌面壳里优先「原生画面 + 原生系统声」，其余走原来的 getDisplayMedia。
 *
 * 画面与声音的请求都带上页面里「捕获设置」选好的参数，壳按参数直接开采集、
 * 不再弹自己的确认框——用户只会看到页面上的那个设置对话框。
 * 声音来源为「不共享声音」时只发画面请求，链路上不会出现音频。
 *
 * 原生画面失败不能让整场共享失败：只要不是用户主动取消，就退回系统选择器；
 * 用户取消说明他不想共享，再弹一次选择器只会惹人。
 */
export async function captureRoomMedia(
  profile: QualityProfile,
  options: { systemAudio?: boolean; capturePrefs?: CapturePrefs } = {}
): Promise<MediaStream> {
  const origin = desktopShellOrigin()
  if (!origin) {
    // 普通浏览器：没有原生采集能力，直接用系统选择器。
    // 这是每次开播都会命中的正常路径，只留 debug 级别，避免控制台像在报错；
    // 需要排查「为什么没进壳」时，把 verbose 打开即可看到父页来源。
    console.debug(
      '[share] fallback to getDisplayMedia (not in desktop shell)',
      {
        ancestors: Array.from(location.ancestorOrigins || []),
        referrer: document.referrer,
      }
    )
    return captureDisplay(profile, options)
  }
  // 声音的 AudioContext 必须在点击任务里建好，等原生采集回来就晚了。
  const audio = startRoomAudio()
  // 画面请求带上「捕获设置」里的来源与采集参数；没有偏好时退回旧行为（壳自己弹框）。
  const request: NativeCaptureRequest | null = options.capturePrefs
    ? {
        params: captureVideoParams(options.capturePrefs),
        options: captureOptionsForProfile(
          profile,
          options.capturePrefs.video.method
        ),
      }
    : null
  const audioParams: CaptureAudioParams | null = options.capturePrefs
    ? captureAudioParams(options.capturePrefs)
    : null
  // 声音来源选「不共享声音」时，链路上不该出现音频请求——壳只有收到请求才会开
  // loopback 或弹框，这里直接跳过。观众端已经从房间拿到影片音轨时，房主也会关掉
  // 「共享系统声音」，两种「不要声音」都只开原生画面，否则又会退回系统选择器。
  const wantsAudio =
    options.systemAudio !== false && audioParams?.mode !== 'none'
  if (!wantsAudio) {
    void audio.ctx.close().catch(() => {})
    try {
      const native = await captureNativeDisplay(profile, request)
      addRelease(native.stream, native.stop)
      console.info('[share] native capture active (video only)')
      return native.stream
    } catch (error) {
      // 取消或壳明确报错（例如窗口已最小化）都不该再弹系统选择器，
      // 直接把原因交给调用方显示。
      if (isNativeCaptureCancelled(error) || isNativeCaptureFailed(error)) {
        throw error
      }
      console.warn('[share] native capture failed:', error)
      return captureDisplay(profile, options)
    }
  }
  // 第一步：对话框（声音 + 画面来源），拿到接通的声音图。
  const room = await openRoomAudio(
    origin,
    audio.ctx,
    audio.resumed,
    audioParams ?? undefined
  )
  // 第二步：按刚才选的画面来源开原生采集，壳里不再弹第二个框。
  let native: NativeDisplayHandle
  try {
    native = await captureNativeDisplay(profile, request)
  } catch (error) {
    if (isNativeCaptureCancelled(error) || isNativeCaptureFailed(error)) {
      room.release()
      throw error
    }
    console.warn(
      '[share] native capture failed, falling back to display picker:',
      error
    )
    // 复用已经接通的声音图：手势已经用掉，重建的 AudioContext 会一直 suspended。
    return captureDisplayWithRoomAudio(profile, room)
  }
  // 释放动作登记在这条流上：stop()/卸载只调 releaseRoomDisplay(stream) 就够。
  addRelease(native.stream, native.stop)
  console.info('[share] native capture active (video + room audio)')
  return attachRoomAudio(native.stream, room)
}
