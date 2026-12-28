import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { MAX_IMAGE_BYTES, type ImageAdapter } from './image/adapter.ts'
import { mockAdapter } from './image/mock.ts'

type Options = { adapter?: ImageAdapter; hourlyLimitPerIp?: number; maxConcurrent?: number; dailyGenerationsPerIp?: number }

// 호출마다 출력이 달라지는 mock 을 래퍼 어댑터들이 공유한다
const shared = mockAdapter()

async function start({ adapter = mockAdapter(), hourlyLimitPerIp = 5, maxConcurrent = 3, dailyGenerationsPerIp = 100 }: Options = {}) {
  const server = createApp({ adapter, allowedOrigin: 'http://localhost:3100', hourlyLimitPerIp, dailyLimit: 100, dailyGenerationsPerIp, maxConcurrent })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (body: unknown) =>
    fetch(`${base}/api/ad-drafts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { base, post, close: () => server.close() }
}

type Polled = { status: string; image?: string; revisions?: number; maxRevisions?: number }

async function poll(base: string, id: string) {
  let body: Polled = { status: 'pending' }
  for (let i = 0; i < 40 && body.status === 'pending'; i++) {
    body = (await (await fetch(`${base}/api/ad-drafts/${id}`)).json()) as Polled
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return body
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const valid = { style: 'y2k', product: 'popup', texts: { headline: 'HAPPY DEFT DAY', date: '1996.10.23' }, photo: PNG }

test('생성 요청 후 폴링하면 완성 이미지와 수정 횟수가 온다', async () => {
  const app = await start()
  try {
    const created = await app.post(valid)
    assert.equal(created.status, 202)
    const { id } = (await created.json()) as { id: string }
    const body = await poll(app.base, id)
    assert.equal(body.status, 'done')
    assert.match(body.image ?? '', /^data:image\/svg\+xml;base64,/)
    assert.equal(body.revisions, 0)
    assert.equal(body.maxRevisions, 3)
  } finally {
    app.close()
  }
})

test('잘못된 입력은 400이다', async () => {
  const app = await start()
  try {
    const bads = [
      {},
      { ...valid, style: 'gold' },
      { ...valid, style: 'toString' },
      { ...valid, product: 'poster' },
      { ...valid, photo: undefined },
      { ...valid, texts: undefined },
    ]
    for (const bad of bads) assert.equal((await app.post(bad)).status, 400, JSON.stringify(bad))
  } finally {
    app.close()
  }
})

test('IP별 시간당 한도를 넘으면 429이다', async () => {
  const app = await start({ hourlyLimitPerIp: 2 })
  try {
    assert.equal((await app.post(valid)).status, 202)
    assert.equal((await app.post(valid)).status, 202)
    assert.equal((await app.post(valid)).status, 429)
  } finally {
    app.close()
  }
})

test('동시 생성 상한을 넘으면 503이고 끝나면 다시 받는다', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slow: ImageAdapter = {
    name: 'slow',
    async generate(request) {
      await gate
      return shared.generate(request)
    },
  }
  const app = await start({ adapter: slow, maxConcurrent: 1 })
  try {
    const first = await app.post(valid)
    assert.equal(first.status, 202)
    assert.equal((await app.post(valid)).status, 503)
    release()
    await poll(app.base, ((await first.json()) as { id: string }).id)
    assert.equal((await app.post(valid)).status, 202)
  } finally {
    release()
    app.close()
  }
})

test('너무 큰 생성 이미지는 실패로 처리한다', async () => {
  const huge: ImageAdapter = {
    name: 'huge',
    async generate() {
      return { data: Buffer.alloc(MAX_IMAGE_BYTES + 1), mime: 'image/png' }
    },
  }
  const app = await start({ adapter: huge })
  const silence = console.error
  console.error = () => undefined
  try {
    const { id } = (await (await app.post(valid)).json()) as { id: string }
    assert.equal((await poll(app.base, id)).status, 'failed')
  } finally {
    console.error = silence
    app.close()
  }
})

test('포스터 모드는 사진과 문구를 어댑터에 넘긴다', async () => {
  let seen: Parameters<ImageAdapter['generate']>[0] | undefined
  const spy: ImageAdapter = {
    name: 'spy',
    async generate(request) {
      seen = request
      return shared.generate(request)
    },
  }
  const app = await start({ adapter: spy })
  try {
    const created = await app.post(valid)
    assert.equal(created.status, 202)
    await poll(app.base, ((await created.json()) as { id: string }).id)
    assert.ok(seen?.photo && seen.photo.mime === 'image/png' && seen.photo.data.length > 0)
    assert.match(seen?.prompt ?? '', /headline \(largest\): "HAPPY DEFT DAY"/)
  } finally {
    app.close()
  }
})

test('포스터 입력이 잘못되면 400이다', async () => {
  const app = await start()
  try {
    const bads = [
      { ...valid, texts: { headline: '' }, photo: PNG },
      { ...valid, texts: { headline: 'say "hi"' }, photo: PNG },
      { ...valid, texts: { headline: 'a'.repeat(41) }, photo: PNG },
      { ...valid, texts: { headline: 'HI', date: 5 }, photo: PNG },
      { ...valid, texts: { headline: 'HI' }, photo: 'data:text/html;base64,AAAA' },
      { ...valid, texts: { headline: 'HI' }, photo: 'data:image/png;base64,' + Buffer.from('<html>not an image</html>').toString('base64') },
      { ...valid, texts: { headline: 'HI' }, photo: 'data:image/png;base64,' + 'A'.repeat(6_000_000) },
    ]
    for (const bad of bads) assert.ok([400, 413].includes((await app.post(bad)).status), JSON.stringify(bad).slice(0, 80))
  } finally {
    app.close()
  }
})

test('없는 job 은 404이고 CORS 헤더가 붙는다', async () => {
  const app = await start()
  try {
    const response = await fetch(`${app.base}/api/ad-drafts/none`)
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:3100')
  } finally {
    app.close()
  }
})

test('수정 요청은 이전 결과를 어댑터에 넘기고 3번까지만 받는다', async () => {
  const seen: Parameters<ImageAdapter['generate']>[0][] = []
  const spy: ImageAdapter = {
    name: 'spy',
    async generate(request) {
      seen.push(request)
      return shared.generate(request)
    },
  }
  const app = await start({ adapter: spy, hourlyLimitPerIp: 20 })
  const revise = (id: string, body: unknown) =>
    fetch(`${app.base}/api/ad-drafts/${id}/revisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const originalId = ((await (await app.post(valid)).json()) as { id: string }).id
    let id = originalId
    await poll(app.base, id)
    for (let count = 1; count <= 3; count++) {
      const response = await revise(id, { instruction: '제목을 더 크게' })
      assert.equal(response.status, 202)
      id = ((await response.json()) as { id: string }).id
      const body = await poll(app.base, id)
      assert.equal(body.status, 'done')
      assert.equal(body.revisions, count)
    }
    assert.equal(seen.length, 4)
    assert.match(seen[3].prompt, /"제목을 더 크게"/)
    assert.equal(seen[3].photo?.mime, 'image/svg+xml')
    const fourth = await revise(id, { instruction: '한 번 더' })
    assert.equal(fourth.status, 409)
    assert.deepEqual(await fourth.json(), { error: 'revision_limit' })
    const fromOriginal = await revise(originalId, { instruction: '원본에서 다시' })
    assert.equal(fromOriginal.status, 409)
    assert.deepEqual(await fromOriginal.json(), { error: 'revision_limit' })
  } finally {
    app.close()
  }
})

