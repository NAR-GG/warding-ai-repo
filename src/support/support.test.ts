import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../app.ts'
import { mockAdapter } from '../image/mock.ts'
import { NOT_FOUND, answerQuestion } from './answer.ts'
import { chunkMarkdown } from './chunk.ts'
import type { SupportDb } from './db.ts'
import { diagnose, diagnoseDay, type DayFacts, type GameFact, type SoloRankFacts } from './diagnose.ts'
import { validDate } from './routes.ts'
import { mockEmbedder } from './embed.ts'
import { discordRelay } from './discord.ts'
import { accountReply, playerSummary, playersReply, questionReply } from './replies.ts'
import { dirDocs, githubDocs } from './docs-source.ts'
import { refreshDocs } from './index-docs.ts'
import { memoryStore, qdrantStore } from './vectorstore.ts'

const account = { riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true, checkedMinutesAgo: 3 }

function facts(partial: Partial<SoloRankFacts> = {}): SoloRankFacts {
  return { playerName: 'Faker', accounts: [account], games: [], startSent: 0, endSent: 0, ...partial }
}

function dayFacts(partial: Partial<DayFacts> = {}): DayFacts {
  return { playerName: 'Faker', platform: null, accounts: [account], games: [], deliveries: [], ...partial }
}

const liveDay = { gameId: '1', delayMinutes: -25 }
const lateDay = { gameId: '2', delayMinutes: 5000 }
const live: GameFact = { ageMinutes: 20, secondsAfterEnd: -1500 }
const late: GameFact = { ageMinutes: 20, secondsAfterEnd: 120 }

test('청크는 제목 단위로 나뉘고 frontmatter 는 버린다', () => {
  const chunks = chunkMarkdown('a.md', '---\ntype: Feature\ntitle: 홈 화면\n---\n\n# 홈\n\n홈 소개\n\n## 솔랭\n\n솔랭 카드\n')
  assert.deepEqual(chunks.map((chunk) => [chunk.heading, chunk.text]), [['홈 화면 / 홈', '홈 소개'], ['홈 화면 / 솔랭', '솔랭 카드']])
  assert.deepEqual(chunks.map((chunk) => chunk.id), [0, 1])
})

test('긴 문단은 한도 안으로 쪼갠다', () => {
  const chunks = chunkMarkdown('a.md', `# 긴 글\n\n${'가'.repeat(5000)}`)
  assert.ok(chunks.length >= 4)
  assert.ok(chunks.every((chunk) => chunk.text.length <= 2400))
})

test('활성 계정이 없으면 미등록으로 안내한다', () => {
  assert.equal(diagnose(facts({ accounts: [{ ...account, enabled: false }] }), 'today').verdict, 'no_account')
  assert.equal(diagnose(facts({ accounts: [] }), 'today').verdict, 'no_account')
})

test('해당 시간대 기록이 없으면 문의 양식으로 넘긴다', () => {
  const result = diagnose(facts({ games: [{ ageMinutes: 600, secondsAfterEnd: -10 }] }), '1h')
  assert.equal(result.verdict, 'no_record')
  assert.equal(result.escalate, true)
})

test('게임이 끝난 뒤에만 감지되면 스트리머 모드로 추정한다', () => {
  const result = diagnose(facts({ games: [late, late, late] }), 'today')
  assert.equal(result.verdict, 'streamer_likely')
  assert.equal(result.escalate, false)
  assert.match(result.message, /솔랭 종료 알림/)
})

test('게임 중에 감지한 기록이 섞여 있으면 스트리머로 보지 않는다', () => {
  assert.equal(diagnose(facts({ games: [live, live, late] }), 'today').verdict, 'recorded')
  assert.equal(diagnose(facts({ games: [live] }), 'today').verdict, 'recorded')
})

test('종료 시각을 모르는 기록만 있으면 스트리머로 단정하지 않는다', () => {
  const unknown: GameFact = { ageMinutes: 20, secondsAfterEnd: null }
  assert.equal(diagnose(facts({ games: [unknown] }), 'today').verdict, 'recorded')
})

