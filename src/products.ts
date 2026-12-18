export const PRODUCTS = {
  banner: { width: 960, height: 300, ratio: '21:9' },
  popup: { width: 1080, height: 1440, ratio: '3:4' },
  splash: { width: 1080, height: 720, ratio: '3:2' },
} as const

export type Product = keyof typeof PRODUCTS
