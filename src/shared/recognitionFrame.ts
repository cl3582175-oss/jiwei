import { z } from 'zod'

/** An OCR owner's input-page receipt. This binds the produced text to the
 * original page; it never verifies the model's text, regions or reading order. */
export const RecognitionInputFrameSchema = z
  .strictObject({
    version: z.literal(1),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    page: z.number().int().positive().max(100000),
    renderer: z.enum(['electron-native-image-v1', 'pdfjs-page-v1']),
    raster: z.strictObject({
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      width: z.number().int().positive().max(16384),
      height: z.number().int().positive().max(16384)
    })
  })
  .refine((frame) => frame.renderer !== 'electron-native-image-v1' || frame.page === 1)

export function readRecognitionInputFrame(raw: string | null | undefined, sourceHash: string, page: number) {
  if (!raw || raw.length > 8192) return null
  try {
    const frame = RecognitionInputFrameSchema.safeParse(JSON.parse(raw))
    return frame.success && frame.data.sourceHash === sourceHash && frame.data.page === page ? frame.data : null
  } catch {
    return null
  }
}
