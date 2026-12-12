/**
 * 桌面壳内的「捕获设置」对话框：只选画面来源与声音来源。
 *
 * 帧率/分辨率这类采集参数不在这里调——它们由房间页的画质档位直接决定
 * （见 capture-prefs.ts 的 captureOptionsForProfile），避免两处设置打架。
 *
 * 壳（Go 侧）自己完成捕获，这里只是把用户的选择攒成请求参数：
 * 保存后由调用方写进 localStorage，并在下一次开始共享时带给壳。
 * 来源列表（显示器/窗口/进程）每次都现向壳要，读不到就在框里报错，
 * 而不是给一排空下拉让用户猜。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Select, type SelectOption } from '@/components/ui/Select'
import { Paragraph, Text } from '@/components/ui/Typography'
import { t } from '@/i18n'
import {
  CAPTURE_AUDIO_MAX_PROGRAMS,
  CAPTURE_AUDIO_MODES,
  CAPTURE_AUDIO_MODE_LABELS,
  CAPTURE_ENCODERS,
  CAPTURE_ENCODER_HINTS,
  CAPTURE_ENCODER_LABELS,
  CAPTURE_METHODS,
  CAPTURE_METHOD_HINTS,
  CAPTURE_METHOD_LABELS,
  CAPTURE_VIDEO_SOURCES,
  CAPTURE_VIDEO_SOURCE_LABELS,
  audioModeNeedsPid,
  normalizeNameList,
  type CaptureEncoder,
  type CaptureMethod,
  type CapturePrefs,
  type CaptureVideoSource,
} from './capture-prefs'
import {
  processSourcesOf,
  programKeysForNames,
  programsOf,
  requestNativeSources,
  type CaptureProgramSource,
  type CaptureScreenSource,
  type CaptureWindowSource,
  type NativeSourcesResult,
} from './native-sources'

export interface CaptureSettingsDialogProps {
  open: boolean
  /** 当前生效的偏好；每次打开都以它为准重置草稿。 */
  prefs: CapturePrefs
  onCancel: () => void
  onSave: (prefs: CapturePrefs) => void
}

/** 壳没回列表时的提示：按失败类型给一句人话。 */
function sourcesErrorText(result: NativeSourcesResult): string {
  if (result.status !== 'error') return ''
  switch (result.kind) {
    case 'unsupported':
      return t('当前环境不在桌面壳内，无法读取画面来源')
    case 'timeout':
      return t('读取捕获来源超时，请点「重新读取」再试')
    case 'failed':
      return t('无法向桌面壳请求捕获来源，请重试')
    case 'shell':
      return result.message || t('桌面壳没有返回可用的捕获来源')
  }
}

/** 当前来源下第一个可用的 target：切来源时顺手把下拉填满。 */
function firstTarget(
  source: CaptureVideoSource,
  screens: readonly CaptureScreenSource[],
  windows: readonly CaptureWindowSource[]
): string {
  if (source === 'monitor') {
    const primary = screens.find((screen) => screen.primary) ?? screens[0]
    return primary ? String(primary.index) : ''
  }
  if (source === 'window') return windows[0]?.id ?? ''
  return ''
}

/**
 * 列表回来后校正 target：上次选的显示器/窗口可能已经关了。
 * 一个都没有时退回「整个屏幕」，保证存下去的永远是壳能接受的参数。
 */
function reconcileVideo(
  prefs: CapturePrefs,
  result: NativeSourcesResult
): CapturePrefs {
  if (result.status !== 'ok') return prefs
  const { source, target } = prefs.video
  if (source === 'screen') return prefs
  const known =
    source === 'monitor'
      ? result.screens.some((screen) => String(screen.index) === target)
      : result.windows.some((win) => win.id === target)
  if (known) return prefs
  const next = firstTarget(source, result.screens, result.windows)
  if (next) return { ...prefs, video: { ...prefs.video, target: next } }
  return { ...prefs, video: { ...prefs.video, source: 'screen', target: '' } }
}

function screenOptionLabel(screen: CaptureScreenSource): string {
  // 序号直接用壳给的值（1 起），乱加 1 会指到别的显示器。
  const name = screen.name.trim() || t('显示器 {{index}}', { index: screen.index })
  const primary = screen.primary ? t('（主屏）') : ''
  const size = screen.width && screen.height ? ` ${screen.width}×${screen.height}` : ''
  return `${name}${primary}${size}`
}

