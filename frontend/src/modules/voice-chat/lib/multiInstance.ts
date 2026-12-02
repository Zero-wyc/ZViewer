/**
 * 语音多实例，仅供测试：同一登录用户可在多个标签页同时加入同一房间语音
 * 是否生效由服务端 roomMultiInstanceLogin 开关决定；客户端始终生成并上报本标签页的 instanceId（sessionStorage）
 * 开关关闭时服务端忽略该字段，开启时以 user:{userId}#{instanceId} 作为语音成员键
 */
const INSTANCE_KEY = 'zviewer-voice-instance-id'

/** 当前标签页的语音实例 ID，恒返回；惰性生成并写入 sessionStorage，存储不可用时每次加载随机生成 */
export function getVoiceInstanceId(): string {
  try {
    let id = sessionStorage.getItem(INSTANCE_KEY)
    if (!id) {
      id = Math.random().toString(36).slice(2, 10)
      sessionStorage.setItem(INSTANCE_KEY, id)
    }
    return id
  } catch {
    return Math.random().toString(36).slice(2, 10)
  }
}
