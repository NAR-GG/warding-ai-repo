import { GoogleGenAI } from '@google/genai'

export type EmbedKind = 'document' | 'query'

export type Embedder = {
  name: string
  embed(texts: string[], kind: EmbedKind): Promise<number[][]>
}

const BATCH = 50

export function geminiEmbedder(model = process.env.GEMINI_EMBEDDING_MODEL): Embedder {
  return {
    name: 'gemini',
    async embed(texts, kind) {
      const apiKey = process.env.GEMINI_API_KEY
      if (!apiKey) throw new Error('GEMINI_API_KEY 환경변수가 없습니다')
      if (!model) throw new Error('GEMINI_EMBEDDING_MODEL 환경변수가 없습니다')
      const ai = new GoogleGenAI({ apiKey })
      const vectors: number[][] = []
      for (let start = 0; start < texts.length; start += BATCH) {
        const response = await ai.models.embedContent({
          model,
          contents: texts.slice(start, start + BATCH),
          config: { taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT' },
        })
        for (const item of response.embeddings ?? []) {
          if (!item.values) throw new Error('임베딩 응답에 값이 없습니다')
          vectors.push(item.values)
        }
      }
      if (vectors.length !== texts.length) throw new Error('임베딩 개수가 요청과 다릅니다')
      return vectors
    },
  }
}

const DIMENSIONS = 128

function hash(word: string) {
  let value = 2166136261
  for (const char of word) value = Math.imul(value ^ char.codePointAt(0)!, 16777619)
  return (value >>> 0) % DIMENSIONS
}

export function mockEmbedder(): Embedder {
  return {
    name: 'mock',
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(DIMENSIONS).fill(0)
        for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) vector[hash(word)] += 1
        return vector
      })
    },
  }
}