function windowOptionLabel(win: CaptureWindowSource): string {
  const title = win.title.trim() || t('未命名窗口')
  const process = win.process.trim()
  return process ? `${title} · ${process}` : `${title} · PID ${win.pid}`
}

/** 程序名 → 当前 pid：同名程序的全部进程（同一程序的多个进程本来就是一棵树）。 */
function pidsOfPrograms(
  programs: readonly CaptureProgramSource[],
  names: readonly string[]
): number[] {
  const keys = new Set(names.map((name) => name.trim().toLowerCase()))
  const pids = new Set<number>()
  for (const program of programs) {
    if (!keys.has(program.key)) continue
    for (const pid of program.pids) pids.add(pid)
  }
  return [...pids].sort((left, right) => left - right)
}

/** 某一种进程模式当前勾了哪些程序。 */
function namesOfMode(
  audio: CapturePrefs['audio'],
  mode: 'process' | 'exclude-process'
): string[] {
  return mode === 'process' ? audio.processNames : audio.excludeNames
}

/**
 * 用「程序名」改写某一模式的选择，并把 pid 一起刷新。
 *
 * 选择以程序名为真源：pid 只是这里按当前进程表展开出来的缓存，
 * 程序重启后名字还在，下次开始共享时壳会重新解析成新的 pid。
 */
function withSelection(
  audio: CapturePrefs['audio'],
  mode: 'process' | 'exclude-process',
  names: readonly string[],
  programs: readonly CaptureProgramSource[]
): CapturePrefs['audio'] {
  // 只留「算得上程序」的键：当前进程表里的程序，或者以 .exe 结尾的名字
  // （程序暂时没在跑，也要留住用户的选择）。历史存档里混进过窗口标题，
  // 若不在这里清掉，它们会一直白占 8 个程序的名额，界面却只显示 5 个。
  const known = new Set(programs.map((program) => program.key))
  const cleaned = names.filter((name) => {
    const key = name.trim().toLowerCase()
    return known.has(key) || /\.exe$/i.test(key)
  })
  const list = normalizeNameList(cleaned)
  const pids = pidsOfPrograms(programs, list)
  return mode === 'process'
    ? {
        ...audio,
        processNames: list,
        processPids: pids,
        pids,
        pid: pids[0] ?? 0,
      }
    : {
        ...audio,
        excludeNames: list,
        excludePids: pids,
        pids,
        pid: pids[0] ?? 0,
      }
}

/** 老数据只存了 pid：打开对话框时按当前进程表反推成程序键。 */
function namesForPids(
  programs: readonly CaptureProgramSource[],
  pids: readonly number[]
): string[] {
  const set = new Set(pids)
  const names: string[] = []
  for (const program of programs) {
    if (program.pids.some((pid) => set.has(pid))) names.push(program.key)
  }
  return names
}

/**
 * 程序行的文案：一个 exe 文件一行，多进程时标个数。
 * 有中文名时写成「网易云音乐 (cloudmusic.exe)」，没收录的就是 exe 文件名本身，
 * 用户既认得出是哪个应用，也看得出排除的到底是哪个文件。
 */
function programLabel(program: CaptureProgramSource): string {
  const exe = program.exe.trim() || t('未知进程')
  const name = program.name.trim()
  const label =
    name && name.toLowerCase() !== exe.toLowerCase() ? `${name} (${exe})` : exe
  return program.pids.length > 1 ? `${label} · ×${program.pids.length}` : label
}

