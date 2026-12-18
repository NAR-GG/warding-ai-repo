import type { ImageAdapter } from './adapter.ts'
import { dimensions } from './ratio.ts'

export function mockAdapter(): ImageAdapter {
  let calls = 0
  return {
    name: 'mock',
    async generate({ ratio }) {
      const { width, height } = dimensions(ratio)
      const svg = `<!--${++calls}--><svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b1464"/><stop offset="1" stop-color="#c2185b"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${width * 0.2}" cy="${height * 0.25}" r="${height * 0.12}" fill="#ffffff" fill-opacity="0.18"/><circle cx="${width * 0.8}" cy="${height * 0.75}" r="${height * 0.18}" fill="#ffd54f" fill-opacity="0.25"/></svg>`
      return { data: Buffer.from(svg), mime: 'image/svg+xml' }
    },
  }
}
