import type { IncomingMessage } from 'node:http'
import { answerQuestion, type AnswerDeps } from './answer.ts'
import type { SupportDb } from './db.ts'
import { PLAYED_WITHIN, diagnose, type PlayedWithin } from './diagnose.ts'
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
const MAX_RELAY = 1000
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const RIOT_ID = /^[^#\p{C}<>"\\]{3,16}#[A-Za-z0-9]{2,5}$/u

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
        const name = text(body.name, MAX_NAME)
        if (!name) return send(400, { error: 'invalid_input' }), true
        const players = await db.searchPlayers(name)
        send(200, { players: players.map((player) => ({ ...player, summary: playerSummary(player) })), ...playersReply(players) })
        return true
      }

      if (path === '/api/support/diagnose') {
        const playerId = Number(body.playerId)
        const within = body.playedWithin
        if (!Number.isSafeInteger(playerId) || playerId <= 0 || typeof within !== 'string' || !Object.hasOwn(PLAYED_WITHIN, within)) {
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
