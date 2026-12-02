// Reads an image's pixel size from the start of the file, without decoding it.
// Covers the formats Cloudflare resizes: JPEG, PNG, GIF, WebP, AVIF and HEIC.

export interface Dimensions {
  width: number
  height: number
}

/** Cloudflare Image Transformations refuse anything larger. */
export const MAX_IMAGE_AREA = 100_000_000
export const MAX_IMAGE_SIDE = 50_000

/** Bytes to read from a stored file: enough to reach a JPEG's frame header past large EXIF/ICC blocks. */
export const HEADER_BYTES = 512 * 1024

function ascii(bytes: Uint8Array, start: number, length: number) {
  return String.fromCharCode(...bytes.subarray(start, start + length))
}

function u16be(b: Uint8Array, i: number) {
  return (b[i] << 8) | b[i + 1]
}

function u32be(b: Uint8Array, i: number) {
  return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]
}

function jpeg(b: Uint8Array): Dimensions | null {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    if (marker === 0xff) {
      i++ // fill byte
      continue
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2
      continue
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isFrame) return { height: u16be(b, i + 5), width: u16be(b, i + 7) }
    i += 2 + u16be(b, i + 2)
  }
  return null
}

function webp(b: Uint8Array): Dimensions | null {
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8 ' && b.length >= 30)
    return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff }
  if (chunk === 'VP8L' && b.length >= 25)
    return {
      width: 1 + (((b[22] & 0x3f) << 8) | b[21]),
      height: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)),
    }
  if (chunk === 'VP8X' && b.length >= 30)
    return {
      width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
      height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
    }
  return null
}

/** AVIF/HEIC: the largest `ispe` (image spatial extent) box is the full image; tiles have their own. */
function isobmff(b: Uint8Array): Dimensions | null {
  let best: Dimensions | null = null
  for (let i = 4; i + 16 <= b.length; i++) {
    if (b[i] === 0x69 && b[i + 1] === 0x73 && b[i + 2] === 0x70 && b[i + 3] === 0x65) {
      const found = { width: u32be(b, i + 8), height: u32be(b, i + 12) }
      if (!best || found.width * found.height > best.width * best.height) best = found
    }
  }
  return best
}

export function imageDimensions(bytes: Uint8Array): Dimensions | null {
  const b = bytes
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG')
    return { width: u32be(b, 16), height: u32be(b, 20) }
  if (b.length >= 10 && ascii(b, 0, 4) === 'GIF8')
    return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) return jpeg(b)
  if (b.length >= 16 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return webp(b)
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') return isobmff(b)
  return null
}

/** A message for an image Cloudflare cannot resize, or null when it is fine (or not an image we can read). */
export function oversizedImageMessage(name: string, bytes: Uint8Array) {
  const size = imageDimensions(bytes)
  if (!size) return null
  const area = size.width * size.height
  if (area <= MAX_IMAGE_AREA && size.width <= MAX_IMAGE_SIDE && size.height <= MAX_IMAGE_SIDE) return null
  // "exceeds" makes Pages CMS show this message to the editor instead of a generic error.
  return (
    `${name} is ${size.width}×${size.height} pixels (${Math.round(area / 1e6)} MP), which exceeds ` +
    `the 100 MP that Cloudflare can resize. Scale it down (for example to 8000 pixels on the long side) and upload it again.`
  )
}
