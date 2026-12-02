/** 浏览器 ICE 配置：只配公共 STUN，中继由服务端 SFU 承担；STUN 按国内可用性排序 */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.cdnbye.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]
