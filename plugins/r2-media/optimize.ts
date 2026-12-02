// Prepares uploaded images for the web before they are stored. The stored file is what
// the sites use; editors keep their own originals.
//
// - At most 6000 px on the long side: over twice the widest size any site serves (2560 px),
//   so nothing visible is lost, and always within Cloudflare's resizing limits.
// - Rotation from EXIF applied, colour converted to sRGB, metadata (GPS, camera) removed.
// - Same format and file name, encoded at high quality: JPEG q90 4:4:4, PNG lossless,
//   WebP q90, AVIF q70. Cloudflare still converts to AVIF/WebP for visitors, so encoder
//   settings favour speed on the shared server: mozjpeg and maximum PNG compression were
//   6x slower for files 10-15% smaller, which visitors never download.
// - A file that needed none of this is kept byte for byte.
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type * as SharpModule from 'sharp'

export const MAX_SIDE = 6000
/** Cloudflare refuses source files larger than about 70 MB; stay well below. */
const MAX_OUTPUT_BYTES = 60 * 1024 * 1024
/** Large enough for any real photo or render; guards against decompression bombs. */
const MAX_INPUT_PIXELS = 1_000_000_000

export const OPTIMIZABLE = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif'])

type Sharp = typeof SharpModule.default
let sharpModule: Sharp | null = null

/**
 * Loaded at runtime from node_modules: the production build bundles everything else,
 * and sharp's native binary cannot be bundled.
 */
function sharp(): Sharp {
  if (!sharpModule) {
    const load = createRequire(import.meta.url)
    const name = 'sharp'
    sharpModule = load(name) as Sharp
    sharpModule.cache(false)
    // The server is shared with other apps: two threads, one image at a time (see queue).
    sharpModule.concurrency(2)
  }
  return sharpModule
}

/** One image at a time keeps memory predictable under the container's limit. */
let queue: Promise<unknown> = Promise.resolve()
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

export class ImageReadError extends Error {}

export interface OptimizedImage {
  bytes: Uint8Array
  width: number
  height: number
  originalWidth: number
  originalHeight: number
}

/**
 * Returns the web-ready file, or null when the original should be stored as it is
 * (not an image we handle, animated, or already optimal).
 * `input` is a file path (large direct uploads) or the bytes (small uploads).
 */
export function optimizeImage(input: string | Uint8Array, extension: string): Promise<OptimizedImage | null> {
  const format = extension.toLowerCase()
  if (!OPTIMIZABLE.has(format)) return Promise.resolve(null)
  return serialize(async () => {
    const source = typeof input === 'string' ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    const options = { limitInputPixels: MAX_INPUT_PIXELS, sequentialRead: true, failOn: 'error' as const }
    let meta: SharpModule.Metadata
    try {
      meta = await sharp()(source, options).metadata()
    } catch (error) {
      throw new ImageReadError(error instanceof Error ? error.message : String(error))
    }
    if ((meta.pages ?? 1) > 1) return null // animated: leave untouched

    const rotated = (meta.orientation ?? 1) >= 5
    const originalWidth = (rotated ? meta.height : meta.width) ?? 0
    const originalHeight = (rotated ? meta.width : meta.height) ?? 0
    const hasMetadata = Boolean(meta.exif || meta.xmp || meta.iptc || meta.icc || (meta.orientation ?? 1) !== 1)
    const inputBytes = typeof input === 'string' ? (await stat(input)).size : input.byteLength

    let side = MAX_SIDE
    for (;;) {
      const needsResize = Math.max(originalWidth, originalHeight) > side
      let pipeline = sharp()(source, options)
        .rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .toColourspace('srgb')
      if (format === 'jpg' || format === 'jpeg')
        pipeline = pipeline.jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
      else if (format === 'png')
        pipeline = pipeline.png({ compressionLevel: 6, adaptiveFiltering: false, palette: Boolean(meta.isPalette) })
      else if (format === 'webp') pipeline = pipeline.webp({ quality: 90, effort: 5 })
      else pipeline = pipeline.avif({ quality: 70, effort: 4 })

      let output: { data: Buffer; info: SharpModule.OutputInfo }
      try {
        output = await pipeline.toBuffer({ resolveWithObject: true })
      } catch (error) {
        throw new ImageReadError(error instanceof Error ? error.message : String(error))
      }
      // A lossless PNG of a detailed render can still be too large for Cloudflare: go smaller.
      if (output.data.byteLength > MAX_OUTPUT_BYTES && side > 3000) {
        side = Math.round(side * 0.8)
        continue
      }
      // Nothing to fix and no smaller: keep the original bytes.
      if (!needsResize && !hasMetadata && output.data.byteLength >= inputBytes) return null
      return {
        bytes: new Uint8Array(output.data.buffer, output.data.byteOffset, output.data.byteLength),
        width: output.info.width,
        height: output.info.height,
        originalWidth,
        originalHeight,
      }
    }
  })
}
