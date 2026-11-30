import { getGrantedLocalFonts } from '@/lib/local-fonts'
import { subtitleFontCandidates } from './ass-font-override'

const NOTO = {
  family: 'Noto Sans SC',
  url: '/fonts/NotoSansSC-Regular.subset.woff2',
}
const SOURCE_HAN = {
  family: 'Source Han Sans CN',
  url: '/fonts/SourceHanSansCN-Bold.woff2',
}
const GENERIC_FAMILIES = new Map([
  ['sans-serif', ['Arial', 'Helvetica', 'Roboto', 'DejaVu Sans', NOTO.family]],
  ['serif', ['Times New Roman', 'Times', 'Noto Serif', 'DejaVu Serif']],
  ['monospace', ['Consolas', 'Menlo', 'Courier New', 'DejaVu Sans Mono']],
])

async function fetchFont(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('font')
  return new Uint8Array(await response.arrayBuffer())
}

export async function loadAssRendererFonts(
  fontFamily: string,
  signal: AbortSignal
) {
  const candidates = subtitleFontCandidates(fontFamily).flatMap(
    (family) => GENERIC_FAMILIES.get(family.toLowerCase()) ?? [family]
  )
  const [fallback, localFonts] = await Promise.all([
    fetchFont(NOTO.url, signal)
      .then((bytes) => ({ ...NOTO, bytes }))
      .catch(async () => ({
        ...SOURCE_HAN,
        bytes: await fetchFont(SOURCE_HAN.url, signal),
      })),
    candidates.length ? getGrantedLocalFonts() : [],
  ])

  for (const candidate of candidates) {
    const lower = candidate.toLowerCase()
    if (lower === fallback.family.toLowerCase()) {
      return { fallback, selected: { family: fallback.family, bytes: [] } }
    }
    const faces = localFonts.filter(
      (font) => font.family.toLowerCase() === lower
    )
    if (faces.length) {
      const results = await Promise.allSettled(
        faces.map(
          async (face) =>
            new Uint8Array(await (await face.blob()).arrayBuffer())
        )
      )
      const bytes = results.flatMap((result) =>
        result.status === 'fulfilled' && result.value.length
          ? [result.value]
          : []
      )
      if (bytes.length)
        return { fallback, selected: { family: faces[0].family, bytes } }
    }

    if (
      lower === 'source han sans sc' ||
      lower === SOURCE_HAN.family.toLowerCase()
    ) {
      if (fallback.family === SOURCE_HAN.family) {
        return { fallback, selected: { family: fallback.family, bytes: [] } }
      }
      try {
        const bytes = await fetchFont(SOURCE_HAN.url, signal)
        return { fallback, selected: { ...SOURCE_HAN, bytes: [bytes] } }
      } catch {
        // Continue through the CSS stack if this face is unavailable.
        signal.throwIfAborted()
      }
    }
  }
  return { fallback, selected: null }
}
