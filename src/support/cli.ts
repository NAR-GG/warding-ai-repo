import { geminiEmbedder } from './embed.ts'
import { indexDocs } from './index-docs.ts'
import { qdrantStore } from './vectorstore.ts'

const dir = process.argv[2] || 'docs'
const qdrantUrl = process.env.QDRANT_URL

if (!qdrantUrl || !process.env.GEMINI_API_KEY || !process.env.GEMINI_EMBEDDING_MODEL) {
  console.error('QDRANT_URL, GEMINI_API_KEY, GEMINI_EMBEDDING_MODEL 이 모두 필요합니다')
  process.exit(1)
}

const count = await indexDocs(dir, geminiEmbedder(), qdrantStore(qdrantUrl))
console.log(`문서 조각 ${count}개를 색인했습니다`)
