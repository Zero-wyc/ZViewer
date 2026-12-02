import type { VoiceTransport } from '../types'

/**
 * 从 RTCPeerConnection 解析当前生效的媒体传输协议
 * 取被选中的 candidate-pair（Chrome 的 selected、规范的 nominated + succeeded），读其本地候选协议
 * 经 TURN 中继时得到的就是中继出线协议；两条语音实现共用同一判定口径
 */
export async function detectTransportProtocol(
  pc: RTCPeerConnection | undefined | null
): Promise<VoiceTransport | null> {
  if (!pc || pc.connectionState === 'closed') return null
  try {
    const stats = await pc.getStats()
    let localId: string | null = null
    const protocols = new Map<string, string>()
    stats.forEach((report) => {
      const r = report as unknown as {
        type: string
        id: string
        state?: string
        selected?: boolean
        nominated?: boolean
        localCandidateId?: string
        protocol?: string
      }
      if (r.type === 'candidate-pair') {
        if (
          r.selected === true ||
          (r.state === 'succeeded' && r.nominated === true)
        ) {
          localId = r.localCandidateId ?? null
        }
      } else if (
        r.type === 'local-candidate' &&
        typeof r.protocol === 'string'
      ) {
        protocols.set(r.id, r.protocol)
      }
    })
    if (!localId) return null
    const protocol = protocols.get(localId)
    return protocol === 'tcp' ? 'tcp' : protocol === 'udp' ? 'udp' : null
  } catch {
    return null
  }
}
