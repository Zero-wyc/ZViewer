import { useState } from 'react'

/** 缩略图由服务端从贴图缩出，只用于辨色；失败退回首字，保持网格等高 */
export function ModelThumb({
  label,
  src,
  size = 26,
}: {
  label: string
  /** 缩略图地址；没有就画首字 */
  src?: string
  size?: number
}) {
  // 清单可能比磁盘旧（模型刚被删、缩略图生成失败），加载失败就退回首字
  const [broken, setBroken] = useState(false)
  const initial = Array.from(label)[0] ?? '?'
  return (
    <span
      className="flex shrink-0 items-center justify-center overflow-hidden rounded-[6px]"
      style={{
        width: size,
        height: size,
        background: 'var(--md-sys-color-surface-container-high)',
      }}
    >
      {src && !broken ? (
        <img
          src={src}
          alt=""
          draggable={false}
          onError={() => setBroken(true)}
          className="h-full w-full object-contain"
        />
      ) : (
        <span
          className="opacity-55"
          style={{ fontSize: Math.max(9, Math.round(size * 0.4)) }}
        >
          {initial}
        </span>
      )}
    </span>
  )
}
