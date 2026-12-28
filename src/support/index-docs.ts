import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { chunkMarkdown, type Chunk } from './chunk.ts'
import type { Embedder } from './embed.ts'
import type { VectorStore } from './vectorstore.ts'

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map((entry) => (entry.isDirectory() ? markdownFiles(join(dir, entry.name)) : entry.name.endsWith('.md') ? [join(dir, entry.name)] : [])),
  )
  return nested.flat().sort()
}

export async function collectChunks(dir: string): Promise<Chunk[]> {
  const chunks: Chunk[] = []
  for (const file of await markdownFiles(dir)) {
    chunks.push(...chunkMarkdown(relative(dir, file).replaceAll('\\', '/'), await readFile(file, 'utf8'), chunks.length))
  }
  return chunks
}

export async function indexDocs(dir: string, embedder: Embedder, store: VectorStore) {
  const chunks = await collectChunks(dir)
  if (chunks.length === 0) throw new Error(`색인할 문서가 없습니다: ${dir}`)
  const vectors = await embedder.embed(
    chunks.map((chunk) => `${chunk.heading}\n${chunk.text}`),
    'document',
  )
  await store.reset(vectors[0].length)
  await store.upsert(
    chunks.map((chunk, index) => ({
      id: chunk.id,
      vector: vectors[index],
      payload: { source: chunk.source, heading: chunk.heading, text: chunk.text },
    })),
  )
  return chunks.length
}
