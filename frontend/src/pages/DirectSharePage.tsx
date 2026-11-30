import { useCallback, useEffect, useRef, useState } from 'react'
import { Monitor, Power, Link2, CheckCircle2 } from 'lucide-react'
import { PageBackButton } from '@/components/PageBackButton'
import { Button } from '@/components/ui/Button'
import { CopyButton } from '@/components/ui/CopyButton'
import { Card } from '@/components/ui/Card'
import { Space } from '@/components/ui/Space'
import { Title, Paragraph } from '@/components/ui/Typography'
import { Tag } from '@/components/ui/Tag'
import { message } from '@/components/ui/message'
import { ConnectionStatsPanel } from '@/modules/screen-sharing/components/ConnectionStatsPanel'
import { LiveArtPlayer } from '@/modules/art-player'
import { ICE_SERVERS } from '@/lib/iceServers'
import { t } from '@/i18n'

interface DirectSignalData {
  sdp: RTCSessionDescriptionInit
  candidates: RTCIceCandidateInit[]
}

type ShareStep =
  'idle' | 'gathering' | 'offer-ready' | 'connecting' | 'connected'

function waitForIceGatheringComplete(
  pc: RTCPeerConnection,
  timeoutMs = 10000
): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve()
      return
    }

    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, timeoutMs)

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        cleanup()
        resolve()
      }
    }

    const cleanup = () => {
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onStateChange)
    }

    pc.addEventListener('icegatheringstatechange', onStateChange)
  })
}

function serializeSignal(data: DirectSignalData): string {
  return JSON.stringify(data, null, 2)
}

function parseSignal(text: string): DirectSignalData | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (
      parsed &&
      typeof parsed === 'object' &&
      'sdp' in parsed &&
      'candidates' in parsed &&
      Array.isArray((parsed as DirectSignalData).candidates)
    ) {
      return parsed as DirectSignalData
    }
  } catch {
    // ignore parse error
  }
  return null
}

