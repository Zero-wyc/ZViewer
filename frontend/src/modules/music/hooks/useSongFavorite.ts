/**
 * 红心能力：网易云「喜欢」与 B站「收藏」两套独立语义
 * 网易云：已登录 + 有效 songId 时可用，乐观更新失败回滚，切歌重置
 * B站：收藏/取消走官方接口；回显任意收藏夹命中即点亮，取消时带实际命中的夹 id
 */
import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import {
  useMusicSettingsStore,
  normalizeBiliLikeFavTitle,
} from '../store-settings'
import type { NcmAccountResponse, NcmLikelistResponse } from '../types'
import { t } from '@/i18n'

export interface UseSongFavoriteOptions {
  /** 网易云曲目 ID（B站 曲目为 null/undefined） */
  songId: number | undefined
  /** B站 视频 BV 号（无则为 null） */
  biliBvid: string | null
  /** 网易云是否已登录（未登录则整「喜欢」能力不可用） */
  ncmLoggedIn: boolean
}

export function useSongFavorite({
  songId,
  biliBvid,
  ncmLoggedIn,
}: UseSongFavoriteOptions) {
  const canLike = ncmLoggedIn && songId != null && songId > 0
  /** 喜欢（乐观状态） */
  const [liked, setLiked] = useState(false)
  const [likeBusy, setLikeBusy] = useState(false)

  // 切歌重置乐观态
  const [prevSongId, setPrevSongId] = useState<number | null | undefined>(
    songId
  )
  if (prevSongId !== songId) {
    setPrevSongId(songId)
    setLiked(false)
  }

  useEffect(() => {
    if (!canLike || songId == null) return
    let cancelled = false
    const query = async () => {
      try {
        const acc = await apiGet<NcmAccountResponse>(
          `/api/music/ncm/user/account?timestamp=${Date.now()}`
        )
        if (cancelled) return
        const uid = acc?.data?.account?.id ?? acc?.data?.profile?.userId
        if (!uid) return
        const list = await apiGet<NcmLikelistResponse>(
          `/api/music/ncm/likelist?uid=${uid}&timestamp=${Date.now()}`
        )
        if (cancelled) return
        const ids = list?.data?.ids ?? []
        if (Array.isArray(ids)) setLiked(ids.includes(songId))
      } catch {
        // 查询失败仍可乐观更新
      }
    }
    void query()
    return () => {
      cancelled = true
    }
  }, [canLike, songId])

  /** 点击红心，失败回滚 */
  const toggleLike = useCallback(async () => {
    if (!canLike || songId == null || likeBusy) return
    const nextLiked = !liked
    setLiked(nextLiked)
    setLikeBusy(true)
    try {
      await apiGet(
        `/api/music/ncm/like?id=${songId}&like=${nextLiked}&timestamp=${Date.now()}`
      )
    } catch {
      setLiked(!nextLiked)
    } finally {
      setLikeBusy(false)
    }
  }, [canLike, songId, liked, likeBusy])

  const biliLikeFavTitle = normalizeBiliLikeFavTitle(
    useMusicSettingsStore((s) => s.biliLikeFavTitle)
  )
  const [biliFavModalOpen, setBiliFavModalOpen] = useState(false)
  const [biliCollecting, setBiliCollecting] = useState(false)
  /** 收藏标记：folder/folderId 为实际命中的收藏夹，可能不是设置的目标夹 */
  const [biliCollectedMark, setBiliCollectedMark] = useState<{
    bvid: string
    folder: string
    folderId?: number
  } | null>(null)
  const biliCollected = biliBvid != null && biliCollectedMark?.bvid === biliBvid

  /** 已收藏则取消（定向实际命中的夹 id），否则收藏到设置的目标夹 */
  const toggleBiliCollect = useCallback(async () => {
    if (!biliBvid || biliCollecting) return
    const collected = biliCollectedMark?.bvid === biliBvid
    setBiliCollecting(true)
    try {
      const { data, ok } = await apiPost<{
        success?: boolean
        message?: string
        folderTitle?: string
        folderId?: number
      }>('/api/stream/bilibili/fav/collect', {
        bvid: biliBvid,
        folderTitle: biliLikeFavTitle,
        action: collected ? 'remove' : 'add',
        // 取消时带命中夹 id，避免按标题解析错夹
        ...(collected && biliCollectedMark?.folderId
          ? { mediaId: biliCollectedMark.folderId }
          : {}),
      })
      if (!ok || data?.success === false) {
        throw new Error(
          data?.message || (collected ? t('取消收藏失败') : t('收藏失败'))
        )
      }
      if (collected) {
        setBiliCollectedMark(null)
        message.success(
          t('已取消收藏「{{value}}」', {
            value:
              data?.folderTitle ||
              biliCollectedMark?.folder ||
              biliLikeFavTitle,
          })
        )
      } else {
        setBiliCollectedMark({
          bvid: biliBvid,
          folder: data?.folderTitle || biliLikeFavTitle,
          folderId: data?.folderId,
        })
        message.success(
          t('已收藏到「{{value}}」', {
            value: data?.folderTitle || biliLikeFavTitle,
          })
        )
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : t('操作失败'))
    } finally {
      setBiliCollecting(false)
    }
  }, [biliBvid, biliCollecting, biliCollectedMark, biliLikeFavTitle])

  // 官方接口回显：任意收藏夹命中即点亮，失败静默
  useEffect(() => {
    if (!biliBvid) return
    let cancelled = false
    void (async () => {
      try {
        const { data, ok } = await apiGet<{
          success?: boolean
          collected?: boolean
          folderId?: number
          folderTitle?: string
        }>(
          `/api/stream/bilibili/fav/status?bvid=${biliBvid}&timestamp=${Date.now()}`
        )
        if (cancelled || !ok || data?.success === false) return
        setBiliCollectedMark(
          data?.collected
            ? {
                bvid: biliBvid,
                folder: data.folderTitle ?? biliLikeFavTitle,
                folderId: data.folderId,
              }
            : null
        )
      } catch (err) {
        console.error('[useSongFavorite] B站 收藏状态查询失败:', err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [biliBvid, biliLikeFavTitle])

  return {
    /** 网易云喜欢能力是否可用 */
    canLike,
    /** 当前是否已喜欢（乐观状态） */
    liked,
    /** 喜欢请求进行中 */
    likeBusy,
    /** 点击网易云红心 */
    toggleLike,
    /** 设置的 B站 红心收藏夹名 */
    biliLikeFavTitle,
    /** 收藏夹选择弹窗开关 */
    biliFavModalOpen,
    setBiliFavModalOpen,
    /** 当前 B站 视频是否已在收藏夹中 */
    biliCollected,
    /** 本地会话收藏标记（含实际命中的收藏夹名/id；弹窗收藏成功后回写） */
    biliCollectedMark,
    setBiliCollectedMark,
    /** 收藏请求进行中 */
    biliCollecting,
    /** 点击 B站 红心（收藏/取消收藏） */
    toggleBiliCollect,
  }
}
