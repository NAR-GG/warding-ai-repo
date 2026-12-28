import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { MAX_IMAGE_BYTES, type GeneratedImage, type ImageAdapter, type ReferencePhoto } from './image/adapter.ts'
import { PRODUCTS, type Product } from './products.ts'
import { STYLES, buildPrompt, buildRevisionPrompt, type PosterTexts, type Style } from './prompts.ts'
import { createSupportRoutes, type SupportDeps } from './support/routes.ts'

type Meta = { product: Product; root: string; revision: boolean }

type Entry = Meta & { createdAt: number; status: 'pending' | 'done' | 'failed'; image?: GeneratedImage; counted: boolean }

type Chain = { count: number; pending: boolean }

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

type Poster = { texts: PosterTexts; photo: ReferencePhoto }

type Input = { style: Style; product: Product; poster: Poster }

export type AppOptions = {
  adapter: ImageAdapter
  allowedOrigin: string
  hourlyLimitPerIp: number
  dailyLimit: number
  dailyGenerationsPerIp: number
  maxConcurrent: number
  trustProxy?: boolean
  support?: SupportDeps
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const JOB_TTL = 30 * 60_000
const MAX_BODY = 6 * 1024 * 1024
const MAX_PHOTO_BYTES = 4 * 1024 * 1024
const MAX_REVISIONS = 3
const MAX_STORED_IMAGES = 20
const INSTRUCTION = /^[^\p{C}"“”<>\\]{1,100}$/u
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
  const { style, product, texts, photo } = body as Record<string, unknown>
  if (typeof style !== 'string' || !Object.hasOwn(STYLES, style)) return null
  if (typeof product !== 'string' || !Object.hasOwn(PRODUCTS, product)) return null
  const poster = parsePoster(texts, photo)
  if (!poster) return null
  return { style: style as Style, product: product as Product, poster }
}

function parseInstruction(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  const { instruction } = body as Record<string, unknown>
  if (typeof instruction !== 'string') return null
  const text = instruction.trim()
  return INSTRUCTION.test(text) ? text : null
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

function clientIp(req: IncomingMessage, trustProxy: boolean) {
  const forwarded = trustProxy ? req.headers['x-forwarded-for'] : undefined
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').pop()?.trim()
  return last || req.socket.remoteAddress || 'unknown'
}

export function createApp(options: AppOptions) {
  const support = options.support && createSupportRoutes(options.support)
  const jobs = new Map<string, Entry>()
  const chains = new Map<string, Chain>()
  const hits = new Map<string, number[]>()
  const generated = new Map<string, number[]>()
  const today: number[] = []
  let running = 0
  function drop(key: string) {
    const root = jobs.get(key)?.root
    jobs.delete(key)
    if (root && ![...jobs.values()].some((entry) => entry.root === root)) chains.delete(root)
  }

  function trim() {
    const stored = [...jobs].filter(([, entry]) => entry.image)
    while (stored.length > MAX_STORED_IMAGES) drop(stored.shift()![0])
  }

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [key, value] of jobs) if (now - value.createdAt > JOB_TTL) drop(key)
    for (const [ip, times] of generated) {
      const live = times.filter((time) => now - time < DAY)
      if (live.length) generated.set(ip, live)
      else generated.delete(ip)
    }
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

  function view(entry: Entry) {
    if (entry.status === 'done' && entry.image) {
      const chain = chains.get(entry.root)
      if (chain && entry.revision && !entry.counted) {
        entry.counted = true
        chain.count++
      }
      const { data, mime } = entry.image
      return { status: 'done', image: `data:${mime};base64,${data.toString('base64')}`, revisions: chain?.count ?? 0, maxRevisions: MAX_REVISIONS }
    }
    return entry.status === 'failed' ? { status: 'failed', error: 'generation_failed' } : { status: 'pending' }
  }

  async function run(id: string, meta: Meta, prompt: string, photo: ReferencePhoto, onFail?: () => void) {
    try {
      const image = await options.adapter.generate({ prompt, ratio: PRODUCTS[meta.product].ratio, photo })
      if (image.data.length > MAX_IMAGE_BYTES) throw new Error('generated image is too large')
      if (meta.revision) {
        const input = sha256(photo.data)
        const output = sha256(image.data)
        const unchanged = input === output
        console.log(
          `[${options.adapter.name}] 수정 결과 id=${id} in=${input} out=${output} finishReason=${image.info?.finishReason ?? 'n/a'} text=${image.info?.hasText ?? 'n/a'} unchanged=${unchanged}`,
        )
        if (unchanged) throw new Error('수정 결과가 입력 이미지와 같습니다')
      }
      jobs.set(id, { ...meta, status: 'done', image, counted: false, createdAt: Date.now() })
      trim()
    } catch (error) {
      console.error(`[${options.adapter.name}] 생성 실패`, error instanceof Error ? error.message : error)
      jobs.set(id, { ...meta, status: 'failed', counted: false, createdAt: Date.now() })
      onFail?.()
    } finally {
      running--
      const chain = chains.get(meta.root)
      if (chain && meta.revision) chain.pending = false
    }
  }

  function begin(now: number, meta: Meta, id = randomUUID()) {
    jobs.set(id, { ...meta, status: 'pending', counted: false, createdAt: now })
    running++
    return id
  }

  function admit(req: IncomingMessage, now: number) {
    if (running >= options.maxConcurrent) return 503
    if (!allow(clientIp(req, options.trustProxy ?? false), now)) return 429
    return null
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
        const now = Date.now()
        const ip = clientIp(req, options.trustProxy ?? false)
        const used = (generated.get(ip) ?? []).filter((time) => now - time < DAY)
        if (used.length >= options.dailyGenerationsPerIp) return send(429, { error: 'daily_limit' })
        const refused = admit(req, now)
        if (refused) return send(refused, { error: refused === 503 ? 'busy' : 'rate_limited' })
        generated.set(ip, [...used, now])
        const refund = () => {
          const list = generated.get(ip) ?? []
          const at = list.indexOf(now)
          if (at >= 0) list.splice(at, 1)
        }
        const prompt = buildPrompt(input.style, { ratio: PRODUCTS[input.product].ratio, poster: input.poster.texts })
        const id = randomUUID()
        chains.set(id, { count: 0, pending: false })
        const meta = { product: input.product, root: id, revision: false }
        begin(now, meta, id)
        void run(id, meta, prompt, input.poster.photo, refund)
        return send(202, { id })
      }

      const revise = url.pathname.match(/^\/api\/ad-drafts\/([\w-]+)\/revisions$/)
      if (req.method === 'POST' && revise) {
        const instruction = parseInstruction(await readJson(req))
        const source = jobs.get(revise[1])
        const chain = source && chains.get(source.root)
        if (!source || !chain) return send(404, { error: 'not_found' })
        if (!instruction) return send(400, { error: 'invalid_input' })
        if (source.status !== 'done' || !source.image) return send(409, { error: 'not_ready' })
        if (chain.count >= MAX_REVISIONS) return send(409, { error: 'revision_limit' })
        if (chain.pending) return send(409, { error: 'busy' })
        const now = Date.now()
        const refused = admit(req, now)
        if (refused) return send(refused, { error: refused === 503 ? 'busy' : 'rate_limited' })
        chain.pending = true
        const meta = { product: source.product, root: source.root, revision: true }
        const id = begin(now, meta)
        void run(id, meta, buildRevisionPrompt(instruction), { data: source.image.data, mime: source.image.mime })
        return send(202, { id })
      }

      const match = url.pathname.match(/^\/api\/ad-drafts\/([\w-]+)$/)
      if (req.method === 'GET' && match) {
        const entry = jobs.get(match[1])
        return entry ? send(200, view(entry)) : send(404, { error: 'not_found' })
      }

      if (support && (await support(req, url.pathname, clientIp(req, options.trustProxy ?? false), () => readJson(req), send))) return

      send(404, { error: 'not_found' })
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'too_large'
      send(tooLarge ? 413 : 500, { error: tooLarge ? 'too_large' : 'server_error' })
    }
  })
  server.on('close', () => clearInterval(sweep))
  return server
}
