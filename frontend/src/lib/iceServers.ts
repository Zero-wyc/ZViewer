/** 浏览器 ICE 配置：只配公共 STUN，中继由服务端 SFU 承担；STUN 按国内可用性排序 */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.cdnbye.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

/** NAT 预测 survey 目的地：ICE_SERVERS 第二、第三个地址，恰好两个才启用预测；不可达只少一个观测点 */
export const NAT_PREDICTION_AUX_STUN_URLS: readonly string[] = [
  'stun:stun.cdnbye.com:3478',
  'stun:stun.l.google.com:19302',
]
