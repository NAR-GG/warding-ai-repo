import { createApp } from './app.ts'
import { geminiAdapter } from './image/gemini.ts'
import { mockAdapter } from './image/mock.ts'

const adapter = process.env.GEMINI_API_KEY ? geminiAdapter() : mockAdapter()
const port = Number(process.env.PORT || 4000)

createApp({
  adapter,
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:3100',
  hourlyLimitPerIp: Number(process.env.HOURLY_LIMIT_PER_IP || 5),
  dailyLimit: Number(process.env.DAILY_LIMIT || 100),
  maxConcurrent: Number(process.env.MAX_CONCURRENT || 3),
}).listen(port, () => console.log(`광고 시안 서버 :${port} (${adapter.name})`))
