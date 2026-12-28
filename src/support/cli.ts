import { docsSourceFromEnv } from './docs-source.ts'
import { geminiEmbedder } from './embed.ts'
import { refreshDocs } from './index-docs.ts'
import { qdrantStore } from './vectorstore.ts'

const qdrantUrl = process.env.QDRANT_URL

if (!qdrantUrl || !process.env.GEMINI_API_KEY || !process.env.GEMINI_EMBEDDING_MODEL) {
  console.error('QDRANT_URL, GEMINI_API_KEY, GEMINI_EMBEDDING_MODEL 이 모두 필요합니다')
  process.exit(1)
}

const result = await refreshDocs(docsSourceFromEnv(), geminiEmbedder(), qdrantStore(qdrantUrl))
console.log(result.changed ? `문서 조각 ${result.chunks}개를 색인했습니다 (${result.version})` : '문서가 바뀌지 않아 그대로 둡니다')
