import { createApp } from './app.ts'
import { geminiAdapter } from './image/gemini.ts'
import { mockAdapter } from './image/mock.ts'

if (process.env.NODE_ENV === 'production' && !process.env.GEMINI_API_KEY) {
  console.error('GEMINI_API_KEY 가 없어 시작하지 않습니다')
  process.exit(1)
}

const adapter = process.env.GEMINI_API_KEY ? geminiAdapter() : mockAdapter()
const port = Number(process.env.PORT || 4000)

createApp({
  adapter,
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:3100',
  hourlyLimitPerIp: Number(process.env.HOURLY_LIMIT_PER_IP || 5),
  dailyLimit: Number(process.env.DAILY_LIMIT || 100),
  dailyGenerationsPerIp: Number(process.env.DAILY_GENERATIONS_PER_IP || 1),
  maxConcurrent: Number(process.env.MAX_CONCURRENT || 3),
  trustProxy: process.env.TRUST_PROXY === '1',
}).listen(port, () => console.log(`광고 시안 서버 :${port} (${adapter.name})`))
