/** 语音入口：backend 取自 /api/voice/status；两个 hook 都调用保持序列稳定，未选中的空转 */
import type { UseVoiceChatOptions, VoiceChatController } from '../types'
import { usePiikVoice } from '@/modules/piik-voice/usePiikVoice'
import { useSfuVoice } from './useSfuVoice'
import { useVoiceBackend } from './useVoiceStatus'
import { useSocket } from '@/hooks/useSocket'

export function useVoiceChat(
  options: UseVoiceChatOptions
): VoiceChatController {
  const { socket } = useSocket()
  const backend = useVoiceBackend()
  const piik = usePiikVoice({ ...options, enabled: backend === 'piik' })
  const sfu = useSfuVoice({ ...options, socket, enabled: backend === 'sfu' })
  return backend === 'piik' ? piik : sfu
}

export type {
  VoiceMember,
  VoiceChatController,
  VoiceTransport,
  UseVoiceChatOptions,
} from '../types'
