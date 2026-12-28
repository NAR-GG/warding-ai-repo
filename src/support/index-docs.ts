import { chunkMarkdown, type Chunk } from './chunk.ts'
import type { DocFile, DocsSource } from './docs-source.ts'
import type { Embedder } from './embed.ts'
import type { VectorStore } from './vectorstore.ts'

export function chunkFiles(files: DocFile[]): Chunk[] {
  const chunks: Chunk[] = []
  for (const file of files) chunks.push(...chunkMarkdown(file.path, file.content, chunks.length))
  return chunks
}

export type RefreshResult = { changed: false } | { changed: true; version: string; chunks: number }

export async function refreshDocs(source: DocsSource, embedder: Embedder, store: VectorStore): Promise<RefreshResult> {
  const snapshot = await source.snapshot((await store.activeVersion()) ?? undefined)
  if (snapshot === null) return { changed: false }
  const chunks = chunkFiles(snapshot.files)
  if (chunks.length === 0) throw new Error(`색인할 문서가 없습니다: ${source.name}`)
  const vectors = await embedder.embed(
    chunks.map((chunk) => `${chunk.heading}\n${chunk.text}`),
    'document',
  )
  await store.replace(
    snapshot.version,
    vectors[0].length,
    chunks.map((chunk, index) => ({
      id: chunk.id,
      vector: vectors[index],
      payload: { source: chunk.source, heading: chunk.heading, text: chunk.text },
    })),
  )
  return { changed: true, version: snapshot.version, chunks: chunks.length }
}

export function startDocsRefresh(source: DocsSource, embedder: Embedder, store: VectorStore, intervalMs: number) {
  let running = false
  async function tick() {
    if (running) return
    running = true
    try {
      const result = await refreshDocs(source, embedder, store)
      if (result.changed) console.log(`[support] 문서 색인 갱신 ${result.chunks}조각 (${result.version})`)
    } catch (error) {
      console.error('[support] 문서 색인 갱신 실패', error instanceof Error ? error.message : error)
    } finally {
      running = false
    }
  }
  void tick()
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  return tick
}