export function CaptureSettingsDialog({
  open,
  prefs,
  onCancel,
  onSave,
}: CaptureSettingsDialogProps) {
  const [draft, setDraft] = useState<CapturePrefs>(prefs)
  const [sources, setSources] = useState<NativeSourcesResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  // 每次打开都从当前生效的偏好重新起草，取消不会留下半截修改。
  useEffect(() => {
    if (!open) return
    setDraft(prefs)
    setSources(null)
    setLoading(true)
    let cancelled = false
    void requestNativeSources().then((result) => {
      if (cancelled) return
      setSources(result)
      setLoading(false)
      setDraft((current) => {
        const next = reconcileVideo(current, result)
        if (result.status !== 'ok') return next
        const programs = programsOf(result.processes)
        // 老数据只存了 pid 或只存了 exe 文件名：趁现在有进程表，
        // 把两种模式的选择都换算成「exe 全路径」这个程序键。
        const audio = next.audio
        const processNames = programKeysForNames(
          programs,
          audio.processNames.length
            ? audio.processNames
            : namesForPids(programs, audio.processPids)
        )
        const excludeNames = programKeysForNames(
          programs,
          audio.excludeNames.length
            ? audio.excludeNames
            : namesForPids(programs, audio.excludePids)
        )
        const withNames = { ...audio, processNames, excludeNames }
        const mode =
          audio.mode === 'process' || audio.mode === 'exclude-process'
            ? audio.mode
            : null
        if (!mode) return { ...next, audio: withNames }
        return {
          ...next,
          audio: withSelection(
            withNames,
            mode,
            namesOfMode(withNames, mode),
            programs
          ),
        }
      })
    })
    return () => {
      cancelled = true
    }
  }, [open, prefs, reloadToken])

  const screens = sources?.status === 'ok' ? sources.screens : []
  const windows = sources?.status === 'ok' ? sources.windows : []
  // 壳会单独给一份进程列表（含没有窗口的进程和壳自己）；老壳没给时退回按窗口归并。
  const shellProcesses = sources?.status === 'ok' ? sources.processes : []
  const processes = useMemo(
    () => (shellProcesses.length > 0 ? shellProcesses : processSourcesOf(windows)),
    [shellProcesses, windows]
  )

  const videoSourceOptions = useMemo<SelectOption[]>(
    () =>
      CAPTURE_VIDEO_SOURCES.map((source) => ({
        value: source,
        label: CAPTURE_VIDEO_SOURCE_LABELS[source],
      })),
    []
  )
  const methodOptions = useMemo<SelectOption[]>(
    () =>
      CAPTURE_METHODS.map((method) => ({
        value: method,
        label: CAPTURE_METHOD_LABELS[method],
      })),
    []
  )
  const encoderOptions = useMemo<SelectOption[]>(
    () =>
      CAPTURE_ENCODERS.map((encoder) => ({
        value: encoder,
        label: t(CAPTURE_ENCODER_LABELS[encoder]),
      })),
    []
  )
  const screenOptions = useMemo<SelectOption[]>(
    () =>
      screens.map((screen) => ({
        value: String(screen.index),
        label: screenOptionLabel(screen),
      })),
    [screens]
  )
  const windowOptions = useMemo<SelectOption[]>(
    () => windows.map((win) => ({ value: win.id, label: windowOptionLabel(win) })),
    [windows]
  )
  const audioModeOptions = useMemo<SelectOption[]>(
    () =>
      CAPTURE_AUDIO_MODES.map((mode) => ({
        value: mode,
        label: CAPTURE_AUDIO_MODE_LABELS[mode],
      })),
    []
  )
  // 同一程序的多个进程合成一行：勾一次就把它所有的进程都带上。
  const programs = useMemo<CaptureProgramSource[]>(
    () => programsOf(processes),
    [processes]
  )
  // 程序键集合：只用来判断「这条选择还算不算一个程序」。历史存档里混进过
  // 窗口标题，它们谁也匹配不上，不能占那 8 个名额。
  const programKeys = useMemo(
    () => new Set(programs.map((program) => program.key)),
    [programs]
  )
  // 「排除指定程序」默认勾壳：最常见的就是不想让对方听到桌面壳自己放的声音。
  const shellProgramNames = useMemo(() => {
    // 桌面壳自己和它的 WebView2 子进程是两个不同的 exe，两个都要带上，
    // 否则只勾到 msedgewebview2，壳自己的声音还是会漏出去。
    return programs
      .filter((program) => /zviewerdesktop-share|msedgewebview2/i.test(program.exe))
      .map((program) => program.key)
      .slice(0, CAPTURE_AUDIO_MAX_PROGRAMS)
  }, [programs])

  const handleVideoSourceChange = useCallback(
    (value: string) => {
      const source = CAPTURE_VIDEO_SOURCES.find((item) => item === value)
      if (!source) return
      setDraft((current) => {
        if (current.video.source === source) return current
        // 换来源就重选 target：显示器序号和窗口句柄互不通用。
        return {
          ...current,
          video: {
            source,
            target: firstTarget(source, screens, windows),
            method: current.video.method,
            encoder: current.video.encoder,
          },
        }
      })
    },
    [screens, windows]
  )

  const handleAudioModeChange = useCallback(
    (value: string) => {
      const mode = CAPTURE_AUDIO_MODES.find((item) => item === value)
      if (!mode) return
      setDraft((current) => {
        if (mode !== 'process' && mode !== 'exclude-process') {
          return { ...current, audio: { ...current.audio, mode, pid: 0, pids: [] } }
        }
        // 两种进程模式各有一份选择：切过去只还原它自己那一份，
        // 不会把「要排除的程序」当成「要共享的程序」带过去。
        const own = namesOfMode(current.audio, mode)
        if (own.length) {
          return {
            ...current,
            audio: withSelection({ ...current.audio, mode }, mode, own, programs),
          }
        }
        // 排除指定进程：第一次进来默认勾上桌面壳（用户可以取消）
        if (mode === 'exclude-process' && shellProgramNames.length) {
          return {
            ...current,
            audio: withSelection(
              { ...current.audio, mode },
              mode,
              shellProgramNames,
              programs
            ),
          }
        }
        return { ...current, audio: { ...current.audio, mode, pid: 0, pids: [] } }
      })
    },
    [programs, shellProgramNames]
  )

  /**
   * 勾/取消一个程序：只加/减这一个程序名，pid 由当前进程表展开。
   * 勾一次就算一个程序，不再把「程序里有多少进程」当成配额消耗。
   */
  const toggleProgram = useCallback(
    (program: CaptureProgramSource, checked: boolean) => {
      setDraft((current) => {
        const mode = current.audio.mode
        if (mode !== 'process' && mode !== 'exclude-process') return current
        const names = namesOfMode(current.audio, mode)
        const key = program.key
        const picked = names.some((name) => name.trim().toLowerCase() === key)
        // 到上限就停在原地：界面下面会写着「最多 8 个程序」，不做静默丢弃。
        // 名额只算真实存在的程序，脏数据不占位。
        const used = names.filter((name) => {
          const key = name.trim().toLowerCase()
          return programKeys.has(key) || /\.exe$/i.test(key)
        }).length
        if (checked && !picked && used >= CAPTURE_AUDIO_MAX_PROGRAMS) {
          return current
        }
        const next = checked
          ? [...names, program.key]
          : names.filter((name) => name.trim().toLowerCase() !== key)
        return {
          ...current,
          audio: withSelection(current.audio, mode, next, programs),
        }
      })
    },
    [programs, programKeys]
  )

  const needsProcess = audioModeNeedsPid(draft.audio.mode)
  const excluding = draft.audio.mode === 'exclude-process'
  const chosenNames =
    draft.audio.mode === 'process' || draft.audio.mode === 'exclude-process'
      ? namesOfMode(draft.audio, draft.audio.mode)
      : []
  // 计数和上限用同一个口径：进程表里存在的程序，或名字本身是 .exe 的（暂时没运行）。
  const chosenPrograms = chosenNames.filter((name) => {
    const key = name.trim().toLowerCase()
    return programKeys.has(key) || /\.exe$/i.test(key)
  }).length
  const missingProcess = needsProcess && chosenPrograms <= 0
  const missingTarget = draft.video.source !== 'screen' && !draft.video.target
  const canSave = !missingProcess && !missingTarget
  const errorText =
    sources && sources.status === 'error' ? sourcesErrorText(sources) : ''
  const emptyScreens = sources?.status === 'ok' && screens.length === 0
  const emptyWindows = sources?.status === 'ok' && windows.length === 0

  const handleSave = useCallback(() => {
    if (!canSave) return
    onSave(draft)
  }, [canSave, draft, onSave])

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={t('捕获设置')}
      className="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t('取消')}
          </Button>
          <Button variant="primary" onClick={handleSave} disabled={!canSave}>
            {t('保存')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5 text-sm">
        <section className="flex flex-col gap-2">
          <Text className="text-xs font-semibold">{t('画面来源')}</Text>
          <Select
            label={t('来源')}
            value={draft.video.source}
            options={videoSourceOptions}
            onChange={handleVideoSourceChange}
          />
          {draft.video.source === 'monitor' && (
            <Select
              label={t('显示器')}
              value={draft.video.target}
              options={screenOptions}
              placeholder={
                emptyScreens ? t('没有检测到可用显示器') : t('请选择显示器')
              }
              disabled={emptyScreens || loading}
              onChange={(value) =>
                setDraft((current) => ({
                  ...current,
                  video: { ...current.video, source: 'monitor', target: value },
                }))
              }
            />
          )}
          {draft.video.source === 'window' && (
            <Select
              label={t('窗口')}
              value={draft.video.target}
              options={windowOptions}
              placeholder={
                emptyWindows ? t('没有找到可共享的窗口') : t('请选择窗口')
              }
              disabled={windowOptions.length === 0}
              onChange={(value) =>
                setDraft((current) => ({
                  ...current,
                  video: { ...current.video, source: 'window', target: value },
                }))
              }
            />
          )}
          <Select
            label={t('抓取方式')}
            value={draft.video.method}
            options={methodOptions}
            onChange={(value) => {
              const method = CAPTURE_METHODS.find((item) => item === value)
              if (!method) return
              setDraft((current) => ({
                ...current,
                video: { ...current.video, method: method as CaptureMethod },
              }))
            }}
          />
          <Paragraph type="secondary" className="m-0 text-xs">
            {/* 整屏/显示器走系统桌面复制（DXGI），这两档只影响「指定窗口」。 */}
            {draft.video.source === 'window'
              ? t(CAPTURE_METHOD_HINTS[draft.video.method])
              : t('只影响「指定窗口」：整屏与指定显示器走系统桌面复制')}
          </Paragraph>
          <Select
            label={t('编码器')}
            value={draft.video.encoder}
            options={encoderOptions}
            onChange={(value) => {
              const encoder = CAPTURE_ENCODERS.find((item) => item === value)
              if (!encoder) return
              setDraft((current) => ({
                ...current,
                video: {
                  ...current.video,
                  encoder: encoder as CaptureEncoder,
                },
              }))
            }}
          />
          <Paragraph type="secondary" className="m-0 text-xs">
            {t(CAPTURE_ENCODER_HINTS[draft.video.encoder])}
          </Paragraph>
        </section>

        <section className="flex flex-col gap-2">
          <Text className="text-xs font-semibold">{t('声音来源')}</Text>
          <Select
            label={t('来源')}
            value={draft.audio.mode}
            options={audioModeOptions}
            onChange={handleAudioModeChange}
          />
          {needsProcess && (
            <div className="flex flex-col gap-1.5">
              <Text className="text-xs font-medium">
                {excluding ? t('要排除的程序（可多选）') : t('目标程序')}
              </Text>
              {programs.length === 0 ? (
                <Paragraph type="secondary" className="m-0 text-xs">
                  {t('没有可用的程序列表')}
                </Paragraph>
              ) : (
                <div
                  className="flex max-h-44 flex-col overflow-y-auto rounded-lg border p-1"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  }}
                >
                  {programs.map((item) => {
                    // 选中状态只看程序键（exe 文件）：程序重启换了 pid，勾选也不会丢
                    const checked = chosenNames.some(
                      (name) => name.trim().toLowerCase() === item.key
                    )
                    return (
                      <label
                        key={item.key}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-[var(--md-sys-color-surface-container-high)]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) =>
                            toggleProgram(item, event.target.checked)
                          }
                        />
                        <span className="truncate">{programLabel(item)}</span>
                      </label>
                    )
                  })}
                </div>
              )}
              <Paragraph type="secondary" className="m-0 text-xs">
                {chosenPrograms > 0
                  ? t('已选择 {{programs}} 个程序（{{pids}} 个进程），最多 {{max}} 个程序', {
                      programs: chosenPrograms,
                      pids: draft.audio.pids.length,
                      max: CAPTURE_AUDIO_MAX_PROGRAMS,
                    })
                  : excluding
                    ? t('勾选要排除声音的程序，至少一个')
                    : t('请选择程序')}
              </Paragraph>
              {chosenPrograms >= CAPTURE_AUDIO_MAX_PROGRAMS && (
                <Paragraph type="secondary" className="m-0 text-xs">
                  {t('已经选满 {{max}} 个程序：要换一个，先取消一个已选的。', {
                    max: CAPTURE_AUDIO_MAX_PROGRAMS,
                  })}
                </Paragraph>
              )}
            </div>
          )}
        </section>

        {loading && (
          <Paragraph type="secondary" className="m-0 text-xs">
            {t('正在读取可用的画面来源…')}
          </Paragraph>
        )}
        {errorText && (
          <div
            className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2"
            style={{
              borderColor: 'var(--md-sys-color-error-container)',
              backgroundColor: 'var(--md-sys-color-error-container)',
            }}
          >
            <Paragraph type="danger" className="m-0 text-xs">
              {errorText}
            </Paragraph>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              {t('重新读取')}
            </Button>
          </div>
        )}
        {!errorText && missingProcess && (
          <Paragraph type="secondary" className="m-0 text-xs">
            {t('请选择一个目标程序，否则壳无法按进程采集声音')}
          </Paragraph>
        )}
      </div>
    </Modal>
  )
}

export default CaptureSettingsDialog
