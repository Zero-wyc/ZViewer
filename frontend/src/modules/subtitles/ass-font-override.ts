/** The picker stores CSS font stacks; libass needs one concrete family. */
export function subtitleFontCandidates(fontFamily: string): string[] {
  return (fontFamily.match(/"[^"]*"|'[^']*'|[^,]+/g) ?? [])
    .map((family) =>
      family
        .trim()
        .replace(/^(["'])(.*)\1$/, '$2')
        .trim()
    )
    .filter(isAssFontFamily)
}

function isAssFontFamily(family: string): boolean {
  return Boolean(family.trim()) && !/[,\\{}\r\n]/.test(family)
}

export function overrideAssFont(source: string, family: string): string {
  if (!isAssFontFamily(family)) return source

  let section = ''
  let fontIndex = 1
  let textIndex = 9
  return source.replace(/[^\r\n]+/g, (line) => {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (header) {
      section = header[1].toLowerCase()
      fontIndex = 1
      textIndex = 9
      return line
    }
    const styles = /^(?:v4(?:\+\+?)? styles)$/.test(section)
    if (!styles && section !== 'events') return line

    const format = /^\s*Format:\s*(.*)$/i.exec(line)
    if (format) {
      const fields = format[1]
        .toLowerCase()
        .split(',')
        .map((field) => field.trim())
      if (styles) fontIndex = fields.indexOf('fontname')
      else textIndex = fields.indexOf('text')
      return line
    }

    const prefix = (styles ? /^\s*Style:\s*/i : /^\s*Dialogue:\s*/i).exec(line)
    const index = styles ? fontIndex : textIndex
    if (!prefix || index < 0) return line

    let start = prefix[0].length
    for (let i = 0; i < index; i++) {
      const comma = line.indexOf(',', start)
      if (comma < 0) return line
      start = comma + 1
    }

    if (styles) {
      const comma = line.indexOf(',', start)
      const end = comma < 0 ? line.length : comma
      const field = line.slice(start, end)
      const replacement = field.replace(
        /^(\s*)(@?).*?(\s*)$/,
        (_, before, vertical, after) => `${before}${vertical}${family}${after}`
      )
      return line.slice(0, start) + replacement + line.slice(end)
    }

    // All styles now use the chosen family, so drop inline font changes only.
    // The closing ')' of a transform must survive, as must literal dialogue.
    return (
      line.slice(0, start) +
      line
        .slice(start)
        .replace(/\{[^{}]*\}/g, (block) =>
          block.replace(/\\[ \t]*fn[^\\(){}]*(?:\([^\\(){}]*\))?/g, '')
        )
    )
  })
}
