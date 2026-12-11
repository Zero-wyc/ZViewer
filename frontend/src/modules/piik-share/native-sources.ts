/**
 * 壳侧「可用来源」列表：显示器与窗口。
 *
 * 协议（见 源码/desktop/ui/screen-share.js 的 requestSources）：
 *   申请：parent.postMessage({type:'zv-capture-sources',action:'list'}, origin, [port])
 *   回：  {type:'sources', screens, windows, error?}，壳随后关掉这个端口。
 * 拿不到列表时对话框要显示错误，而不是给一排空下拉，所以失败也当结果返回。
 */
import { desktopShellOrigin } from './desktop-video'
import { appDisplayName, exeBaseName } from './app-names'

/** 壳只在这段时间内回列表；超时按失败处理。 */
export const NATIVE_SOURCES_TIMEOUT_MS = 5_000

export interface CaptureScreenSource {
  index: number
  name: string
  width: number
  height: number
  primary: boolean
}

export interface CaptureWindowSource {
  /** 壳给的窗口 id（hwnd 十六进制字符串），原样当 capture target。 */
  id: string
  title: string
  pid: number
  process: string
  /** 所属进程的 exe 全路径；老壳没有这一项时为空。 */
  path: string
}

export type NativeSourcesErrorKind = 'unsupported' | 'timeout' | 'failed' | 'shell'

/**
 * 用字符串判据而不是布尔 ok：仓库的 tsconfig 没开 strictNullChecks，
 * 布尔字面量判别式在这种配置下不参与窄化（TS 会报 “kind 不存在”）。
 */
export type NativeSourcesResult =
  | {
      status: 'ok'
      screens: CaptureScreenSource[]
      windows: CaptureWindowSource[]
      /** 壳给的进程列表（含没有窗口的进程与壳自己）；老壳没有这一项时为空。 */
      processes: CaptureProcessSource[]
    }
  | { status: 'error'; kind: NativeSourcesErrorKind; message: string }

/** 进程列表的一行：一个 pid。 */
export interface CaptureProcessSource {
  pid: number
  /** 进程名（壳没给就退回窗口标题）。 */
  name: string
  /**
   * exe 全路径。壳给的才是真值；老壳没有这一项时为空，
   * 程序分组就会退回按文件名（同名程序会被合成一个选项）。
   */
  path: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function toScreen(value: unknown): CaptureScreenSource | null {
  if (!isRecord(value)) return null
  const { index, name, width, height, primary } = value
  // 壳的显示器序号与 Windows 的 \\.\DISPLAY1 一致，从 1 开始（screencap 里是 i+1）。
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 1) {
    return null
  }
  return {
    index,
    name: typeof name === 'string' ? name : '',
    width: typeof width === 'number' ? width : 0,
    height: typeof height === 'number' ? height : 0,
    primary: primary === true,
  }
}

function toWindow(value: unknown): CaptureWindowSource | null {
  if (!isRecord(value)) return null
  const { id, title, pid, process, path } = value
  if (typeof id !== 'string' || !id) return null
  return {
    id,
    title: typeof title === 'string' ? title : '',
    pid: typeof pid === 'number' && Number.isInteger(pid) ? pid : 0,
    process: typeof process === 'string' ? process : '',
    path: typeof path === 'string' ? path : '',
  }
}

function toProcess(value: unknown): CaptureProcessSource | null {
  if (!isRecord(value)) return null
  const { pid, name, path } = value
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
  return {
    pid,
    name: typeof name === 'string' ? name : '',
    path: typeof path === 'string' ? path : '',
  }
}

function toList<T>(value: unknown, convert: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return []
  const list: T[] = []
  for (const item of value) {
    const converted = convert(item)
    if (converted) list.push(converted)
  }
  return list
}

/**
 * 向壳要一次来源列表。不在壳里、超时、端口没回信都算失败，
 * 调用方拿 kind 决定提示文案（message 是壳自己给的原文，可能为空）。
 */
export function requestNativeSources(
  timeoutMs = NATIVE_SOURCES_TIMEOUT_MS
): Promise<NativeSourcesResult> {
  const origin = desktopShellOrigin()
  if (!origin) {
    return Promise.resolve({
      status: 'error',
      kind: 'unsupported',
      message: '',
    })
  }
  const { port1, port2 } = new MessageChannel()
  return new Promise<NativeSourcesResult>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: NativeSourcesResult) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      port1.onmessage = null
      port1.close()
      resolve(result)
    }

    port1.onmessage = ({ data }: MessageEvent) => {
      if (!isRecord(data) || data.type !== 'sources') return
      const shellError =
        typeof data.error === 'string' ? data.error.trim() : ''
      if (shellError) {
        finish({ status: 'error', kind: 'shell', message: shellError })
        return
      }
      finish({
        status: 'ok',
        screens: toList(data.screens, toScreen),
        windows: toList(data.windows, toWindow),
        processes: toList(data.processes, toProcess),
      })
    }

    timer = setTimeout(() => {
      finish({
        status: 'error',
        kind: 'timeout',
        message: '',
      })
    }, timeoutMs)

    try {
      window.parent.postMessage(
        { type: 'zv-capture-sources', action: 'list' },
        origin,
        [port2]
      )
    } catch {
      finish({ status: 'error', kind: 'failed', message: '' })
    }
  })
}

