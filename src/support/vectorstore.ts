export type Payload = { source: string; heading: string; text: string }

export type Point = { id: number; vector: number[]; payload: Payload }

export type Hit = { score: number; payload: Payload }

export type VectorStore = {
  name: string
  activeVersion(): Promise<string | null>
  replace(version: string, size: number, points: Point[]): Promise<void>
  search(vector: number[], limit: number): Promise<Hit[]>
}

function cosine(a: number[], b: number[]) {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB)
}

export function memoryStore(): VectorStore {
  let current: { version: string; points: Point[] } | null = null
  return {
    name: 'memory',
    async activeVersion() {
      return current?.version ?? null
    },
    async replace(version, _size, points) {
      current = { version, points: [...points] }
    },
    async search(vector, limit) {
      return (current?.points ?? [])
        .map((point) => ({ score: cosine(vector, point.vector), payload: point.payload }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
    },
  }
}

export function qdrantStore(baseUrl: string, alias = 'support_docs', apiKey = process.env.QDRANT_API_KEY): VectorStore {
  const root = baseUrl.replace(/\/$/, '')
  const prefix = `${alias}_`

  async function call<T = { result?: unknown }>(path: string, method: string, body?: unknown, allowMissing = false): Promise<T | null> {
    const response = await fetch(`${root}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    if (allowMissing && response.status === 404) return null
    if (!response.ok) throw new Error(`qdrant ${method} ${path} ${response.status}`)
    return (await response.json()) as T
  }

  async function activeCollection() {
    const body = await call<{ result: { aliases: { alias_name: string; collection_name: string }[] } }>('/aliases', 'GET')
    return body?.result.aliases.find((item) => item.alias_name === alias)?.collection_name ?? null
  }

  return {
    name: 'qdrant',
    async activeVersion() {
      const collection = await activeCollection()
      return collection?.startsWith(prefix) ? collection.slice(prefix.length) : null
    },
    async replace(version, size, points) {
      const next = `${prefix}${version}`
      const previous = await activeCollection()
      await call(`/collections/${encodeURIComponent(next)}`, 'DELETE', undefined, true)
      await call(`/collections/${encodeURIComponent(next)}`, 'PUT', { vectors: { size, distance: 'Cosine' } })
      for (let start = 0; start < points.length; start += 64) {
        await call(`/collections/${encodeURIComponent(next)}/points?wait=true`, 'PUT', { points: points.slice(start, start + 64) })
      }
      await call('/collections/aliases', 'POST', {
        actions: [
          ...(previous ? [{ delete_alias: { alias_name: alias } }] : []),
          { create_alias: { collection_name: next, alias_name: alias } },
        ],
      })
      if (previous && previous !== next) await call(`/collections/${encodeURIComponent(previous)}`, 'DELETE', undefined, true)
    },
    async search(vector, limit) {
      const body = await call<{ result: { score: number; payload: Payload }[] }>(
        `/collections/${encodeURIComponent(alias)}/points/search`,
        'POST',
        { vector, limit, with_payload: true },
        true,
      )
      return (body?.result ?? []).map(({ score, payload }) => ({ score, payload }))
    },
  }
}
