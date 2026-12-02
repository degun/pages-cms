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
// - A file that needs no resizing or rotation and would not get smaller is kept as it is;
//   only its metadata is removed (losslessly, see metadata.ts).
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type * as SharpModule from 'sharp'
import { stripMetadata } from './metadata'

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
    // A rotation flag can only be applied by re-encoding. Camera data and GPS (EXIF) must go,
    // but can be removed without touching the pixels.
    const needsRotation = (meta.orientation ?? 1) !== 1
    const hasExif = Boolean(meta.exif)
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
      // Re-encoding only pays when it is required or makes the file smaller. Otherwise keep the
      // original, without its metadata when it has any.
      // JPEGs keep a rotation flag losslessly (see metadata.ts); other formats are rotated by re-encoding.
      const isJpeg = format === 'jpg' || format === 'jpeg'
      if (!needsResize && (!needsRotation || isJpeg) && output.data.byteLength >= inputBytes) {
        if (!hasExif && !needsRotation) return null
        const original = typeof input === 'string' ? new Uint8Array(await readFile(input)) : input
        const stripped = stripMetadata(original, format, meta.orientation ?? 1)
        if (stripped)
          return { bytes: stripped, width: originalWidth, height: originalHeight, originalWidth, originalHeight }
        // WebP/AVIF with EXIF: the re-encoded file, even if larger.
      }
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