/**
 * 一个「程序」：一个 exe 文件一行，勾一次就是整组进程。
 *
 * 分组键是 exe 全路径而不是文件名：同一个 exe 可能装在两处
 * （多版本 Chrome、便携版工具），按名字合并会让用户「只排除一个」时
 * 把另一份也静音掉。
 */
export interface CaptureProgramSource {
  /** 去重键：exe 全路径小写；壳没给路径时退回 exe 文件名。 */
  key: string
  /** exe 文件名，保留磁盘上的原始大小写，如 DSH NEXT.exe；比较时统一转小写。 */
  exe: string
  /** 展示名：内置清单里的中文名，没收录时就是 exe 文件名。 */
  name: string
  /** 这个程序当前的所有 pid。 */
  pids: number[]
}

/**
 * 把进程列表按「exe 文件」合并：浏览器、Electron 应用常常一个程序占七八个
 * 进程，按 pid 平铺会让人勾十几下，还看不出它们其实是同一个程序。
 */
export function programsOf(
  processes: readonly CaptureProcessSource[]
): CaptureProgramSource[] {
  const byKey = new Map<string, CaptureProgramSource>()
  for (const item of processes) {
    if (!Number.isInteger(item.pid) || item.pid <= 0) continue
    const path = item.path.trim()
    // exe 名保留原始大小写给人看（DSH NEXT.exe 不该显示成 dsh next.exe），
    // 分组键一律小写，免得同一份文件因为大小写算成两行。
    const exe = exeBaseName(path || item.name)
    const exeKey = exe.toLowerCase()
    // 拿不到任何名字的进程仍要能单独选：用 pid 兜底，别把它并进别人那一行。
    const key = path.toLowerCase() || exeKey || `pid:${item.pid}`
    const existing = byKey.get(key)
    if (existing) {
      if (!existing.pids.includes(item.pid)) existing.pids.push(item.pid)
      continue
    }
    byKey.set(key, { key, exe: exe || `pid:${item.pid}`, name: appDisplayName(exe), pids: [item.pid] })
  }
  const list = Array.from(byKey.values())
  for (const program of list) program.pids.sort((a, b) => a - b)
  return list.sort(
    (left, right) =>
      left.name.localeCompare(right.name, 'zh-CN') ||
      left.exe.localeCompare(right.exe)
  )
}

/**
 * 把存下来的选择换算成当前进程表里的程序键。
 *
 * 老版本存的是 exe 文件名（chrome.exe），新版本存 exe 全路径：这里把旧值
 * 展开成「所有同名程序」，用户的旧选择不会因为升级而丢；进程表里暂时
 * 不存在的程序原样保留，下次它出现时还能被勾上（原生层也按名字能解析）。
 */
export function programKeysForNames(
  programs: readonly CaptureProgramSource[],
  names: readonly string[]
): string[] {
  const known = new Set(programs.map((program) => program.key))
  const out: string[] = []
  const seen = new Set<string>()
  const push = (key: string) => {
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(key)
  }
  for (const raw of names) {
    const name = String(raw || '').trim()
    if (!name) continue
    const lower = name.toLowerCase()
    if (known.has(lower)) {
      push(lower)
      continue
    }
    const matches = programs.filter((program) => {
      const exe = program.exe.toLowerCase()
      return exe === lower || exe === `${lower}.exe`
    })
    if (matches.length) {
      for (const program of matches) push(program.key)
      continue
    }
    // 老版本的坑：有的存档把「窗口标题」当成程序名存了下来（歌曲名、文件夹名），
    // 留在列表里只会白占 8 个程序的上限——用户会发现勾了两个就勾不动了。
    // 程序键一定以 .exe 结尾（全路径或文件名都是），标题不会；只认这个特征，
    // 别用「含斜杠」判断——歌名里也常有 "/"。
    if (/\.exe$/i.test(name)) push(lower)
  }
  return out
}


/** 把窗口列表按 pid 收成进程列表：同一个进程开多个窗口时只留一行。 */
export function processSourcesOf(
  windows: readonly CaptureWindowSource[]
): CaptureProcessSource[] {
  const byPid = new Map<number, CaptureProcessSource>()
  for (const win of windows) {
    if (!Number.isInteger(win.pid) || win.pid <= 0) continue
    if (byPid.has(win.pid)) continue
    byPid.set(win.pid, {
      pid: win.pid,
      name: win.process.trim() || win.title.trim(),
      path: win.path.trim(),
    })
  }
  return Array.from(byPid.values()).sort(
    (left, right) =>
      left.name.localeCompare(right.name) || left.pid - right.pid
  )
}
