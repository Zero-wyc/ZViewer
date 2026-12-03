/* eslint-disable react-refresh/only-export-components -- dev 专用对照页：模块直接挂载根节点，不参与 HMR 组件边界 */
/**
 * UI 设计语言对照页（dev server 手动打开 /ui-gallery.html）
 *
 * 用途：把 components/ui/tokens.ts 里的刻度、外观、色调一次铺开，
 * 改控件样式后先在这里看各档位是否还成立，再进真实页面复核。
 */
import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Check,
  ChevronDown,
  Globe2,
  LayoutDashboard,
  LayoutGrid,
  List,
  Maximize2,
  MessageCircle,
  MonitorPlay,
  Play,
  Settings,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { ThemeProvider } from '@/components/ThemeProvider'
import { Button } from '@/components/ui/Button'
import { Chip } from '@/components/ui/Chip'
import { IconButton } from '@/components/ui/IconButton'
import { Switch } from '@/components/ui/Switch'
import { Tabs } from '@/components/ui/Tabs'
import { PlayerCardFace } from '@/modules/music/components/PlayerCardFace'
import { CARD_TONE_VARS } from '@/modules/music/utils/playerTone'
import '@/index.css'

const SIZES = [
  'xs',
  'sm',
  'md',
  'lg',
  'xl',
  '2xl',
  'fluid-sm',
  'fluid',
  'fluid-lg',
] as const

function Section({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <section className="mb-8">
      <h2 className="mb-1 text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
        {title}
      </h2>
      {hint && (
        <p className="mb-3 text-xs text-[var(--md-sys-color-on-surface-variant)]">
          {hint}
        </p>
      )}
      <div className="rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container)] p-4">
        {children}
      </div>
    </section>
  )
}

