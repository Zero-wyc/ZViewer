/**
 * 语音协议的纯函数部分；这几条约束错了不会报错，只会没声音
 * answer 必须原样带回 offer 的 revision，tracks[] 只列自己真正发的那条
 * 自己的 m-line 按 publicationId 认，不能按顺序猜
 */

export interface VoiceTrackRef {
  mid: string
  publicationId: string
}

export interface VoiceDescription {
  revision: number
  sdp: RTCSessionDescriptionInit
  tracks: VoiceTrackRef[]
}

/** 发布身份，与服务端派生规则一致（voice_<peerId>） */
export function publicationOf(peerID: string): string {
  return `voice_${peerID}`
}

/** 从发布身份取回 peerId，非本方案的发布返回 null */
export function peerOfPublication(publicationID: string): string | null {
  return publicationID.startsWith('voice_')
    ? publicationID.slice('voice_'.length)
    : null
}

/**
 * 找出我往哪条 m-line 发
 * offer 里既有我发的也有我收的，顺序由服务端槽位分配决定，只能按 publicationId 认
 */
export function ownSendMid(
  description: VoiceDescription,
  selfPeerID: string | null
): string {
  if (!selfPeerID) return ''
  const own = publicationOf(selfPeerID)
  for (const track of description.tracks) {
    if (track.publicationId === own) return track.mid
  }
  return ''
}

/**
 * 组装 answer 载荷
 * bound 表示麦克风是否真的挂到那条 m-line，没挂上就不能声明在发
 */
export function buildAnswerPayload(options: {
  description: VoiceDescription
  sdp: string
  selfPeerID: string | null
  sendMid: string
  bound: boolean
}): {
  revision: number
  sdp: RTCSessionDescriptionInit
  tracks: VoiceTrackRef[]
} {
  const tracks: VoiceTrackRef[] =
    options.bound && options.sendMid && options.selfPeerID
      ? [
          {
            mid: options.sendMid,
            publicationId: publicationOf(options.selfPeerID),
          },
        ]
      : []
  return {
    // 服务端拿它跟 pending 比，不等就整条拒绝
    revision: options.description.revision,
    sdp: { type: 'answer', sdp: options.sdp },
    tracks,
  }
}
