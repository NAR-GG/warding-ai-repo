import { createApp } from './app.ts'
import { geminiAdapter } from './image/gemini.ts'
import { mockAdapter } from './image/mock.ts'
import { geminiGenerate } from './support/answer.ts'
import { mysqlDb, mysqlPoolFromEnv } from './support/db.ts'
import { discordRelay } from './support/discord.ts'
import { docsSourceFromEnv } from './support/docs-source.ts'
import { geminiEmbedder } from './support/embed.ts'
import { startDocsRefresh } from './support/index-docs.ts'
import { qdrantStore } from './support/vectorstore.ts'

if (process.env.NODE_ENV === 'production' && !process.env.GEMINI_API_KEY) {
  console.error('GEMINI_API_KEY 가 없어 시작하지 않습니다')
  process.exit(1)
}

const adapter = process.env.GEMINI_API_KEY ? geminiAdapter() : mockAdapter()
const port = Number(process.env.PORT || 4000)

const pool = mysqlPoolFromEnv()
const qdrantUrl = process.env.QDRANT_URL
const canAnswer = Boolean(qdrantUrl && process.env.GEMINI_API_KEY && process.env.GEMINI_TEXT_MODEL && process.env.GEMINI_EMBEDDING_MODEL)
const embedder = canAnswer ? geminiEmbedder() : undefined
const store = canAnswer ? qdrantStore(qdrantUrl!) : undefined
const support = {
  hourlyLimitPerIp: Number(process.env.SUPPORT_HOURLY_LIMIT_PER_IP || 60),
  db: pool ? mysqlDb(pool) : undefined,
  relay: process.env.SUPPORT_DISCORD_WEBHOOK_URL ? discordRelay(process.env.SUPPORT_DISCORD_WEBHOOK_URL) : undefined,
  answer: canAnswer
    ? {
        embedder: embedder!,
        store: store!,
        generate: geminiGenerate(),
        minScore: Number(process.env.SUPPORT_MIN_SCORE || 0.5),
      }
    : undefined,
}

createApp({
  adapter,
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:3100',
  hourlyLimitPerIp: Number(process.env.HOURLY_LIMIT_PER_IP || 5),
  dailyLimit: Number(process.env.DAILY_LIMIT || 100),
  dailyGenerationsPerIp: Number(process.env.DAILY_GENERATIONS_PER_IP || 1),
  maxConcurrent: Number(process.env.MAX_CONCURRENT || 3),
  trustProxy: process.env.TRUST_PROXY === '1',
  support,
}).listen(port, () => console.log(`광고 시안 서버 :${port} (${adapter.name}) 문의 봇 db=${Boolean(support.db)} 답변=${Boolean(support.answer)} 디스코드=${Boolean(support.relay)}`))

if (embedder && store) startDocsRefresh(docsSourceFromEnv(), embedder, store, Number(process.env.SUPPORT_DOCS_REFRESH_MS || 30 * 60_000))
