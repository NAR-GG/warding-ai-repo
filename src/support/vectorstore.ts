export type Payload = { source: string; heading: string; text: string }

export type Point = { id: number; vector: number[]; payload: Payload }

export type Hit = { score: number; payload: Payload }

export type VectorStore = {
  name: string
  reset(size: number): Promise<void>
  upsert(points: Point[]): Promise<void>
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
  let points: Point[] = []
  return {
    name: 'memory',
    async reset() {
      points = []
    },
    async upsert(next) {
      points.push(...next)
    },
    async search(vector, limit) {
      return points
        .map((point) => ({ score: cosine(vector, point.vector), payload: point.payload }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
    },
  }
}

export function qdrantStore(baseUrl: string, collection = 'support_docs', apiKey = process.env.QDRANT_API_KEY): VectorStore {
  const root = `${baseUrl.replace(/\/$/, '')}/collections/${encodeURIComponent(collection)}`
  async function call(path: string, method: string, body?: unknown) {
    const response = await fetch(`${root}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`qdrant ${method} ${path || '/'} ${response.status}`)
    return response.json() as Promise<{ result?: unknown }>
  }
  return {
    name: 'qdrant',
    async reset(size) {
      await fetch(root, { method: 'DELETE', headers: apiKey ? { 'api-key': apiKey } : {}, signal: AbortSignal.timeout(10_000) })
      await call('', 'PUT', { vectors: { size, distance: 'Cosine' } })
    },
    async upsert(points) {
      for (let start = 0; start < points.length; start += 64) {
        await call('/points?wait=true', 'PUT', { points: points.slice(start, start + 64) })
      }
    },
    async search(vector, limit) {
      const body = await call('/points/search', 'POST', { vector, limit, with_payload: true })
      return (body.result as { score: number; payload: Payload }[]).map(({ score, payload }) => ({ score, payload }))
    },
  }
}
