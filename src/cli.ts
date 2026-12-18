import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { parseArgs } from 'node:util'
import { MAX_IMAGE_BYTES } from './image/adapter.ts'
import { geminiAdapter } from './image/gemini.ts'
import { PRODUCTS, type Product } from './products.ts'
import { STYLES, buildPrompt, type Style } from './prompts.ts'
import { buildTemplate } from './template.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    product: { type: 'string', default: 'popup' },
    accent: { type: 'string' },
    name: { type: 'string', default: '선수' },
    years: { type: 'string', default: '1' },
    out: { type: 'string', default: 'out' },
    photo: { type: 'string' },
    headline: { type: 'string' },
    date: { type: 'string' },
    note: { type: 'string' },
  },
})

const [style] = positionals
const usage = `사용법: pnpm gen <${Object.keys(STYLES).join('|')}> [--product ${Object.keys(PRODUCTS).join('|')}] [--accent 색] [--name 이름] [--years 숫자] [--photo 사진경로 --headline 제목 [--date 날짜] [--note 문구]]`

if (!Object.hasOwn(STYLES, style) || !Object.hasOwn(PRODUCTS, values.product)) {
  console.error(usage)
  process.exit(1)
}

const product = values.product as Product
const definition = STYLES[style as Style]
const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }
const ratio = PRODUCTS[product].ratio
const photoMime = values.photo ? MIME[extname(values.photo).toLowerCase()] : undefined
if (values.photo && (!photoMime || !values.headline)) {
  console.error('--photo 는 jpg/png/webp 이고 --headline 이 함께 필요합니다')
  process.exit(1)
}
const prompt = buildPrompt(style as Style, {
  ratio,
  accent: values.accent,
  poster: values.photo ? { headline: values.headline!, date: values.date, note: values.note } : undefined,
})
console.log(`프롬프트: ${prompt}\n`)

try {
  const adapter = geminiAdapter()
  const started = Date.now()
  const photo = values.photo && photoMime ? { data: await readFile(values.photo), mime: photoMime } : undefined
  const image = await adapter.generate({ prompt, ratio, photo })
  if (image.data.length > MAX_IMAGE_BYTES) throw new Error('이미지가 너무 큽니다')
  const extension = image.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
  const base = `${values.out}/${style}-${product}-${Date.now()}`
  await mkdir(values.out, { recursive: true })
  await writeFile(`${base}.${extension}`, image.data)
  const template = buildTemplate({
    kind: definition.kind,
    product,
    fill: definition.fill,
    name: values.name,
    years: Number(values.years),
    background: `${base}.${extension}`,
  })
  await writeFile(`${base}.template.json`, JSON.stringify(template, null, 2))
  console.log(`${adapter.name}: ${base}.${extension} (${((Date.now() - started) / 1000).toFixed(1)}초)`)
} catch (error) {
  console.error(`실패 - ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
