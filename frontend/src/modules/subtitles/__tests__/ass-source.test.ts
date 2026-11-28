import {
  ASS_EVENTS_HEADER,
  assDialogueLine,
  assScriptPrologue,
  msToAssTime,
  normalizeAssHeader,
  stripAssFramePrefix,
} from '../ass-source.ts'
import { parseSubtitle } from '../../../lib/subtitleParser.ts'

const test = (
  globalThis as unknown as {
    process: {
      getBuiltinModule: (name: string) => {
        test: (name: string, fn: () => void) => void
      }
    }
  }
).process.getBuiltinModule('node:test').test

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected)
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`
    )
}

// ── 时间码 ───────────────────────────────────────────────

test('毫秒转 ASS 时间码（H:MM:SS.CS）', () => {
  equal(msToAssTime(0), '0:00:00.00', '0ms')
  equal(msToAssTime(1234), '0:00:01.23', '1.234s')
  equal(msToAssTime(3661234), '1:01:01.23', '1h1m1.234s')
})

// ── 轨道头 ───────────────────────────────────────────────

test('轨道头统一 LF 并去掉尾部空白', () => {
  equal(
    normalizeAssHeader('[Script Info]\r\nPlayResY: 720\r\n\r\n'),
    '[Script Info]\nPlayResY: 720',
    'CRLF 与尾部空行'
  )
})

test('脚本前部 = 轨道头 + 新开的 [Events] 段', () => {
  const prologue = assScriptPrologue('[Script Info]\nPlayResY: 720')
  equal(
    prologue,
    `[Script Info]\nPlayResY: 720${ASS_EVENTS_HEADER}`,
    '拼接结果'
  )
  if (!prologue.endsWith('Effect, Text\n'))
    throw new Error('prologue 必须以 Format 行 + 换行结尾')
  if (!/\[Events\]/.test(prologue)) throw new Error('缺少 [Events] 段头')
})

// ── 帧前缀剥离 ───────────────────────────────────────────

test('剥离 Matroska 帧的 ReadOrder/Layer 两字段', () => {
  equal(
    stripAssFramePrefix('12,0,Default,,0,0,0,,你好，世界'),
    'Default,,0,0,0,,你好，世界',
    '常规帧'
  )
  // Text 里含逗号：只剥前两个字段，后续逗号必须保留
  equal(
    stripAssFramePrefix('7,3,Sign,注,10,10,0,,A,B,C'),
    'Sign,注,10,10,0,,A,B,C',
    '文本含逗号'
  )
  equal(stripAssFramePrefix('12'), '12', '缺字段时原样返回')
})

test('单帧 → Dialogue 行（10 字段）', () => {
  equal(
    assDialogueLine('12,0,Default,,0,0,0,,台词', 1500, 3200),
    'Dialogue: 0,0:00:01.50,0:00:03.20,Default,,0,0,0,,台词',
    '时间码与字段顺序'
  )
})

// ── 端到端：拼出的脚本能被自家解析器读懂 ──────────────────

test('prologue + Dialogue 行 → parseSubtitle 得到正确 cue', () => {
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1280',
    'PlayResY: 720',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,44,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1',
  ].join('\n')

  const script =
    assScriptPrologue(header) +
    assDialogueLine('1,0,Default,,0,0,0,,{\\pos(640,660)}第一句', 200, 2600) +
    '\n' +
    assDialogueLine('2,0,Default,,0,0,0,,第二句\\N换行', 2600, 5000) +
    '\n'

  const cues = parseSubtitle(script, 'ass')
  equal(cues.length, 2, 'cue 数量')
  equal(cues[0]!.start, 0.2, '首句开始')
  equal(cues[0]!.end, 2.6, '首句结束')
  if (!cues[0]!.text.includes('第一句'))
    throw new Error(`首句文本丢失：${cues[0]!.text}`)
  if (!cues[1]!.text.includes('<br>'))
    throw new Error(`\\N 未转成 <br>：${cues[1]!.text}`)
})

test('多段 [Events] 也能被解析（codecPrivate 自带 [Events] 的场景）', () => {
  const header = [
    '[Script Info]',
    'PlayResY: 720',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,44,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.10,0:00:01.00,Default,,0,0,0,,原有事件',
  ].join('\n')

  const script =
    assScriptPrologue(header) +
    assDialogueLine('1,0,Default,,0,0,0,,新增事件', 1000, 2000) +
    '\n'

  const cues = parseSubtitle(script, 'ass')
  equal(cues.length, 2, '原有 + 新增都在')
  equal(cues[0]!.start, 0.1, '原有事件时间')
  equal(cues[1]!.start, 1, '新增事件时间')
})
