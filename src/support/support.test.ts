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
import { diagnose, type GameFact, type SoloRankFacts } from './diagnose.ts'
import { mockEmbedder } from './embed.ts'
import { collectChunks, indexDocs } from './index-docs.ts'
import { memoryStore, qdrantStore } from './vectorstore.ts'

const account = { riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true, checkedMinutesAgo: 3 }

function facts(partial: Partial<SoloRankFacts> = {}): SoloRankFacts {
  return { playerName: 'Faker', accounts: [account], games: [], startSent: 0, endSent: 0, ...partial }
}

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
    assert.equal(await indexDocs(dir, embedder, store), 2)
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
  const dir = await docsDir({ 'a.md': '# 솔랭 알림\n\n솔랭 알림 안내' })
  try {
    const embedder = mockEmbedder()
    const store = memoryStore()
    await indexDocs(dir, embedder, store)
    const never = async () => assert.fail('호출되면 안 됩니다')
    assert.deepEqual(await answerQuestion('zzz qqq', { embedder, store, generate: never, minScore: 0.9 }), { found: false })
    const unsure = async () => NOT_FOUND
    assert.deepEqual(await answerQuestion('솔랭 알림', { embedder, store, generate: unsure, minScore: 0.1 }), { found: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('빈 문서 폴더는 색인하지 않는다', async () => {
  const dir = await docsDir({})
  try {
    await assert.rejects(() => indexDocs(dir, mockEmbedder(), memoryStore()))
    assert.deepEqual(await collectChunks(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('qdrant 저장소는 컬렉션을 만들고 점을 넣고 검색한다', async () => {
  const calls: { method: string; url: string; body: unknown }[] = []
  const fake = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString()
      calls.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ result: req.url?.endsWith('/search') ? [{ score: 0.9, payload: { source: 'a', heading: 'h', text: 't' } }] : true }))
    })
  })
  await new Promise<void>((resolve) => fake.listen(0, resolve))
  try {
    const store = qdrantStore(`http://127.0.0.1:${(fake.address() as AddressInfo).port}`, 'docs', 'k')
    await store.reset(3)
    await store.upsert([{ id: 0, vector: [1, 0, 0], payload: { source: 'a', heading: 'h', text: 't' } }])
    const hits = await store.search([1, 0, 0], 2)
    assert.deepEqual(hits, [{ score: 0.9, payload: { source: 'a', heading: 'h', text: 't' } }])
    assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
      'DELETE /collections/docs',
      'PUT /collections/docs',
      'PUT /collections/docs/points?wait=true',
      'POST /collections/docs/points/search',
    ])
    assert.deepEqual(calls[1].body, { vectors: { size: 3, distance: 'Cosine' } })
  } finally {
    fake.close()
  }
})

const fakeDb: SupportDb = {
  async searchPlayers(name) {
    return name === 'Faker' ? [{ id: 7, name: 'Faker', accounts: [{ riotId: 'Hide on bush#KR1', platform: 'KR', enabled: true }] }] : []
  },
  async soloRankFacts(playerId) {
    return playerId === 7 ? facts({ games: [late, late] }) : null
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
  await store.reset(128)
  const [vector] = await embedder.embed(['솔랭 알림 안내'], 'document')
  await store.upsert([{ id: 0, vector, payload: { source: 'a', heading: '솔랭 알림', text: '솔랭 알림 안내' } }])
  const app = await start({
    hourlyLimitPerIp: 100,
    answer: { embedder, store, generate: async () => '설정에서 켜세요', minScore: 0.1 },
  })
  try {
    const ok = await (await app.post('/api/support/ask', { question: '솔랭 알림' })).json()
    assert.deepEqual(ok, { found: true, answer: '설정에서 켜세요', sources: ['솔랭 알림'] })
    assert.equal((await app.post('/api/support/ask', { question: 'a'.repeat(301) })).status, 400)
    assert.equal((await app.post('/api/support/ask', {})).status, 400)
  } finally {
    app.close()
  }
})
