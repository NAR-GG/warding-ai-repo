export const RATIOS = ['3:2', '3:4', '21:9'] as const

export type Ratio = (typeof RATIOS)[number]

export function dimensions(ratio: Ratio, longSide = 1024) {
  const [w, h] = ratio.split(':').map(Number)
  const scale = longSide / Math.max(w, h)
  const snap = (value: number) => Math.round((value * scale) / 16) * 16
  return { width: snap(w), height: snap(h) }
}