test('수정 요청이 잘못되면 400, 없는 작업은 404이고 실패한 수정은 횟수를 쓰지 않는다', async () => {
  const app = await start({ hourlyLimitPerIp: 20 })
  const revise = (id: string, body: unknown) =>
    fetch(`${app.base}/api/ad-drafts/${id}/revisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    assert.equal((await revise('none', { instruction: 'x' })).status, 404)
    const { id } = (await (await app.post(valid)).json()) as { id: string }
    await poll(app.base, id)
    for (const bad of [{}, { instruction: '' }, { instruction: 'say "hi"' }, { instruction: 'a'.repeat(101) }, { instruction: 5 }]) {
      assert.equal((await revise(id, bad)).status, 400, JSON.stringify(bad))
    }
    const first = await revise(id, { instruction: '배경을 더 어둡게' })
    assert.equal(first.status, 202)
    assert.equal((await poll(app.base, ((await first.json()) as { id: string }).id)).revisions, 1)
    const branch = await revise(id, { instruction: '다시' })
    assert.equal(branch.status, 202)
    assert.equal((await poll(app.base, ((await branch.json()) as { id: string }).id)).revisions, 2)
  } finally {
    app.close()
  }
})

test('같은 포스터의 수정이 처리 중이면 새 수정은 409 busy이다', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  const slowRevision: ImageAdapter = {
    name: 'slow-revision',
    async generate(request) {
      if (++calls > 1) await gate
      return shared.generate(request)
    },
  }
  const app = await start({ adapter: slowRevision, hourlyLimitPerIp: 20 })
  const revise = (id: string) =>
    fetch(`${app.base}/api/ad-drafts/${id}/revisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction: '수정' }) })
  try {
    const { id } = (await (await app.post(valid)).json()) as { id: string }
    await poll(app.base, id)
    assert.equal((await revise(id)).status, 202)
    const second = await revise(id)
    assert.equal(second.status, 409)
    assert.deepEqual(await second.json(), { error: 'busy' })
  } finally {
    release()
    app.close()
  }
})

