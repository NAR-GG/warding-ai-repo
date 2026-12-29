import type { IncomingMessage } from 'node:http'
import { answerQuestion, type AnswerDeps } from './answer.ts'
import type { SupportDb } from './db.ts'
import { PLAYED_WITHIN, diagnose, diagnoseDay, type PlayedWithin } from './diagnose.ts'
import type { Relay } from './discord.ts'
import { accountReply, playerSummary, playersReply, questionReply } from './replies.ts'

export type SupportDeps = {
  db?: SupportDb
  answer?: AnswerDeps
  relay?: Relay
  hourlyLimitPerIp: number
  relayHourlyLimitPerIp?: number
}

type Send = (status: number, body?: unknown) => void

const ROUTES = new Set(['/api/support/ask', '/api/support/players', '/api/support/diagnose', '/api/support/account-check', '/api/support/relay'])
const HOUR = 3_600_000
const MAX_QUESTION = 300
const MAX_NAME = 30
const MAX_IDS = 30
const MAX_RELAY = 1000
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const RIOT_ID = /^[^#\p{C}<>"\\]{3,16}#[A-Za-z0-9]{2,5}$/u
const PLATFORM = /^[A-Z0-9]{2,6}$/
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MAX_DATE_AGE_DAYS = 60

/** `YYYY-MM-DD` 이고 실제 있는 날짜이며 너무 오래되지 않았고 미래가 아니면 그대로, 아니면 null. 시간대 차이를 감안해 하루는 넉넉히 둔다. */
export function validDate(value: unknown, now = Date.now()): string | null {
  if (typeof value !== 'string') return null
  const match = DATE_RE.exec(value)
  if (!match) return null
  const [, year, month, day] = match.map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null
  const ageDays = (now - parsed.getTime()) / 86_400_000
  return ageDays >= -1 && ageDays <= MAX_DATE_AGE_DAYS ? value : null
}

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
}

function multilineText(value: unknown, max: number) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max && !/[^\P{C}\n\r\t]/u.test(trimmed) ? trimmed : null
}

function accountOf(value: unknown) {
  const record = asRecord(value)
  const id = Number(record.id)
  const nickname = text(record.nickname, 40)
  const mail = text(record.email, 100)
  const email = mail && EMAIL.test(mail) ? mail : null
  return Number.isSafeInteger(id) && id > 0 && nickname ? { id, nickname, email } : null
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max && !/\p{C}/u.test(trimmed) ? trimmed : null
}

export function createSupportRoutes(deps: SupportDeps) {
  function limiter(limit: number) {
    const hits = new Map<string, number[]>()
    setInterval(() => {
      const now = Date.now()
      for (const [ip, times] of hits) if (times.every((time) => now - time >= HOUR)) hits.delete(ip)
    }, 10 * 60_000).unref()
    return (ip: string, now: number) => {
      const recent = (hits.get(ip) ?? []).filter((time) => now - time < HOUR)
      if (recent.length >= limit) {
        hits.set(ip, recent)
        return false
      }
      hits.set(ip, [...recent, now])
      return true
    }
  }

  const allow = limiter(deps.hourlyLimitPerIp)
  const allowRelay = limiter(deps.relayHourlyLimitPerIp ?? 300)

  return async function handle(
    req: IncomingMessage,
    path: string,
    ip: string,
    readBody: () => Promise<unknown>,
    send: Send,
  ): Promise<boolean> {
    if (req.method !== 'POST' || !ROUTES.has(path)) return false
    const body = asRecord(await readBody())

    if (path === '/api/support/relay') {
      if (!deps.relay) return send(503, { error: 'unavailable' }), true
      if (!allowRelay(ip, Date.now())) return send(429, { error: 'rate_limited' }), true
      const session = typeof body.session === 'string' && SESSION_ID.test(body.session) ? body.session : null
      const message = multilineText(body.text, MAX_RELAY)
      if (!session || !message || (body.from !== 'user' && body.from !== 'bot')) return send(400, { error: 'invalid_input' }), true
      deps.relay.send(session, body.from, message, accountOf(body.account))
      send(202, { ok: true })
      return true
    }

    if (!allow(ip, Date.now())) {
      send(429, { error: 'rate_limited' })
      return true
    }

    if (path === '/api/support/ask') {
      const question = text(body.question, MAX_QUESTION)
      if (!question) return send(400, { error: 'invalid_input' }), true
      if (!deps.answer) return send(503, { error: 'unavailable' }), true
      try {
        const answer = await answerQuestion(question, deps.answer)
        send(200, { ...answer, ...questionReply(answer) })
      } catch (error) {
        console.error('[support] 답변 실패', error instanceof Error ? error.message : error)
        send(502, { error: 'answer_failed' })
      }
      return true
    }

    const db = deps.db
    if (!db) return send(503, { error: 'unavailable' }), true

    try {
      if (path === '/api/support/players') {
        const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : null
        const name = ids ? null : text(body.name, MAX_NAME)
        const invalidIds = ids !== null && (ids.length === 0 || ids.length > MAX_IDS || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
        if (invalidIds || (ids === null && !name)) return send(400, { error: 'invalid_input' }), true
        const players = ids ? await db.playersByIds(ids) : await db.searchPlayers(name as string)
        send(200, { players: players.map((player) => ({ ...player, summary: playerSummary(player) })), ...playersReply(players) })
        return true
      }

      if (path === '/api/support/diagnose') {
        const playerId = Number(body.playerId)
        if (!Number.isSafeInteger(playerId) || playerId <= 0) return send(400, { error: 'invalid_input' }), true

        // 날짜(와 계정의 서버)를 정해서 보는 방식. 발송 기록(시작·종료)으로 판정한다.
        if (body.date !== undefined) {
          const date = validDate(body.date)
          const platform = body.platform === undefined || body.platform === null ? null : typeof body.platform === 'string' && PLATFORM.test(body.platform) ? body.platform : undefined
          if (!date || platform === undefined) return send(400, { error: 'invalid_input' }), true
          const dayFacts = await db.soloRankDayFacts(playerId, date, platform)
          if (!dayFacts) return send(404, { error: 'not_found' }), true
          const result = diagnoseDay(dayFacts)
          send(200, { ...result, messages: [result.message] })
          return true
        }

        const within = body.playedWithin
        if (typeof within !== 'string' || !Object.hasOwn(PLAYED_WITHIN, within)) {
          return send(400, { error: 'invalid_input' }), true
        }
        const facts = await db.soloRankFacts(playerId)
        if (!facts) return send(404, { error: 'not_found' }), true
        const diagnosis = diagnose(facts, within as PlayedWithin)
        send(200, { ...diagnosis, messages: [diagnosis.message] })
        return true
      }

      if (path === '/api/support/account-check') {
        const playerId = Number(body.playerId)
        const riotId = text(body.riotId, 40)
        if (!Number.isSafeInteger(playerId) || playerId <= 0 || !riotId || !RIOT_ID.test(riotId)) {
          return send(400, { error: 'invalid_input' }), true
        }
        const check = await db.checkAccount(playerId, riotId)
        send(200, { ...check, ...accountReply(check) })
        return true
      }
    } catch (error) {
      console.error('[support] 조회 실패', error instanceof Error ? error.message : error)
      send(502, { error: 'lookup_failed' })
      return true
    }

    return false
  }
}
