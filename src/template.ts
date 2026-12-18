import { PRODUCTS, type Product } from './products.ts'
import type { Kind } from './prompts.ts'

export type ImageLayer = {
  type: 'image'
  role: 'background' | 'cutout'
  src: string | null
  x: number
  y: number
  width: number
  height: number
}

export type TextLayer = {
  type: 'text'
  role: 'headline' | 'subcopy'
  text: string
  x: number
  y: number
  width: number
  fontSize: number
  fontFamily: string
  fill: string
  align: 'left' | 'center' | 'right'
}

export type Layer = ImageLayer | TextLayer

export type AdTemplate = {
  kind: Kind
  product: Product
  width: number
  height: number
  layers: Layer[]
}

type Copy = { headline: string; subcopy: string }

const COPY: Record<Kind, (name: string, years: number) => Copy> = {
  birthday: (name) => ({
    headline: `${name}님, 생일 축하해요!`,
    subcopy: '함께한 모든 순간이 빛났어요',
  }),
  victory: (name) => ({
    headline: `${name}님, 우승을 축하합니다!`,
    subcopy: '최고의 순간을 함께했습니다',
  }),
  debut: (name, years) => ({
    headline: `${name}님, 데뷔 ${years}주년!`,
    subcopy: '앞으로도 계속 응원할게요',
  }),
}

type Box = { x: number; y: number; width: number; height: number }

type Layout = {
  cutout: Box
  headline: { x: number; y: number; width: number; fontSize: number; align: 'left' | 'center' }
  subcopy: { x: number; y: number; width: number; fontSize: number; align: 'left' | 'center' }
}

const LAYOUTS: Record<Product, Layout> = {
  popup: {
    cutout: { x: 190, y: 420, width: 700, height: 700 },
    headline: { x: 40, y: 180, width: 1000, fontSize: 88, align: 'center' },
    subcopy: { x: 40, y: 1240, width: 1000, fontSize: 52, align: 'center' },
  },
  splash: {
    cutout: { x: 640, y: 100, width: 400, height: 580 },
    headline: { x: 40, y: 200, width: 560, fontSize: 64, align: 'left' },
    subcopy: { x: 40, y: 500, width: 560, fontSize: 36, align: 'left' },
  },
  banner: {
    cutout: { x: 640, y: 20, width: 280, height: 260 },
    headline: { x: 40, y: 80, width: 560, fontSize: 44, align: 'left' },
    subcopy: { x: 40, y: 210, width: 560, fontSize: 26, align: 'left' },
  },
}

export type TemplateInput = {
  kind: Kind
  product: Product
  fill: string
  name: string
  years?: number
  background: string
}

export function buildTemplate({ kind, product, fill, name, years = 1, background }: TemplateInput): AdTemplate {
  const { width, height } = PRODUCTS[product]
  const layout = LAYOUTS[product]
  const copy = COPY[kind](name, years)
  const text = { fontFamily: 'Pretendard', fill } as const
  return {
    kind,
    product,
    width,
    height,
    layers: [
      { type: 'image', role: 'background', src: background, x: 0, y: 0, width, height },
      { type: 'image', role: 'cutout', src: null, ...layout.cutout },
      { type: 'text', role: 'headline', text: copy.headline, ...layout.headline, ...text },
      { type: 'text', role: 'subcopy', text: copy.subcopy, ...layout.subcopy, ...text },
    ],
  }
}
