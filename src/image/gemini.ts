import { GoogleGenAI } from '@google/genai'
import type { ImageAdapter } from './adapter.ts'
import type { Ratio } from './ratio.ts'

const ORIENTATION: Record<Ratio, string> = {
  '3:4': 'Tall vertical portrait poster, 3:4, one single scene, not two stacked images.',
  '3:2': 'Horizontal landscape image, 3:2, one single scene.',
  '21:9': 'Ultra-wide horizontal banner, 21:9, one single scene.',
}

export function geminiAdapter(
  model = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image',
): ImageAdapter {
  return {
    name: 'gemini',
    async generate({ prompt, ratio, photo }) {
      const apiKey = process.env.GEMINI_API_KEY
      if (!apiKey) throw new Error('GEMINI_API_KEY 환경변수가 없습니다')
      const response = await new GoogleGenAI({ apiKey }).models.generateContent({
        model,
        contents: [
          ...(photo ? [{ inlineData: { data: photo.data.toString('base64'), mimeType: photo.mime } }] : []),
          { text: `${ORIENTATION[ratio]} ${prompt}` },
        ],
        config: { imageConfig: { aspectRatio: ratio } },
      })
      const candidate = response.candidates?.[0]
      const parts = candidate?.content?.parts ?? []
      const info = { finishReason: candidate?.finishReason, hasText: parts.some((p) => typeof p.text === 'string' && p.text.trim() !== '') }
      const part = parts.find((p) => p.inlineData?.data)
      if (!part?.inlineData?.data) throw new Error(`gemini 응답에 이미지가 없습니다 (finishReason=${info.finishReason ?? 'none'}, text=${info.hasText})`)
      return {
        data: Buffer.from(part.inlineData.data, 'base64'),
        mime: part.inlineData.mimeType ?? 'image/png',
        info,
      }
    },
  }
}