test('프록시를 믿을 때만 X-Forwarded-For 마지막 값으로 IP 한도를 센다', async () => {
  const run = async (trustProxy: boolean) => {
    const server = createApp({ adapter: mockAdapter(), allowedOrigin: 'http://localhost:3100', hourlyLimitPerIp: 1, dailyLimit: 100, dailyGenerationsPerIp: 100, maxConcurrent: 5, trustProxy })
    await new Promise<void>((resolve) => server.listen(0, resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const post = async (ip: string) =>
      (await fetch(`${base}/api/ad-drafts`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `9.9.9.9, ${ip}` }, body: JSON.stringify(valid) })).status
    const statuses = [await post('1.1.1.1'), await post('2.2.2.2'), await post('1.1.1.1')]
    server.close()
    return statuses
  }
  assert.deepEqual(await run(true), [202, 202, 429])
  assert.deepEqual(await run(false), [202, 429, 429])
})

test('원본이 먼저 밀려나도 남은 수정 결과에서 계속 수정할 수 있다', async () => {
  const app = await start({ hourlyLimitPerIp: 100, maxConcurrent: 5 })
  const revise = (id: string) =>
    fetch(`${app.base}/api/ad-drafts/${id}/revisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction: '수정' }) })
  try {
    const original = ((await (await app.post(valid)).json()) as { id: string }).id
    await poll(app.base, original)
    for (let i = 0; i < 19; i++) await poll(app.base, ((await (await app.post(valid)).json()) as { id: string }).id)
    const revised = ((await (await revise(original)).json()) as { id: string }).id
    assert.equal((await poll(app.base, revised)).revisions, 1)
    assert.equal((await fetch(`${app.base}/api/ad-drafts/${original}`)).status, 404)
    assert.equal((await revise(revised)).status, 202)
  } finally {
    app.close()
  }
})

test('IP당 하루 한 장: 두 번째 생성은 daily_limit 429 이고 수정은 계속 된다', async () => {
  const app = await start({ dailyGenerationsPerIp: 1 })
  try {
    const first = await app.post(valid)
    assert.equal(first.status, 202)
    const { id } = (await first.json()) as { id: string }
    const second = await app.post(valid)
    assert.equal(second.status, 429)
    assert.deepEqual(await second.json(), { error: 'daily_limit' })
    assert.equal((await poll(app.base, id)).status, 'done')
    const revised = await fetch(`${app.base}/api/ad-drafts/${id}/revisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: '제목을 더 크게' }),
    })
    assert.equal(revised.status, 202)
  } finally {
    app.close()
  }
})

test('생성이 실패하면 하루 한 장 횟수를 돌려준다', async () => {
  let calls = 0
  const adapter: ImageAdapter = {
    name: 'flaky',
    async generate(input) {
      calls++
      if (calls === 1) throw new Error('boom')
      return shared.generate(input)
    },
  }
  const app = await start({ adapter, dailyGenerationsPerIp: 1 })
  try {
    const first = (await (await app.post(valid)).json()) as { id: string }
    assert.equal((await poll(app.base, first.id)).status, 'failed')
    assert.equal((await app.post(valid)).status, 202)
  } finally {
    app.close()
  }
})

test('수정 결과가 입력 이미지와 같으면 failed 이고 수정 횟수를 쓰지 않으며 해시만 로그에 남긴다', async () => {
  const same = Buffer.from('same-image-bytes')
  let calls = 0
  const echo: ImageAdapter = {
    name: 'echo',
    async generate(request) {
      calls++
      if (calls === 1) return { data: same, mime: 'image/png' }
      if (calls === 2) return { data: request.photo!.data, mime: 'image/png', info: { finishReason: 'STOP', hasText: true } }
      return { data: Buffer.from('changed-image-bytes'), mime: 'image/png', info: { finishReason: 'STOP', hasText: false } }
    },
  }
  const app = await start({ adapter: echo, hourlyLimitPerIp: 20 })
  const revise = (id: string) =>
    fetch(`${app.base}/api/ad-drafts/${id}/revisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction: '제목을 더 크게' }) })
  const logs: string[] = []
  const log = console.log
  const silence = console.error
  console.log = (...args: unknown[]) => void logs.push(args.join(' '))
  console.error = () => undefined
  try {
    const { id } = (await (await app.post(valid)).json()) as { id: string }
    assert.equal((await poll(app.base, id)).status, 'done')
    const unchanged = await revise(id)
    assert.equal(unchanged.status, 202)
    assert.equal((await poll(app.base, ((await unchanged.json()) as { id: string }).id)).status, 'failed')
    const line = logs.find((entry) => entry.includes('unchanged=true')) ?? ''
    const hash = createHash('sha256').update(same).digest('hex')
    assert.ok(line.includes(`in=${hash}`) && line.includes(`out=${hash}`), line)
    assert.ok(line.includes('finishReason=STOP') && line.includes('text=true'), line)
    assert.ok(!line.includes('same-image-bytes') && !line.includes(same.toString('base64')), line)
    const retried = await revise(id)
    assert.equal(retried.status, 202)
    const done = await poll(app.base, ((await retried.json()) as { id: string }).id)
    assert.equal(done.status, 'done')
    assert.equal(done.revisions, 1)
  } finally {
    console.log = log
    console.error = silence
    app.close()
  }
})