function Row({
  caption,
  children,
}: {
  caption?: string
  children: React.ReactNode
}) {
  return (
    <div className="mb-4 last:mb-0">
      {caption && (
        <div className="mb-1.5 text-[10px] uppercase tracking-wide text-[var(--md-sys-color-on-surface-variant)]">
          {caption}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </div>
  )
}

function Gallery() {
  const [tab, setTab] = useState('users')
  const [view, setView] = useState('list')
  const [on, setOn] = useState(true)
  const [on2, setOn2] = useState(false)
  const [chip, setChip] = useState('all')
  const volumeRef = useRef<HTMLDivElement>(null)

  return (
    <div className="min-h-screen bg-[var(--md-sys-color-surface)] p-6 pb-16 text-[var(--md-sys-color-on-surface)] sm:p-8">
      <header className="mb-8">
        <h1 className="text-lg font-semibold">ZViewer UI 设计语言</h1>
        <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          每个档位都以 tokens.ts 为准；改刻度后在这里逐档复核，再进播放页 /
          管理页看真实拼装。
        </p>
      </header>

      <Section
        title="图标按钮 · 尺寸刻度"
        hint="盒 = 点击区，字形由 size 决定（.zen-icon-btn 注入），调用方不再写 h-4 w-4。fluid* 只用于播放页随视口缩放。"
      >
        <Row>
          {SIZES.map((size) => (
            <div key={size} className="flex flex-col items-center gap-1">
              <IconButton
                size={size}
                variant="ghost"
                icon={<Star />}
                label={`尺寸 ${size}`}
              />
              <span className="text-[10px] text-[var(--md-sys-color-on-surface-variant)]">
                {size}
              </span>
            </div>
          ))}
        </Row>
      </Section>

      <Section
        title="图标按钮 · 外观"
        hint="plain 无底色只做透明度；ghost 悬停显浅底；tonal 常驻浅底；outline 描边玻璃；glass 独立浮在画面上。"
      >
        <Row caption="浅色容器">
          <IconButton variant="plain" icon={<Play />} label="plain" />
          <IconButton variant="ghost" icon={<Play />} label="ghost" />
          <IconButton variant="tonal" icon={<Play />} label="tonal" />
          <IconButton variant="outline" icon={<Play />} label="outline" />
          <IconButton variant="danger" icon={<Trash2 />} label="danger" />
        </Row>
        <div className="-mx-4 -mb-4 mt-1 rounded-b-[var(--md-sys-shape-corner)] bg-[#14161b] p-4">
          <Row caption="深色媒体浮层">
            <IconButton variant="plain" icon={<Play />} label="plain 深底" />
            <IconButton variant="ghost" icon={<Play />} label="ghost 深底" />
            <IconButton variant="tonal" icon={<Play />} label="tonal 深底" />
            <IconButton variant="glass" icon={<Settings />} label="glass" />
            <IconButton
              variant="danger"
              tone="danger"
              icon={<Trash2 />}
              label="danger 深底"
            />
          </Row>
        </div>
      </Section>

      <Section
        title="图标按钮 · 色调与状态"
        hint="default 继承父级颜色；muted 次要；strong 压住容器主色；primary 已选中；danger 危险操作。"
      >
        <Row caption="tone">
          <IconButton tone="default" icon={<Settings />} label="default" />
          <IconButton tone="muted" icon={<Settings />} label="muted" />
          <IconButton tone="strong" icon={<Settings />} label="strong" />
          <IconButton tone="primary" icon={<Star />} label="primary" />
          <IconButton tone="danger" icon={<Trash2 />} label="danger" />
        </Row>
        <Row caption="选中 / 关闭 / 禁用 / 角标 / 字形覆盖">
          <IconButton active icon={<Star />} label="已选中" />
          <IconButton tone="muted" icon={<Star />} label="未选中" />
          <IconButton disabled icon={<Star />} label="禁用" />
          <IconButton
            badge="12"
            icon={<MessageCircle />}
            label="带角标"
            variant="ghost"
          />
          <IconButton
            glyph="16px"
            size="lg"
            icon={<Star />}
            label="32 盒 16 字形"
          />
          <IconButton
            shape="circle"
            size="2xl"
            variant="glass"
            icon={<Settings />}
            label="圆形悬浮入口"
          />
        </Row>
      </Section>

      <Section
        title="标签页 · pill / segmented"
        hint="pill 切内容（页面级），segmented 切视图（工具条内）；两者都是 role=tablist，支持方向键。"
      >
        <Row caption="pill">
          <Tabs
            ariaLabel="页面标签"
            value={tab}
            onChange={setTab}
            items={[
              {
                value: 'users',
                label: '用户管理',
                icon: <Users className="h-4 w-4" />,
              },
              {
                value: 'rooms',
                label: '房间管理',
                icon: <LayoutDashboard className="h-4 w-4" />,
              },
              {
                value: 'crawler',
                label: '全网搜片',
                icon: <Globe2 className="h-4 w-4" />,
              },
              {
                value: 'settings',
                label: '基础设置',
                icon: <Settings className="h-4 w-4" />,
              },
            ]}
          />
        </Row>
        <Row caption="segmented">
          <Tabs
            variant="segmented"
            ariaLabel="房间视图"
            value={view}
            onChange={setView}
            items={[
              {
                value: 'list',
                label: '列表',
                ariaLabel: '列表视图',
                icon: <List className="h-4 w-4" />,
              },
              {
                value: 'tile',
                label: '平铺',
                ariaLabel: '平铺视图',
                icon: <LayoutGrid className="h-4 w-4" />,
              },
            ]}
          />
        </Row>
      </Section>

      <Section
        title="胶囊 Chip"
        hint="可点短文案用 Chip，只读徽章用 Tag。media 两档只出现在封面/视频这类深色浮层。"
      >
        <Row caption="浅色容器">
          <Chip selected={chip === 'all'} onClick={() => setChip('all')}>
            全部
          </Chip>
          <Chip selected={chip === 'vip'} onClick={() => setChip('vip')}>
            会员
          </Chip>
          <Chip tone="primary" onClick={() => {}}>
            已启用
          </Chip>
          <Chip tone="danger" onClick={() => {}}>
            移除
          </Chip>
          <Chip
            size="sm"
            icon={<Check className="h-3 w-3" />}
            onClick={() => {}}
          >
            小号
          </Chip>
          <Chip disabled onClick={() => {}}>
            禁用
          </Chip>
        </Row>
        <div className="-mx-4 -mb-4 mt-1 rounded-b-[var(--md-sys-shape-corner)] bg-[#14161b] p-4">
          <Row caption="深色媒体浮层">
            <Chip
              size="sm"
              tone="media"
              icon={<Check className="h-3 w-3" />}
              onClick={() => {}}
            >
              通过
            </Chip>
            <Chip
              size="sm"
              tone="mediaOutline"
              icon={<X className="h-3 w-3" />}
              onClick={() => {}}
            >
              拒绝
            </Chip>
          </Row>
        </div>
      </Section>

      <Section
        title="开关 Switch"
        hint="全站唯一实现。inverse 只给深色媒体面板用，不在外层覆盖颜色。"
      >
        <Row caption="default">
          <Switch
            checked={on}
            onChange={(e) => setOn(e.target.checked)}
            label="开启"
          />
          <Switch
            checked={on2}
            onChange={(e) => setOn2(e.target.checked)}
            label="关闭"
          />
          <Switch checked disabled label="禁用" />
        </Row>
        <div className="-mx-4 -mb-4 mt-1 rounded-b-[var(--md-sys-shape-corner)] bg-[#14161b] p-4">
          <Row caption="inverse（深色面板）">
            <Switch
              tone="inverse"
              checked={on}
              onChange={(e) => setOn(e.target.checked)}
              label="服务器中转"
            />
            <Switch
              tone="inverse"
              checked={on2}
              onChange={(e) => setOn2(e.target.checked)}
              label="浏览器转码"
            />
          </Row>
        </div>
      </Section>

      <Section
        title="播放卡 · 真实组件"
        hint="直接挂 PlayerCardFace（固定 1:1.75 竖卡），检查卡内控件密度与深浅两档文字对比。"
      >
        <div className="flex flex-wrap gap-6">
          {(['dark', 'light'] as const).map((tone) => (
            <div
              key={tone}
              className="h-[520px] w-[300px] overflow-hidden rounded-[var(--md-sys-shape-corner)]"
              style={{
                ...CARD_TONE_VARS[tone],
                backgroundImage:
                  'url(/Nacho3.jpg), linear-gradient(160deg, #6a7fa8, #2b3244)',
                backgroundSize: 'cover',
                backgroundPosition: 'center',
              }}
            >
              <PlayerCardFace
                uiTone={tone}
                uiFade={1}
                isPortraitMobile
                isLandscapeShort={false}
                cover="/Nacho3.jpg"
                coverAlt="晴天"
                isBiliSong={false}
                biliCoverShape="original"
                songName="晴天"
                artist="周杰伦"
                songSwitching={false}
                onSongNameDoubleClick={() => {}}
                onPrev={() => {}}
                onPlayPause={() => {}}
                onNext={() => {}}
                canControl
                isPlaying
                durationSec={269}
                currentKey="ncm:186016"
                seekLock={null}
                onSeek={() => {}}
                onRequestSeek={() => {}}
                audioVisualizer={false}
                getAudio={() => null}
                volume={0.7}
                volumeDragging={false}
                volumeTrackRef={volumeRef}
                onVolumePointerDown={() => {}}
              />
            </div>
          ))}
        </div>
      </Section>

      <Section
        title="文字按钮 Button"
        hint="带文字的操作用 Button；一屏最多一个 primary。"
      >
        <Row caption="variant">
          <Button variant="primary">主要操作</Button>
          <Button variant="secondary">次要操作</Button>
          <Button variant="ghost">轻量操作</Button>
          <Button variant="danger">危险操作</Button>
        </Row>
        <Row caption="size">
          <Button size="sm">小号</Button>
          <Button size="md">中号</Button>
          <Button size="lg">大号</Button>
          <Button loading>处理中</Button>
        </Row>
      </Section>

      <Section
        title="真实拼装"
        hint="同一套刻度放进实际容器：播放页侧边工具条、弹窗标题栏、管理页工具条。"
      >
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-[var(--md-sys-shape-corner)] bg-gradient-to-br from-[#2a2f3a] to-[#14161b] p-3">
            <div className="mb-2 text-[10px] uppercase tracking-wide text-white/45">
              播放器侧边工具条（fluid）
            </div>
            <div className="flex w-fit flex-col gap-1 rounded-full border border-white/10 bg-black/35 p-1.5 backdrop-blur">
              {[Star, MessageCircle, MonitorPlay, Maximize2, ChevronDown].map(
                (Icon, i) => (
                  <IconButton
                    key={i}
                    size="fluid"
                    shape="circle"
                    icon={<Icon />}
                    label={`工具 ${i + 1}`}
                    className="text-white/80"
                    badge={i === 1 ? '3' : undefined}
                  />
                )
              )}
            </div>
          </div>
          <div className="rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-high)] p-3">
            <div className="mb-2 text-[10px] uppercase tracking-wide text-[var(--md-sys-color-on-surface-variant)]">
              弹窗标题栏（md ghost）
            </div>
            <div className="flex items-center gap-1 rounded-[var(--md-sys-shape-corner)] bg-[var(--md-sys-color-surface)] px-3 py-2">
              <span className="mr-auto text-sm font-medium">播放设置</span>
              <IconButton
                size="md"
                variant="ghost"
                tone="muted"
                icon={<Maximize2 />}
                label="网页全屏"
              />
              <IconButton
                size="md"
                variant="ghost"
                tone="muted"
                icon={<X />}
                label="关闭"
              />
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-[var(--md-sys-shape-corner)] bg-[var(--md-sys-color-surface)] px-3 py-2">
              <span className="mr-auto text-sm">服务器中转</span>
              <Switch checked={on} onChange={(e) => setOn(e.target.checked)} />
            </div>
          </div>
        </div>
      </Section>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <Gallery />
  </ThemeProvider>
)
