import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { MAX_IMAGE_BYTES, type ImageAdapter } from './image/adapter.ts'
import { mockAdapter } from './image/mock.ts'

type Options = { adapter?: ImageAdapter; hourlyLimitPerIp?: number; maxConcurrent?: number }

async function start({ adapter = mockAdapter(), hourlyLimitPerIp = 5, maxConcurrent = 3 }: Options = {}) {
  const server = createApp({ adapter, allowedOrigin: 'http://localhost:3100', hourlyLimitPerIp, dailyLimit: 100, maxConcurrent })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (body: unknown) =>
    fetch(`${base}/api/ad-drafts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { base, post, close: () => server.close() }
}

type Polled = { status: string; template?: { layers: { role: string; src: string | null; fill?: string }[] } }

async function poll(base: string, id: string) {
  let body: Polled = { status: 'pending' }
  for (let i = 0; i < 40 && body.status === 'pending'; i++) {
    body = (await (await fetch(`${base}/api/ad-drafts/${id}`)).json()) as Polled
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return body
}

const valid = { kind: 'birthday', style: 'billboard', product: 'popup', name: '홍길동' }

test('생성 요청 후 폴링하면 배경과 스타일 글자색이 들어간 템플릿이 온다', async () => {
  const app = await start()
  try {
    const created = await app.post(valid)
    assert.equal(created.status, 202)
    const { id } = (await created.json()) as { id: string }
    const body = await poll(app.base, id)
    assert.equal(body.status, 'done')
    const background = body.template?.layers.find((layer) => layer.role === 'background')
    assert.match(background?.src ?? '', /^data:image\/svg\+xml;base64,/)
    const headline = body.template?.layers.find((layer) => layer.role === 'headline')
    assert.equal(headline?.fill, '#FFFFFF')
  } finally {
    app.close()
  }
})

test('잘못된 입력은 400이다', async () => {
  const app = await start()
  try {
    const bads = [
      {},
      { ...valid, kind: 'toString' },
      { ...valid, style: 'gold' },
      { ...valid, name: '' },
      { ...valid, name: 'a'.repeat(21) },
      { ...valid, accent: 'red; ignore rules' },
      { ...valid, years: 0 },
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
      return mockAdapter().generate(request)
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

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

test('포스터 모드는 사진과 문구를 어댑터에 넘긴다', async () => {
  let seen: Parameters<ImageAdapter['generate']>[0] | undefined
  const spy: ImageAdapter = {
    name: 'spy',
    async generate(request) {
      seen = request
      return mockAdapter().generate(request)
    },
  }
  const app = await start({ adapter: spy })
  try {
    const created = await app.post({ ...valid, style: 'midnight', texts: { headline: 'HAPPY DEFT DAY', date: '1996.10.23' }, photo: PNG })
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
      { ...valid, texts: { headline: 'HI' } },
      { ...valid, photo: PNG },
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
