/**
 * B站 解析流程：handleResolve 解析 URL（CLI 优先、失败回退服务器）并选清晰度/分P
 * handleQualityChange / handlePageSelect 按档位或分P重新解析
 */
import { useRef, useState } from 'react'
import { message } from '@/components/ui/message'
import {
  extractBvid,
  extractBilibiliPage,
  extractBangumiId,
  resolveBilibiliViaCli,
  resolveBangumiViaCli,
} from '@/modules/bilibili/cliApi'
import { resolveBilibili } from '@/modules/movie-source/resolveSource'
import {
  resolveBilibiliLive,
  resolveBilibiliWithOptions,
} from '@/modules/bilibili/bilibiliApi'
import { extractLiveRoomId, bilibiliLiveRoomUrl } from '@/modules/bilibili/live'
import { getActiveCliProxyUrl } from '@/modules/movie-source/resolver'
import { resolveBilibiliWithCliFallback } from '@/modules/bilibili/resolveWithCliFallback'
import {
  getHdrSupport,
  hdrUnsupportedMessage,
  isHdrQn,
} from '@/modules/player/hdr-capability'
import type { ResolvedSource } from '@/modules/movie-source/resolveSource'
import { t } from '@/i18n'

interface UseBilibiliResolveParams {
  isHost: boolean
  roomId: string
  /** 当前 URL 输入框内容（quality/page 重解析依赖） */
  url: string
  /** 当前来源类型（handleResolve 仅 bilibili 生效） */
  sourceType: string
  setLoading: (loading: boolean) => void
  setResolveProgress: (text: string) => void
}

