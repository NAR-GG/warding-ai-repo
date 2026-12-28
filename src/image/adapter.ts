import type { Ratio } from './ratio.ts'

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

export type ReferencePhoto = { data: Buffer; mime: string }

export type ImageRequest = { prompt: string; ratio: Ratio; photo?: ReferencePhoto }

export type GenerationInfo = { finishReason?: string; hasText: boolean }

export type GeneratedImage = { data: Buffer; mime: string; info?: GenerationInfo }

export type ImageAdapter = {
  name: string
  generate(request: ImageRequest): Promise<GeneratedImage>
}
