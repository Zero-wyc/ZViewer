import assert from 'node:assert/strict'
import test from 'node:test'
import {
  overrideAssFont,
  subtitleFontCandidates,
} from '../ass-font-override.ts'

test('extracts font candidates from saved CSS lists', () => {
  assert.deepEqual(
    subtitleFontCandidates(`'Source Han Sans SC', "Noto Sans SC", sans-serif`),
    ['Source Han Sans SC', 'Noto Sans SC', 'sans-serif']
  )
  assert.deepEqual(subtitleFontCandidates(`"Invalid, family", serif`), [
    'serif',
  ])
  assert.deepEqual(subtitleFontCandidates(''), [])
})

test('only changes style fonts and inline font tags, including transforms', () => {
  const source = String.raw`[V4+ Styles]
Format: Name, Fontsize, Fontname, Bold, Italic, PrimaryColour, Outline, Shadow
Style: Main,42, Author Font ,-1,-1,&H00FFFF00,3,2
Style: Alt,35,Other Family,0,0,&H00FF0000,1,0
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Main,,0,0,0,,{\pos(10,20)\fnInline\i1}Hi, {\rAlt\t(0,800,\fnAnimated\fs48)\fn}literal \fn stays
Comment: 0,0:00:01.00,0:00:03.00,Main,,0,0,0,,{\fnKeep}Comment
[Fonts]
fontname: Author Font.ttf`
  const expected = String.raw`[V4+ Styles]
Format: Name, Fontsize, Fontname, Bold, Italic, PrimaryColour, Outline, Shadow
Style: Main,42, Noto Sans SC ,-1,-1,&H00FFFF00,3,2
Style: Alt,35,Noto Sans SC,0,0,&H00FF0000,1,0
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Main,,0,0,0,,{\pos(10,20)\i1}Hi, {\rAlt\t(0,800,\fs48)}literal \fn stays
Comment: 0,0:00:01.00,0:00:03.00,Main,,0,0,0,,{\fnKeep}Comment
[Fonts]
fontname: Author Font.ttf`
  assert.equal(overrideAssFont(source, 'Noto Sans SC'), expected)
  assert.equal(overrideAssFont(source, ''), source)
  assert.equal(overrideAssFont(source, 'Bad,42'), source)
})

test('handles SSA formats, BOM, and CRLF without changing other fields', () => {
  const source =
    '\uFEFF[V4 Styles]\r\nStyle: Default,@Old,20,1,2,3,4,-1,0\r\n' +
    '[Events]\r\nDialogue: Marked=0,0:00:00.10,0:00:04.20,Default,,0,0,0,,{\\fn(Old)\\fad(100,200)}SSA\r\n'
  assert.equal(
    overrideAssFont(source, 'New'),
    '\uFEFF[V4 Styles]\r\nStyle: Default,@New,20,1,2,3,4,-1,0\r\n' +
      '[Events]\r\nDialogue: Marked=0,0:00:00.10,0:00:04.20,Default,,0,0,0,,{\\fad(100,200)}SSA\r\n'
  )
})