function DirectSharePage() {
  const [step, setStep] = useState<ShareStep>('idle')
  const [offerCode, setOfferCode] = useState('')
  const [answerCode, setAnswerCode] = useState('')
  const [isSharing, setIsSharing] = useState(false)
  const [peerConnection, setPeerConnection] =
    useState<RTCPeerConnection | null>(null)
  const localStreamRef = useRef<MediaStream | null>(null)
  const localVideoRef = useRef<HTMLVideoElement | null>(null)
  // LiveArtPlayer 通过 onVideoReady 暴露 video 元素
  const [localVideoEl, setLocalVideoEl] = useState<HTMLVideoElement | null>(
    null
  )
  const handleLocalVideoReady = useCallback((node: HTMLVideoElement | null) => {
    localVideoRef.current = node
    setLocalVideoEl(node)
  }, [])
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const candidateQueueRef = useRef<RTCIceCandidateInit[]>([])

  const cleanup = useCallback(() => {
    const pc = pcRef.current
    if (pc) {
      pc.onicecandidate = null
      pc.ontrack = null
      pc.onconnectionstatechange = null
      pc.close()
      pcRef.current = null
    }
    localStreamRef.current?.getTracks().forEach((track) => track.stop())
    localStreamRef.current = null
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null
    }
    candidateQueueRef.current = []
    setIsSharing(false)
    setPeerConnection(null)
  }, [])

  useEffect(() => {
    return () => {
      cleanup()
    }
  }, [cleanup])

  // LiveArtPlayer 挂载完成后绑定本地预览流（修复旧实现中
  // setIsSharing 后同步读取 ref 为 null 导致预览不显示的问题）
  // React Compiler 误报：localVideoEl 为 video 元素实例，设置 srcObject 是必要 DOM 操作。
  /* eslint-disable react-hooks/immutability */
  useEffect(() => {
    if (localVideoEl && localStreamRef.current) {
      if (localVideoEl.srcObject !== localStreamRef.current) {
        localVideoEl.srcObject = localStreamRef.current
      }
    }
  }, [localVideoEl])
  /* eslint-enable react-hooks/immutability */

  const handleStartDirectShare = async () => {
    if (pcRef.current) {
      message.warning(t('已经开始共享'))
      return
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      })
      localStreamRef.current = stream
      setIsSharing(true)

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream
      }

      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS })
      pcRef.current = pc
      setPeerConnection(pc)
      candidateQueueRef.current = []

      stream.getTracks().forEach((track) => {
        pc.addTrack(track, stream)
      })

      // 编码端参数：与 WebrtcSharePage 保持一致，防止 Firefox 在带宽/编码
      // 压力下按 libwebrtc 1.5× 步进降分辨率（1080p 一步降到 720p 并长期
      // 保持）。屏幕共享以清晰度优先，受限时降帧率而非降分辨率。
      const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video')
      if (videoSender) {
        try {
          const params = videoSender.getParameters()
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}]
          }
          params.encodings[0].scaleResolutionDownBy = 1
          params.degradationPreference = 'maintain-resolution'
          await videoSender.setParameters(params)
        } catch (err) {
          console.warn('[DirectSharePage] set sender parameters error:', err)
        }
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          candidateQueueRef.current.push(event.candidate.toJSON())
        }
      }

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          setStep('connected')
          message.success(t('直连已建立'))
        } else if (
          pc.connectionState === 'failed' ||
          pc.connectionState === 'closed' ||
          pc.connectionState === 'disconnected'
        ) {
          console.log('[DirectSharePage] connection state:', pc.connectionState)
        }
      }

      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        cleanup()
        setStep('idle')
        setOfferCode('')
        setAnswerCode('')
      })

      setStep('gathering')
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await waitForIceGatheringComplete(pc)

      const signal: DirectSignalData = {
        sdp: pc.localDescription?.toJSON() ?? offer,
        candidates: candidateQueueRef.current,
      }

      setOfferCode(serializeSignal(signal))
      setStep('offer-ready')
    } catch (err) {
      console.error('[DirectSharePage] start error:', err)
      message.error(t('启动直连共享失败'))
      cleanup()
      setStep('idle')
    }
  }

  const handleConnectAnswer = async () => {
    const pc = pcRef.current
    if (!pc) {
      message.warning(t('请先启动直连共享'))
      return
    }

    const signal = parseSignal(answerCode.trim())
    if (!signal) {
      message.error(t('无效的应答码'))
      return
    }

    try {
      setStep('connecting')
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp))
      for (const candidate of signal.candidates) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate))
      }
      message.success(t('已应用观看端应答，等待连接建立'))
    } catch (err) {
      console.error('[DirectSharePage] apply answer error:', err)
      message.error(t('应用应答失败'))
      setStep('offer-ready')
    }
  }

  const handleStopSharing = () => {
    cleanup()
    setStep('idle')
    setOfferCode('')
    setAnswerCode('')
    message.info(t('已结束直连共享'))
  }

  return (
    <div className="flex-1 flex items-center justify-center p-6">
      <Card className="relative w-full max-w-2xl text-center">
        <PageBackButton to="/" />

        <Title level={3} className="pt-8">
          {t('直连共享')}
        </Title>
        <Paragraph type="secondary">
          {t('无需服务器，通过手动交换 SDP/ICE 实现一对一 P2P 共享。')}
        </Paragraph>

        <Space direction="vertical" className="mt-4 w-full">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Tag color="success">{t('直连模式')}</Tag>
            {step !== 'idle' && (
              <Tag color={isSharing ? 'cyan' : 'default'}>
                {isSharing ? t('共享中') : t('未共享')}
              </Tag>
            )}
            {step === 'connected' && (
              <Tag color="success">
                <CheckCircle2 className="h-3 w-3 inline mr-1" />
                {t('已连接')}
              </Tag>
            )}
          </div>

          {!isSharing ? (
            <Button
              variant="primary"
              icon={<Monitor className="h-5 w-5" />}
              block
              onClick={handleStartDirectShare}
            >
              {t('启动直连共享')}
            </Button>
          ) : (
            <>
              {/* 不加 rounded：圆角裁剪会让 <video> 离开独立视频层，
                  NVIDIA RTX VSR / HDR 会直接跳过这块画面。 */}
              <div
                className="w-full overflow-hidden bg-black"
                style={{ maxHeight: 320 }}
              >
                <LiveArtPlayer
                  muted
                  showControls={false}
                  onVideoReady={handleLocalVideoReady}
                  className="max-h-[320px]"
                />
              </div>
              <Button
                variant="danger"
                icon={<Power className="h-5 w-5" />}
                block
                onClick={handleStopSharing}
              >
                {t('结束共享')}
              </Button>
            </>
          )}

          {step === 'gathering' && (
            <Paragraph type="secondary">{t('正在收集网络候选地址…')}</Paragraph>
          )}

          {offerCode && (
            <div className="text-left">
              <Paragraph className="m-0 mb-1 text-sm font-medium">
                <Link2 className="h-4 w-4 inline mr-1" />
                {t('直连码（发送给观看端）')}
              </Paragraph>
              <textarea
                readOnly
                value={offerCode}
                rows={6}
                className="w-full rounded-lg border border-slate-300 bg-slate-50 p-3 font-mono text-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <CopyButton
                value={offerCode}
                label={t('复制直连码')}
                successMessage={t('直连码已复制')}
                variant="primary"
                block
                className="mt-2"
              />
            </div>
          )}

          {offerCode && (
            <div className="text-left">
              <Paragraph className="m-0 mb-1 text-sm font-medium">
                {t('观看端应答码（粘贴回传）')}
              </Paragraph>
              <textarea
                value={answerCode}
                onChange={(e) => setAnswerCode(e.target.value)}
                rows={6}
                placeholder={t('请将观看端返回的应答码粘贴到此处')}
                className="w-full rounded-lg border border-slate-300 bg-white p-3 font-mono text-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <Button
                variant="primary"
                icon={<Link2 className="h-4 w-4" />}
                block
                className="mt-2"
                loading={step === 'connecting'}
                disabled={!answerCode.trim() || step === 'connecting'}
                onClick={handleConnectAnswer}
              >
                {t('完成连接')}
              </Button>
            </div>
          )}

          <Paragraph type="secondary" className="text-xs">
            {t(
              '提示：将直连码通过即时通讯工具发送给对方，对方生成应答码后粘贴回此处即可建立连接。'
            )}
          </Paragraph>
        </Space>

        {isSharing && (
          <ConnectionStatsPanel pc={peerConnection} mode="direct" />
        )}
      </Card>
    </div>
  )
}

export default DirectSharePage
