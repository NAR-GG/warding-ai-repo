import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { MAX_IMAGE_BYTES, type ImageAdapter, type ReferencePhoto } from './image/adapter.ts'
import { PRODUCTS, type Product } from './products.ts'
import { KINDS, STYLES, buildPrompt, type Kind, type PosterTexts, type Style } from './prompts.ts'
import { buildTemplate, type AdTemplate } from './template.ts'

type Job =
  | { status: 'pending' }
  | { status: 'done'; template: AdTemplate }
  | { status: 'failed'; error: string }

type Poster = { texts: PosterTexts; photo: ReferencePhoto }

type Input = { kind: Kind; style: Style; product: Product; name: string; years: number; accent?: string; poster?: Poster }

export type AppOptions = {
  adapter: ImageAdapter
  allowedOrigin: string
  hourlyLimitPerIp: number
  dailyLimit: number
  maxConcurrent: number
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const JOB_TTL = 30 * 60_000
const MAX_BODY = 6 * 1024 * 1024
const MAX_PHOTO_BYTES = 4 * 1024 * 1024
const ACCENT = /^[\p{L}\p{N} #]{1,20}$/u
const TEXT = /^[^\p{C}"“”<>\\]{1,40}$/u
const PHOTO = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/

const SIGNATURES: Record<string, (data: Buffer) => boolean> = {
  'image/jpeg': (data) => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
  'image/png': (data) => data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/webp': (data) => data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP',
}

function parsePoster(texts: unknown, photo: unknown): Poster | null | undefined {
  if (texts === undefined && photo === undefined) return undefined
  if (typeof texts !== 'object' || texts === null || typeof photo !== 'string') return null
  const { headline, date, note } = texts as Record<string, unknown>
  if (typeof headline !== 'string' || !TEXT.test(headline.trim())) return null
  for (const optional of [date, note]) {
    if (optional !== undefined && optional !== '' && (typeof optional !== 'string' || !TEXT.test(optional.trim()))) return null
  }
  const match = PHOTO.exec(photo)
  if (!match) return null
  const data = Buffer.from(match[2], 'base64')
  if (data.length === 0 || data.length > MAX_PHOTO_BYTES || !SIGNATURES[match[1]](data)) return null
  const clean = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
  return { texts: { headline: headline.trim(), date: clean(date), note: clean(note) }, photo: { data, mime: match[1] } }
}

function parseInput(body: unknown): Input | null {
  if (typeof body !== 'object' || body === null) return null
  const { kind, style, product, name, years = 1, accent, texts, photo } = body as Record<string, unknown>
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind)) return null
  if (typeof style !== 'string' || !Object.hasOwn(STYLES, style)) return null
  if (STYLES[style as Style].kind !== kind) return null
  if (typeof product !== 'string' || !Object.hasOwn(PRODUCTS, product)) return null
  if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 20) return null
  if (typeof years !== 'number' || !Number.isInteger(years) || years < 1 || years > 50) return null
  if (accent !== undefined && (typeof accent !== 'string' || !ACCENT.test(accent))) return null
  const poster = parsePoster(texts, photo)
  if (poster === null) return null
  return { kind: kind as Kind, style: style as Style, product: product as Product, name: name.trim(), years, accent, poster }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('too_large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

export function createApp(options: AppOptions) {
  const jobs = new Map<string, { job: Job; createdAt: number }>()
  const hits = new Map<string, number[]>()
  const today: number[] = []
  let running = 0
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [key, value] of jobs) if (now - value.createdAt > JOB_TTL) jobs.delete(key)
  }, 60_000)
  sweep.unref()

  function allow(ip: string, now: number) {
    while (today.length && now - today[0] > DAY) today.shift()
    const recent = (hits.get(ip) ?? []).filter((time) => now - time < HOUR)
    if (recent.length >= options.hourlyLimitPerIp || today.length >= options.dailyLimit) return false
    recent.push(now)
    hits.set(ip, recent)
    today.push(now)
    return true
  }

  async function run(id: string, input: Input) {
    try {
      const { ratio } = PRODUCTS[input.product]
      const prompt = buildPrompt(input.style, { ratio, accent: input.accent, poster: input.poster?.texts })
      const image = await options.adapter.generate({ prompt, ratio, photo: input.poster?.photo })
      if (image.data.length > MAX_IMAGE_BYTES) throw new Error('generated image is too large')
      const template = buildTemplate({
        kind: input.kind,
        product: input.product,
        fill: STYLES[input.style].fill,
        name: input.name,
        years: input.years,
        background: `data:${image.mime};base64,${image.data.toString('base64')}`,
      })
      jobs.set(id, { job: { status: 'done', template }, createdAt: Date.now() })
    } catch (error) {
      console.error(`[${options.adapter.name}] 생성 실패`, error instanceof Error ? error.message : error)
      jobs.set(id, { job: { status: 'failed', error: 'generation_failed' }, createdAt: Date.now() })
    } finally {
      running--
    }
  }

  const server = createServer(async (req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': options.allowedOrigin,
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
        vary: 'Origin',
      })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'OPTIONS') return send(204)
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true })

      if (req.method === 'POST' && url.pathname === '/api/ad-drafts') {
        if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return send(413, { error: 'too_large' })
        if (running >= options.maxConcurrent) return send(503, { error: 'busy' })
        const input = parseInput(await readJson(req))
        if (!input) return send(400, { error: 'invalid_input' })
        if (running >= options.maxConcurrent) return send(503, { error: 'busy' })
        const now = Date.now()
        if (!allow(req.socket.remoteAddress ?? 'unknown', now)) return send(429, { error: 'rate_limited' })
        for (const [key, value] of jobs) if (now - value.createdAt > JOB_TTL) jobs.delete(key)
        const id = randomUUID()
        jobs.set(id, { job: { status: 'pending' }, createdAt: now })
        running++
        void run(id, input)
        return send(202, { id })
      }

      const match = url.pathname.match(/^\/api\/ad-drafts\/([\w-]+)$/)
      if (req.method === 'GET' && match) {
        const entry = jobs.get(match[1])
        return entry ? send(200, entry.job) : send(404, { error: 'not_found' })
      }

      send(404, { error: 'not_found' })
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'too_large'
      send(tooLarge ? 413 : 500, { error: tooLarge ? 'too_large' : 'server_error' })
    }
  })
  server.on('close', () => clearInterval(sweep))
  return server
}
