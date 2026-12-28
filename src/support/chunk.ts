export type Chunk = { id: number; source: string; heading: string; text: string }

const MAX_CHARS = 1200

function frontmatterTitle(text: string) {
  const block = /^---\n([\s\S]*?)\n---/.exec(text)?.[1]
  return block === undefined ? undefined : /^title:\s*(.+?)\s*$/m.exec(block)?.[1]
}

function stripFrontmatter(text: string) {
  return text.startsWith('---') ? text.replace(/^---[\s\S]*?\n---\s*\n/, '') : text
}

function splitLong(text: string) {
  if (text.length <= MAX_CHARS) return [text]
  const parts: string[] = []
  let current = ''
  for (const paragraph of text.split(/\n{2,}/)) {
    if (current && current.length + paragraph.length > MAX_CHARS) {
      parts.push(current)
      current = ''
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph
  }
  if (current) parts.push(current)
  return parts.flatMap((part) => (part.length > MAX_CHARS * 2 ? part.match(new RegExp(`[\\s\\S]{1,${MAX_CHARS}}`, 'g')) ?? [] : [part]))
}

export function chunkMarkdown(source: string, markdown: string, firstId = 0): Chunk[] {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const title = frontmatterTitle(normalized)
  const body = stripFrontmatter(normalized)
  const sections: { heading: string; lines: string[] }[] = [{ heading: '', lines: [] }]
  for (const line of body.split('\n')) {
    const match = /^#{1,3}\s+(.+)$/.exec(line)
    if (match) sections.push({ heading: match[1].trim(), lines: [] })
    else sections[sections.length - 1].lines.push(line)
  }
  const chunks: Chunk[] = []
  for (const section of sections) {
    const text = section.lines.join('\n').trim()
    if (!text) continue
    for (const part of splitLong(text)) {
      const heading = [title, section.heading].filter(Boolean).join(' / ')
      chunks.push({ id: firstId + chunks.length, source, heading, text: part })
    }
  }
  return chunks
}
