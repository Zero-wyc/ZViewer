// 本机麦克风电平共享读数口：Live2D 角色在房间页另一子树，拿不到 useVoiceChat 的返回值
// 复用已建好的 AnalyserNode，再开一次 getUserMedia 会亮第二盏麦克风灯并抢占设备
// 采集建好时发布节点，停止采集或静音时发布 null，由 Live2D 口型以 15Hz 读取

let node: AnalyserNode | null = null
// 缓冲区复用，15Hz 读一次；显式标成 Uint8Array 会被放宽为 ArrayBufferLike，getByteTimeDomainData 不收
let buffer = new Uint8Array(0)

/** 发布/清除本机麦克风的观测节点，null 表示当前没有可用电平 */
export function publishMicAnalyser(analyser: AnalyserNode | null): void {
  node = analyser
  // 不同节点的 fftSize 可能不同，复用会拿到半截数据
  buffer = new Uint8Array(0)
}

/** 当前是否有可用的麦克风电平（已加入语音、未静音、采集成功） */
export function hasMicLevel(): boolean {
  return node !== null
}

/** 读一次本机麦克风电平（0~1），口径与语音面板音量表一致：时域 RMS × 4，夹到 0~1 */
export function readMicLevel(): number {
  const analyser = node
  if (!analyser) return 0
  const size = analyser.fftSize
  if (size <= 0) return 0
  if (buffer.length !== size) buffer = new Uint8Array(size)
  analyser.getByteTimeDomainData(buffer)
  let sum = 0
  for (let i = 0; i < buffer.length; i += 1) {
    const v = (buffer[i] - 128) / 128
    sum += v * v
  }
  return Math.min(1, Math.sqrt(sum / buffer.length) * 4)
}