export function useBilibiliResolve({
  isHost,
  roomId,
  url,
  sourceType,
  setLoading,
  setResolveProgress,
}: UseBilibiliResolveParams) {
  const [resolvedMovie, setResolvedMovie] = useState<ResolvedSource | null>(
    null
  )
  // 记录实际解析路径，添加影片后据此持久化偏好，避免预览与播放引擎翻转
  const resolvedViaCliRef = useRef(false)
  const [qualityLoading, setQualityLoading] = useState(false)
  const [showPageSelector, setShowPageSelector] = useState(false)
  const [pageSelectLoading, setPageSelectLoading] = useState(false)

  // 仅 bilibili 走两步：解析 → 选清晰度 → 添加
  const handleResolve = async (urlOverride?: string) => {
    if (!isHost) {
      message.info(t('只有房主可以添加影片'))
      return
    }
    if (!roomId) {
      message.error(t('未连接房间'))
      return
    }
    if (sourceType !== 'bilibili') return
    // 搜索弹窗选中后直接传入目标链接
    const targetUrl = (urlOverride ?? url).trim()
    if (!targetUrl) {
      message.warning(t('请输入视频地址'))
      return
    }

    setLoading(true)
    setResolveProgress(t('正在初始化解析...'))
    try {
      // 直播间直接取流，无 BV/分P 概念
      const liveRoomId = extractLiveRoomId(targetUrl)
      if (liveRoomId > 0) {
        setResolveProgress(t('正在解析直播间...'))
        const live = await resolveBilibiliLive(targetUrl)
        const resolvedLive: ResolvedSource = {
          title: live.title || t('B站直播 {{roomId}}', { roomId: live.roomId }),
          videoUrl: live.videoUrl,
          format: live.format,
          duration: 0,
          currentQn: live.currentQn,
          acceptQuality: live.qualities,
          resolvedUrl: live.resolvedUrl ?? bilibiliLiveRoomUrl(live.roomId),
          isLive: true,
          roomId: live.roomId,
          uname: live.uname,
          cover: live.cover,
          liveStatus: live.liveStatus,
          expiresAt: live.expiresAt,
        }
        setResolvedMovie(resolvedLive)
        if (live.liveStatus !== 1) {
          message.warning(t('主播当前未开播，仍可添加到影片列表'))
        }
        return
      }

      const bvid = extractBvid(targetUrl)
      // PGC 链接：CLI 分支按 epId 走番剧解析
      const bangumiId = extractBangumiId(targetUrl)
      // 链接带 ?p=N 时直接取该 P，不再二次弹分集选择
      const pinnedPage = extractBilibiliPage(targetUrl)

      // CLI 已连接时优先用本地代理（用户自己的 Cookie，可获取高画质）
      const cliProxyUrl = getActiveCliProxyUrl()
      const epId = bangumiId?.epId
      const { resolved, viaCli } = await resolveBilibiliWithCliFallback({
        viaCli:
          cliProxyUrl && epId
            ? () =>
                resolveBangumiViaCli(
                  cliProxyUrl,
                  epId,
                  undefined,
                  undefined,
                  false,
                  true
                )
            : cliProxyUrl && bvid
              ? () =>
                  resolveBilibiliViaCli(
                    cliProxyUrl,
                    bvid,
                    undefined,
                    undefined,
                    false,
                    true,
                    pinnedPage
                  )
              : undefined,
        viaServer: () =>
          resolveBilibili(
            targetUrl,
            undefined,
            (_step, msg) => setResolveProgress(msg),
            pinnedPage != null ? { page: pinnedPage } : undefined
          ),
        cliProgress: epId
          ? t('正在通过 CLI 代理解析番剧...')
          : t('正在通过 CLI 代理解析...'),
        serverProgress: t('正在通过服务器解析...'),
        setProgress: setResolveProgress,
      })
      resolvedViaCliRef.current = viaCli

      // CLI 按 cid 解析可能不回填 currentPage，这里对齐以免记成第一 P
      const resolvedPinned =
        pinnedPage != null && !epId && resolved.currentPage !== pinnedPage
          ? { ...resolved, currentPage: pinnedPage }
          : resolved

      setResolvedMovie(resolvedPinned)
      // 会员专享集在非大会员账号下只返回试看片段
      if (resolvedPinned.preview) {
        message.info(
          t(
            '该集为会员专享，当前为试看片段（约 {{value}} 分钟），使用大会员账号后可看完整内容',
            { value: Math.round((resolvedPinned.duration || 0) / 60) }
          )
        )
      }
      // 链接未指定分 P 时才弹分集选择
      if (
        pinnedPage == null &&
        resolvedPinned.pages &&
        resolvedPinned.pages.length > 1
      ) {
        setShowPageSelector(true)
      }
    } catch (err) {
      console.error('[MoviePushPanel] resolve error:', err)
      message.error(err instanceof Error ? err.message : t('解析失败'))
    } finally {
      setLoading(false)
      setResolveProgress('')
    }
  }

  const handleQualityChange = async (selectedQn: string) => {
    if (!resolvedMovie || !url.trim()) return
    const qn = Number(selectedQn)
    if (!Number.isFinite(qn)) return

    // 直播间按 qn 重取流；短链解析后才有房间号，以解析结果为准
    const liveTarget =
      extractLiveRoomId(url.trim()) > 0
        ? url.trim()
        : (resolvedMovie.resolvedUrl ?? '')
    if (extractLiveRoomId(liveTarget) > 0) {
      setQualityLoading(true)
      setResolveProgress(t('正在切换清晰度...'))
      try {
        const live = await resolveBilibiliLive(liveTarget, { qn })
        if (live.liveStatus !== 1 || !live.videoUrl) {
          throw new Error(t('主播当前未开播，请开播后再播放'))
        }
        // 上游可能降级档位，以 currentQn 为准
        if (live.currentQn !== qn) {
          const actual = live.qualities.find((q) => q.id === live.currentQn)
          message.info(
            t('B站已将清晰度降级为 {{q}}（该档位需登录或更高权限）', {
              q: actual?.label ?? String(live.currentQn),
            })
          )
        }
        setResolvedMovie({
          ...resolvedMovie,
          videoUrl: live.videoUrl,
          format: live.format,
          currentQn: live.currentQn,
          acceptQuality: live.qualities,
          expiresAt: live.expiresAt,
        })
      } catch (err) {
        console.error('[MoviePushPanel] live quality switch error:', err)
        message.error(err instanceof Error ? err.message : t('切换清晰度失败'))
      } finally {
        setQualityLoading(false)
        setResolveProgress('')
      }
      return
    }

    // HDR 档位需要 HEVC Main10 解码能力，本机不支持时保持原档位并提示
    if (isHdrQn(qn) && getHdrSupport() === 'none') {
      message.warning(hdrUnsupportedMessage())
      return
    }

    setQualityLoading(true)
    setResolveProgress(t('正在切换清晰度...'))
    try {
      const bvid = extractBvid(url.trim())
      const bangumiId = extractBangumiId(url.trim())

      // 通过本地 CLI 代理切换清晰度
      const cliProxyUrl = getActiveCliProxyUrl()
      const epId = bangumiId?.epId
      const { resolved, viaCli } = await resolveBilibiliWithCliFallback({
        viaCli:
          cliProxyUrl && epId
            ? () =>
                resolveBangumiViaCli(
                  cliProxyUrl,
                  epId,
                  resolvedMovie.cid,
                  qn,
                  false,
                  true
                )
            : cliProxyUrl && bvid
              ? () =>
                  resolveBilibiliViaCli(
                    cliProxyUrl,
                    bvid,
                    resolvedMovie.cid,
                    qn,
                    false,
                    true
                  )
              : undefined,
        viaServer: () =>
          resolveBilibiliWithOptions(
            url.trim(),
            qn,
            (_step, msg) => setResolveProgress(msg),
            {
              page: resolvedMovie.currentPage,
              cid: resolvedMovie.cid,
            }
          ),
        cliProgress: t('正在通过 CLI 代理切换清晰度...'),
        serverProgress: t('正在通过服务器切换清晰度...'),
        setProgress: setResolveProgress,
      })
      resolvedViaCliRef.current = viaCli

      setResolvedMovie(resolved)
    } catch (err) {
      console.error('[MoviePushPanel] switch quality error:', err)
      message.error(err instanceof Error ? err.message : t('切换清晰度失败'))
    } finally {
      setQualityLoading(false)
      setResolveProgress('')
    }
  }

  // 用目标分 P 的 cid 重新解析
  const handlePageSelect = async (page: number) => {
    if (!url.trim() || !resolvedMovie) return
    const targetPage = resolvedMovie.pages?.find((p) => p.page === page)
    if (!targetPage) return

    setShowPageSelector(false)
    setPageSelectLoading(true)

    // PGC 分集按 epId 重解析
    if (targetPage.epId) {
      const epUrl = `https://www.bilibili.com/bangumi/play/ep${targetPage.epId}`
      setResolveProgress(
        t('正在解析第 {{page}} 集 {{part}}...', { page, part: targetPage.part })
      )
      try {
        const cliProxyUrl = getActiveCliProxyUrl()
        const { resolved, viaCli } = await resolveBilibiliWithCliFallback({
          viaCli: cliProxyUrl
            ? () =>
                resolveBangumiViaCli(
                  cliProxyUrl,
                  targetPage.epId as number,
                  targetPage.cid,
                  resolvedMovie.currentQn,
                  false,
                  true
                )
            : undefined,
          viaServer: () =>
            resolveBilibiliWithOptions(
              epUrl,
              resolvedMovie.currentQn,
              (_step, msg) => setResolveProgress(msg)
            ),
          cliProgress: t('正在通过 CLI 代理解析第 {{page}} 集...', { page }),
          serverProgress: t('正在通过服务器解析第 {{page}} 集...', { page }),
          setProgress: setResolveProgress,
        })
        resolvedViaCliRef.current = viaCli

        setResolvedMovie(resolved)
        if (resolved.preview) {
          message.info(
            t(
              '该集为会员专享，当前为试看片段（约 {{value}} 分钟），使用大会员账号后可看完整内容',
              { value: Math.round((resolved.duration || 0) / 60) }
            )
          )
        }
      } catch (err) {
        console.error('[MoviePushPanel] page select error:', err)
        message.error(err instanceof Error ? err.message : t('切换分集失败'))
      } finally {
        setPageSelectLoading(false)
        setResolveProgress('')
      }
      return
    }

    setResolveProgress(
      t('正在解析 P{{page}} {{part}}...', { page, part: targetPage.part })
    )
    try {
      const bvid = extractBvid(url.trim())

      // 通过本地 CLI 代理切换分P
      const cliProxyUrl = getActiveCliProxyUrl()
      const { resolved, viaCli } = await resolveBilibiliWithCliFallback({
        viaCli:
          cliProxyUrl && bvid
            ? () =>
                resolveBilibiliViaCli(
                  cliProxyUrl,
                  bvid,
                  targetPage.cid,
                  resolvedMovie.currentQn,
                  false,
                  true
                )
            : undefined,
        viaServer: () =>
          resolveBilibiliWithOptions(
            url.trim(),
            resolvedMovie.currentQn,
            (_step, msg) => setResolveProgress(msg),
            { page, cid: targetPage.cid }
          ),
        cliProgress: t('正在通过 CLI 代理解析 P{{page}}...', { page }),
        serverProgress: t('正在通过服务器解析 P{{page}}...', { page }),
        setProgress: setResolveProgress,
      })
      resolvedViaCliRef.current = viaCli
      setResolvedMovie(resolved)
    } catch (err) {
      console.error('[MoviePushPanel] page select error:', err)
      message.error(err instanceof Error ? err.message : t('切换分P失败'))
    } finally {
      setPageSelectLoading(false)
      setResolveProgress('')
    }
  }

  return {
    resolvedMovie,
    setResolvedMovie,
    resolvedViaCliRef,
    qualityLoading,
    showPageSelector,
    setShowPageSelector,
    pageSelectLoading,
    handleResolve,
    handleQualityChange,
    handlePageSelect,
  }
}