async function docsDir(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'support-docs-'))
  await mkdir(join(dir, 'features'), { recursive: true })
  await writeFile(join(dir, 'overview.md'), '# 개요\n\n와딩 앱 개요')
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), content)
  }
  return dir
}

test('색인한 문서에서 질문과 가까운 조각을 찾아 답한다', async () => {
  const dir = await docsDir({
    'features/solo.md': '# 솔랭 알림\n\n선수가 솔랭을 시작하면 알림을 보냅니다 마이페이지 알림 설정에서 켭니다',
    'features/community.md': '# 커뮤니티\n\n게시글과 댓글을 쓸 수 있는 게시판입니다',
  })
  try {
    const embedder = mockEmbedder()
    const store = memoryStore()
    const refreshed = await refreshDocs(dirDocs(dir), embedder, store)
    assert.deepEqual(refreshed.changed && refreshed.chunks, 3)
    let seen = ''
    const generate = async (_system: string, prompt: string) => {
      seen = prompt
      return '마이페이지 알림 설정에서 켜실 수 있어요.'
    }
    const answer = await answerQuestion('솔랭 알림 켜는 곳', { embedder, store, generate, minScore: 0.1, topK: 1 })
    assert.equal(answer.found, true)
    assert.match(seen, /솔랭 알림/)
    assert.doesNotMatch(seen, /게시판/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('관련 조각이 없거나 모델이 NOT_FOUND 면 모른다고 한다', async () => {
  const dir = await docsDir({ 'features/a.md': '# 솔랭 알림\n\n솔랭 알림 안내' })
  try {
    const embedder = mockEmbedder()
    const store = memoryStore()
    await refreshDocs(dirDocs(dir), embedder, store)
    const never = async () => assert.fail('호출되면 안 됩니다')
    assert.deepEqual(await answerQuestion('zzz qqq', { embedder, store, generate: never, minScore: 0.9 }), { found: false })
    const unsure = async () => NOT_FOUND
    assert.deepEqual(await answerQuestion('솔랭 알림', { embedder, store, generate: unsure, minScore: 0.1 }), { found: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('문서가 바뀌지 않았으면 다시 임베딩하지 않는다', async () => {
  const dir = await docsDir({ 'features/a.md': '# 솔랭 알림\n\n안내' })
  try {
    let calls = 0
    const base = mockEmbedder()
    const embedder = { ...base, embed: async (...args: Parameters<typeof base.embed>) => (calls++, base.embed(...args)) }
    const store = memoryStore()
    assert.equal((await refreshDocs(dirDocs(dir), embedder, store)).changed, true)
    assert.equal((await refreshDocs(dirDocs(dir), embedder, store)).changed, false)
    assert.equal(calls, 1)
    await writeFile(join(dir, 'features', 'a.md'), '# 솔랭 알림\n\n바뀐 안내')
    assert.equal((await refreshDocs(dirDocs(dir), embedder, store)).changed, true)
    assert.equal(calls, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('github 문서는 목록의 sha 가 같으면 내려받지 않고 바뀌면 받는다', async () => {
  const requested: string[] = []
  let sha = 'aaa'
  const fake = (async (input: string | URL | Request) => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/contents/wiki/features')) {
      return Response.json([
        { name: 'home.md', path: 'wiki/features/home.md', sha, type: 'file', download_url: 'https://raw.example/home.md' },
        { name: 'index.md', path: 'wiki/features/index.md', sha: 'x', type: 'file', download_url: 'https://raw.example/index.md' },
        { name: 'sub', path: 'wiki/features/sub', sha: 'y', type: 'dir', download_url: null },
      ])
    }
    if (url.includes('/contents/wiki/overview.md')) {
      return Response.json({ name: 'overview.md', path: 'wiki/overview.md', sha: 'ov', type: 'file', download_url: 'https://raw.example/overview.md' })
    }
    return new Response(`본문 ${url}`)
  }) as typeof fetch
  const source = githubDocs('o/r', 'main', fake)
  const first = await source.snapshot()
  assert.deepEqual(first?.files.map((file) => file.path), ['features/home.md', 'overview.md'])
  assert.equal(requested.some((url) => url.includes('index.md') && url.startsWith('https://raw')), false)
  const before = requested.length
  assert.equal(await source.snapshot(first?.version), null)
  assert.equal(requested.length - before, 2)
  sha = 'bbb'
  const changed = await source.snapshot(first?.version)
  assert.notEqual(changed?.version, first?.version)
})

async function withFakeQdrant(initialAlias: string | null, run: (url: string, calls: { method: string; url: string; body: unknown }[]) => Promise<void>) {
  const calls: { method: string; url: string; body: unknown }[] = []
  const fake = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString()
      calls.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/aliases') {
        const aliases = initialAlias ? [{ alias_name: 'support_docs', collection_name: initialAlias }] : []
        res.end(JSON.stringify({ result: { aliases } }))
      } else if (req.url?.endsWith('/search')) {
        res.end(JSON.stringify({ result: [{ score: 0.9, payload: { source: 'a', heading: 'h', text: 't' } }] }))
      } else {
        res.end(JSON.stringify({ result: true }))
      }
    })
  })
  await new Promise<void>((resolve) => fake.listen(0, resolve))
  try {
    await run(`http://127.0.0.1:${(fake.address() as AddressInfo).port}`, calls)
  } finally {
    fake.close()
  }
}

const point = { id: 0, vector: [1, 0, 0], payload: { source: 'a', heading: 'h', text: 't' } }

test('qdrant: 처음 색인하면 새 컬렉션을 채우고 별칭을 만든다', async () => {
  await withFakeQdrant(null, async (url, calls) => {
    const store = qdrantStore(url, 'support_docs', 'k')
    assert.equal(await store.activeVersion(), null)
    await store.replace('v1', 3, [point])
    assert.deepEqual(calls.slice(1).map((call) => `${call.method} ${call.url}`), [
      'GET /aliases',
      'DELETE /collections/support_docs_v1',
      'PUT /collections/support_docs_v1',
      'PUT /collections/support_docs_v1/points?wait=true',
      'POST /collections/aliases',
    ])
    assert.deepEqual(calls.find((call) => call.url === '/collections/support_docs_v1' && call.method === 'PUT')?.body, { vectors: { size: 3, distance: 'Cosine' } })
    assert.deepEqual(calls.at(-1)?.body, { actions: [{ create_alias: { collection_name: 'support_docs_v1', alias_name: 'support_docs' } }] })
    assert.deepEqual(await store.search([1, 0, 0], 2), [{ score: 0.9, payload: { source: 'a', heading: 'h', text: 't' } }])
  })
})

test('qdrant: 이미 별칭이 있으면 한 요청으로 바꾸고 옛 컬렉션을 지운다', async () => {
  await withFakeQdrant('support_docs_old', async (url, calls) => {
    const store = qdrantStore(url, 'support_docs')
    assert.equal(await store.activeVersion(), 'old')
    await store.replace('v2', 3, [point])
    const swap = calls.find((call) => call.url === '/collections/aliases')
    assert.deepEqual(swap?.body, {
      actions: [
        { delete_alias: { alias_name: 'support_docs' } },
        { create_alias: { collection_name: 'support_docs_v2', alias_name: 'support_docs' } },
      ],
    })
    assert.deepEqual(calls.at(-1) && `${calls.at(-1)?.method} ${calls.at(-1)?.url}`, 'DELETE /collections/support_docs_old')
  })
})

const fakeDb: SupportDb = {
  async playersByIds(ids) {
    return ids.includes(7) ? [{ id: 7, name: 'Faker', accounts: [{ riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true }] }] : []
  },
  async searchPlayers(name) {
    return name === 'Faker' ? [{ id: 7, name: 'Faker', accounts: [{ riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true }] }] : []
  },
  async soloRankFacts(playerId) {
    return playerId === 7 ? facts({ games: [late, late] }) : null
  },
  async soloRankDayFacts(playerId, date, platform) {
    if (playerId !== 7) return null
    return dayFacts({ platform })
  },
  async checkAccount(playerId, riotId) {
    if (riotId.toLowerCase() === 'hide on bush#kr1') return { status: playerId === 7 ? 'exists_same' : 'exists_other', playerName: 'Faker' }
    return { status: 'missing' }
  },
}

async function start(support: Parameters<typeof createApp>[0]['support']) {
  const server = createApp({
    adapter: mockAdapter(),
    allowedOrigin: 'http://localhost:3100',
    hourlyLimitPerIp: 5,
    dailyLimit: 100,
    dailyGenerationsPerIp: 100,
    maxConcurrent: 3,
    support,
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { post, close: () => server.close() }
}

test('선수 검색·진단·계정 확인 경로', async () => {
  const app = await start({ db: fakeDb, hourlyLimitPerIp: 100 })
  try {
    const players = await (await app.post('/api/support/players', { name: 'Faker' })).json()
    assert.equal(players.players[0].id, 7)

    const diagnosis = await (await app.post('/api/support/diagnose', { playerId: 7, playedWithin: 'today' })).json()
    assert.equal(diagnosis.verdict, 'streamer_likely')

    assert.equal((await app.post('/api/support/diagnose', { playerId: 999, playedWithin: 'today' })).status, 404)
    assert.equal((await app.post('/api/support/diagnose', { playerId: 7, playedWithin: 'forever' })).status, 400)

    const same = await (await app.post('/api/support/account-check', { playerId: 7, riotId: 'hide on bush#kr1' })).json()
    assert.equal(same.status, 'exists_same')
    const other = await (await app.post('/api/support/account-check', { playerId: 8, riotId: 'Hide on bush#KR1' })).json()
    assert.equal(other.status, 'exists_other')
    const missing = await (await app.post('/api/support/account-check', { playerId: 7, riotId: 'Nobody#KR9' })).json()
    assert.equal(missing.status, 'missing')
    assert.equal((await app.post('/api/support/account-check', { playerId: 7, riotId: 'no-tag' })).status, 400)
  } finally {
    app.close()
  }
})

test('조회가 실패하면 502, 설정이 없으면 503', async () => {
  const broken: SupportDb = { ...fakeDb, searchPlayers: async () => Promise.reject(new Error('down')) }
  const failing = await start({ db: broken, hourlyLimitPerIp: 100 })
  const empty = await start({ hourlyLimitPerIp: 100 })
  try {
    assert.equal((await failing.post('/api/support/players', { name: 'Faker' })).status, 502)
    assert.equal((await empty.post('/api/support/players', { name: 'Faker' })).status, 503)
    assert.equal((await empty.post('/api/support/ask', { question: '있나요' })).status, 503)
    assert.equal((await empty.post('/api/support/unknown', {})).status, 404)
  } finally {
    failing.close()
    empty.close()
  }
})

test('같은 IP 가 한도를 넘기면 429', async () => {
  const app = await start({ db: fakeDb, hourlyLimitPerIp: 2 })
  try {
    assert.equal((await app.post('/api/support/players', { name: 'Faker' })).status, 200)
    assert.equal((await app.post('/api/support/players', { name: 'Faker' })).status, 200)
    assert.equal((await app.post('/api/support/players', { name: 'Faker' })).status, 429)
  } finally {
    app.close()
  }
})

test('질문 경로는 길이를 제한하고 답을 돌려준다', async () => {
  const embedder = mockEmbedder()
  const store = memoryStore()
  const [vector] = await embedder.embed(['솔랭 알림 안내'], 'document')
  await store.replace('v1', 128, [{ id: 0, vector, payload: { source: 'a', heading: '솔랭 알림', text: '솔랭 알림 안내' } }])
  const app = await start({
    hourlyLimitPerIp: 100,
    answer: { embedder, store, generate: async () => '설정에서 켜세요', minScore: 0.1 },
  })
  try {
    const ok = await (await app.post('/api/support/ask', { question: '솔랭 알림' })).json()
    assert.deepEqual(ok, {
      found: true,
      answer: '설정에서 켜세요',
      sources: ['솔랭 알림'],
      messages: ['설정에서 켜세요', '추가로 원하시는 기능이 있다면 아래 양식에 남겨 주세요.'],
      escalate: true,
    })
    assert.equal((await app.post('/api/support/ask', { question: 'a'.repeat(301) })).status, 400)
    assert.equal((await app.post('/api/support/ask', {})).status, 400)
  } finally {
    app.close()
  }
})

function fakeDiscord(handler?: (call: number) => Response) {
  const calls: { url: URL; body: Record<string, unknown> }[] = []
  const fetchImpl = (async (input: URL, init: RequestInit) => {
    calls.push({ url: new URL(String(input)), body: JSON.parse(String(init.body)) })
    return handler ? handler(calls.length) : Response.json({ id: 'm', channel_id: 'thread-1' })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

test('디스코드: 첫 메시지는 스레드를 만들고 다음부터는 thread_id 로 이어 쓴다', async () => {
  const { calls, fetchImpl } = fakeDiscord()
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
  relay.send('session-abc123', 'user', '솔랭 알림이 안와요')
  relay.send('session-abc123', 'bot', '선수 이름을 입력해 주세요')
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url.searchParams.get('wait'), 'true')
  assert.equal(calls[0].url.searchParams.get('thread_id'), null)
  assert.equal(calls[0].body.thread_name, '솔랭 알림이 안와요 · 비회원')
  assert.match(String(calls[0].body.content), /^문의자: 비회원 또는 확인되지 않음/)
  assert.equal(calls[0].body.username, '사용자')
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] })
  assert.equal(calls[1].url.searchParams.get('thread_id'), 'thread-1')
  assert.equal(calls[1].body.thread_name, undefined)
  assert.equal(calls[1].body.username, '문의봇')
})

test('디스코드: 스레드 생성이 실패하면 그 세션은 더 보내지 않는다', async () => {
  const { calls, fetchImpl } = fakeDiscord(() => new Response('no', { status: 500 }))
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
  relay.send('session-abc123', 'user', '첫 메시지')
  await flush()
  relay.send('session-abc123', 'user', '두번째')
  await flush()
  assert.equal(calls.length, 1)
})

test('디스코드: 429 면 retry_after 만큼 기다렸다가 한 번 다시 보낸다', async () => {
  const waits: number[] = []
  const { calls, fetchImpl } = fakeDiscord((call) =>
    call === 1 ? Response.json({ retry_after: 0.5 }, { status: 429 }) : Response.json({ channel_id: 'thread-9' }),
  )
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl, async (ms) => void waits.push(ms))
  relay.send('session-abc123', 'user', '안녕')
  await flush()
  assert.equal(calls.length, 2)
  assert.deepEqual(waits, [500])
})

test('디스코드: 긴 글은 잘라 보내고 세션당 메시지 수를 제한한다', async () => {
  const { calls, fetchImpl } = fakeDiscord()
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
  for (let i = 0; i < 100; i++) relay.send('session-abc123', 'user', 'x'.repeat(5000))
  await flush()
  assert.equal(calls.length, 80)
  assert.equal(String(calls[0].body.content).length, 1900)
})

test('relay 경로: 설정이 없으면 503, 잘못된 입력은 400, 정상은 202', async () => {
  const sent: string[] = []
  const relay = { send: (session: string, from: string, text: string) => void sent.push(`${session}|${from}|${text}`) }
  for (const [deps, payload, status] of [
    [{ hourlyLimitPerIp: 60 }, { session: 'session-abc123', from: 'user', text: 'hi' }, 503],
    [{ hourlyLimitPerIp: 60, relay }, { session: 'bad', from: 'user', text: 'hi' }, 400],
    [{ hourlyLimitPerIp: 60, relay }, { session: 'session-abc123', from: 'admin', text: 'hi' }, 400],
    [{ hourlyLimitPerIp: 60, relay }, { session: 'session-abc123', from: 'user', text: 'hi' }, 202],
  ] as const) {
    const app = await start(deps as never)
    assert.equal((await app.post('/api/support/relay', payload)).status, status)
    app.close()
  }
  assert.deepEqual(sent, ['session-abc123|user|hi'])
})

test('디스코드: 세션이 가득 차면 가장 오래된 세션을 내보내고 새 세션은 받는다', async () => {
  const { calls, fetchImpl } = fakeDiscord()
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
  for (let i = 0; i < 501; i++) relay.send(`session-${String(i).padStart(4, '0')}`, 'user', '안녕')
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(calls.length, 501)
})

test('응답 문구: 선수 검색', () => {
  assert.deepEqual(playersReply([{ id: 1, name: 'Faker', accounts: [] }]), { messages: [], escalate: false })
  const none = playersReply([])
  assert.equal(none.escalate, true)
  assert.match(none.messages[0], /찾지 못했어요/)
})

test('응답 문구: 등록된 계정 요약은 활성 계정만 보여 준다', () => {
  const player = {
    id: 1,
    name: 'Faker',
    accounts: [
      { riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true },
      { riotId: 'Old#KR2', platform: 'KR', enabled: false },
    ],
  }
  assert.equal(playerSummary(player), 'Faker 선수에게 등록된 계정이에요: Hide on bush#KR1 (KR)')
  assert.equal(playerSummary({ ...player, accounts: [] }), 'Faker 선수에게 등록된 계정이 아직 없어요.')
})

test('응답 문구: 계정 확인 결과마다 양식 안내 여부가 다르다', () => {
  assert.deepEqual(accountReply({ status: 'exists_same', playerName: 'Faker' }), {
    messages: ['이미 Faker 선수에게 등록되어 있는 계정이에요.'],
    escalate: false,
  })
  assert.equal(accountReply({ status: 'exists_other', playerName: 'Chovy' }).escalate, true)
  assert.match(accountReply({ status: 'exists_other', playerName: 'Chovy' }).messages[0], /Chovy/)
  assert.equal(accountReply({ status: 'missing' }).escalate, true)
})

test('응답 문구: 답을 못 찾으면 양식으로 안내한다', () => {
  const missing = questionReply({ found: false })
  assert.equal(missing.escalate, true)
  assert.equal(missing.messages.length, 1)
  assert.equal(questionReply({ found: true, answer: '답', sources: [] }).messages[0], '답')
})

test('경로 응답에 messages 와 escalate 가 들어 있다', async () => {
  const app = await start({ db: fakeDb, hourlyLimitPerIp: 100 })
  try {
    const players = await (await app.post('/api/support/players', { name: 'Faker' })).json()
    assert.equal(typeof players.players[0].summary, 'string')
    assert.deepEqual(players.messages, [])
    const none = await (await app.post('/api/support/players', { name: 'Nobody' })).json()
    assert.equal(none.escalate, true)
    const diagnosis = await (await app.post('/api/support/diagnose', { playerId: 7, playedWithin: 'today' })).json()
    assert.deepEqual(diagnosis.messages, [diagnosis.message])
    const account = await (await app.post('/api/support/account-check', { playerId: 7, riotId: 'Nobody#KR9' })).json()
    assert.equal(account.escalate, true)
    assert.equal(account.messages.length, 1)
  } finally {
    app.close()
  }
})

test('relay 경로: 줄바꿈이 있는 글은 받고 다른 제어문자는 거절한다', async () => {
  const sent: string[] = []
  const relay = { send: (_s: string, _f: string, text: string) => void sent.push(text) }
  const app = await start({ hourlyLimitPerIp: 60, relay } as never)
  try {
    const base = { session: 'session-abc123', from: 'bot' }
    assert.equal((await app.post('/api/support/relay', { ...base, text: '첫 줄\n둘째 줄\n\n셋째 줄' })).status, 202)
    assert.equal((await app.post('/api/support/relay', { ...base, text: '나쁜\u0000글' })).status, 400)
    assert.deepEqual(sent, ['첫 줄\n둘째 줄\n\n셋째 줄'])
  } finally {
    app.close()
  }
})

test('디스코드: 실패 이유 코드와 메시지를 로그에 남긴다', async () => {
  const errors: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => void errors.push(args)
  try {
    const { fetchImpl } = fakeDiscord(() => Response.json({ code: 220003, message: 'Webhooks can only create threads in forum channels' }, { status: 400 }))
    const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
    relay.send('session-abc123', 'user', '안녕')
    await flush()
  } finally {
    console.error = original
  }
  assert.match(String(errors[0][1]), /400 code=220003 Webhooks can only create threads/)
})

test('디스코드: 계정 정보는 스레드 첫 메시지와 제목에만 넣는다', async () => {
  const { calls, fetchImpl } = fakeDiscord()
  const relay = discordRelay('https://discord.example/api/webhooks/1/secret', fetchImpl)
  const account = { id: 42, nickname: '짱아깨비#KR2', email: 'jjang@example.com' }
  relay.send('session-abc123', 'user', '솔랭 알림이 안와요', account)
  relay.send('session-abc123', 'user', '두번째', account)
  await flush()
  assert.equal(calls[0].body.thread_name, '솔랭 알림이 안와요 · 짱아깨비#KR2')
  assert.match(String(calls[0].body.content), /^문의자: 짱아깨비#KR2 \(회원 #42\)\n이메일: jjang@example.com/)
  assert.doesNotMatch(String(calls[0].body.thread_name), /@/)
  assert.match(String(calls[0].body.content), /솔랭 알림이 안와요$/)
  assert.equal(calls[1].body.content, '두번째')
})

test('relay 경로: 계정 정보는 검증해서 넘기고 잘못된 값은 버린다', async () => {
  const sent: unknown[] = []
  const relay = { send: (_s: string, _f: string, _t: string, account: unknown) => void sent.push(account) }
  const app = await start({ hourlyLimitPerIp: 60, relay } as never)
  try {
    const base = { session: 'session-abc123', from: 'user', text: '안녕' }
    await app.post('/api/support/relay', { ...base, account: { id: 7, nickname: 'Faker#KR1', email: 'faker@example.com' } })
    await app.post('/api/support/relay', { ...base, account: { id: 8, nickname: 'Chovy#KR1', email: '이메일아님' } })
    await app.post('/api/support/relay', { ...base, account: { id: -1, nickname: 'x' } })
    await app.post('/api/support/relay', { ...base, account: { id: 7, nickname: 'a'.repeat(41) } })
    await app.post('/api/support/relay', base)
    assert.deepEqual(sent, [{ id: 7, nickname: 'Faker#KR1', email: 'faker@example.com' }, { id: 8, nickname: 'Chovy#KR1', email: null }, null, null, null])
  } finally {
    app.close()
  }
})


test('날짜 진단: 시작 알림이 SENT 면 서버는 제대로 기록·발송한 것이다(설정 쪽 점검)', () => {
  const result = diagnoseDay(dayFacts({ games: [liveDay], deliveries: [{ eventType: 'START', status: 'SENT', total: 9 }, { eventType: 'END', status: 'SENT', total: 9 }] }))
  assert.equal(result.verdict, 'recorded')
  assert.match(result.message, /시작" 알림도 보냈어요/)
})

test('날짜 진단: 종료 알림만 있으면 스트리머 모드다', () => {
  const result = diagnoseDay(dayFacts({ games: [liveDay], deliveries: [{ eventType: 'END', status: 'SENT', total: 9 }] }))
  assert.equal(result.verdict, 'streamer_likely')
  assert.equal(result.escalate, false)
})

test('날짜 진단: 시작 알림이 방해 금지에 걸렸거나 실패했으면 스트리머 모드로 보지 않는다', () => {
  const quiet = diagnoseDay(dayFacts({ games: [liveDay], deliveries: [{ eventType: 'START', status: 'SKIPPED_QUIET', total: 3 }, { eventType: 'END', status: 'SENT', total: 3 }] }))
  assert.equal(quiet.verdict, 'quiet_hours')
  const failed = diagnoseDay(dayFacts({ games: [liveDay], deliveries: [{ eventType: 'START', status: 'FAILED', total: 1 }, { eventType: 'END', status: 'SENT', total: 3 }] }))
  assert.equal(failed.verdict, 'push_failed')
  assert.equal(failed.escalate, true)
})

test('날짜 진단: 게임이 끝나고 한참 뒤에 기록됐고 발송 기록이 없으면 서버의 감지 지연이다(스트리머 모드가 아니다)', () => {
  const result = diagnoseDay(dayFacts({ games: [lateDay, { gameId: '3', delayMinutes: 9000 }] }))
  assert.equal(result.verdict, 'late_detected')
  assert.equal(result.escalate, true)
})

test('날짜 진단: 실시간으로 기록됐는데 발송 기록이 없으면 확인이 필요하다', () => {
  const result = diagnoseDay(dayFacts({ games: [liveDay] }))
  assert.equal(result.verdict, 'no_delivery')
  assert.equal(result.escalate, true)
})

test('날짜 진단: 그날 기록이 없으면 no_record, 활성 계정이 없으면 no_account', () => {
  assert.equal(diagnoseDay(dayFacts()).verdict, 'no_record')
  assert.equal(diagnoseDay(dayFacts({ accounts: [{ ...account, enabled: false }] })).verdict, 'no_account')
})

test('날짜 진단: 고객 답변에 본명·계정 ID·내부 ID 가 들어가지 않는다', () => {
  const cases = [
    dayFacts({ games: [liveDay], deliveries: [{ eventType: 'START', status: 'SENT', total: 1 }] }),
    dayFacts({ games: [liveDay], deliveries: [{ eventType: 'END', status: 'SENT', total: 1 }] }),
    dayFacts({ games: [lateDay] }),
    dayFacts(),
  ]
  for (const facts of cases) {
    const { message } = diagnoseDay(facts)
    assert.ok(!message.includes('Hide on bush') && !message.includes('#KR1') && !message.includes('game_id'), message)
  }
})

test('validDate: 형식·실제 날짜·범위를 본다', () => {
  const now = Date.UTC(2026, 11, 29, 3)
  assert.equal(validDate('2026-12-28', now), '2026-12-28')
  assert.equal(validDate('2026-12-29', now), '2026-12-29')
  assert.equal(validDate('2026-12-31', now), null)
  assert.equal(validDate('2026-02-30', now), null)
  assert.equal(validDate('2026-12-8', now), null)
  assert.equal(validDate('2026-10-01', now), null)
  assert.equal(validDate(20261228, now), null)
})

test('/diagnose 날짜 방식: 날짜·계정 서버로 진단하고 잘못된 입력은 400 이다', async () => {
  const app = await start({ db: fakeDb, hourlyLimitPerIp: 100 })
  const today = new Date().toISOString().slice(0, 10)
  try {
    const call = (body: object) => app.post('/api/support/diagnose', { playerId: 7, ...body })
    // 고정 날짜는 범위(60일)를 벗어날 수 있어, 서버가 날짜를 받는 경로는 가짜 DB 가 오늘 날짜에 답하도록 확인한다.
    const none = await (await call({ date: today })).json()
    assert.equal(none.verdict, 'no_record')
    assert.deepEqual(none.messages, [none.message])
    assert.equal((await call({ date: today, platform: 'KR' })).status, 200)
    assert.equal((await call({ date: 'yesterday' })).status, 400)
    assert.equal((await call({ date: '2099-01-01' })).status, 400)
    assert.equal((await call({ date: today, platform: 'kr; DROP' })).status, 400)
    assert.equal((await app.post('/api/support/diagnose', { playerId: 999, date: today })).status, 404)
    // 기존 방식도 그대로 동작한다
    assert.equal((await call({ playedWithin: 'today' })).status, 200)
    assert.equal((await call({})).status, 400)
  } finally {
    app.close()
  }
})

test('players 경로: 선수 번호 목록으로 계정까지 한 번에 받고 잘못된 목록은 막는다', async () => {
  const app = await start({ hourlyLimitPerIp: 60, db: fakeDb } as never)
  try {
    const ok = await (await app.post('/api/support/players', { ids: [7, 7, 99] })).json()
    assert.equal(ok.players.length, 1)
    assert.equal(ok.players[0].accounts[0].platform, 'KR')
    for (const ids of [[], ['x'], [0], [-1], [1.5], Array.from({ length: 31 }, (_, i) => i + 1)]) {
      assert.equal((await app.post('/api/support/players', { ids })).status, 400, JSON.stringify(ids))
    }
    assert.equal((await app.post('/api/support/players', {})).status, 400)
  } finally {
    app.close()
  }
})

