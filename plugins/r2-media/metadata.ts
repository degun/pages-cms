// Removes camera data, GPS and editing notes from JPEG and PNG files without re-encoding
// the image: the pixels stay byte for byte identical. Colour profiles are kept.

/** JPEG segments dropped: APP1 (EXIF, XMP), APP13 (IPTC/Photoshop), COM (comments). */
const JPEG_DROP = new Set([0xe1, 0xed, 0xfe])
/** PNG chunks dropped: EXIF, text (also carries XMP) and timestamp. */
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

/**
 * An EXIF block holding only the orientation tag: browsers and Cloudflare turn the image
 * upright from it, so a rotated photo needs no re-encoding.
 */
function orientationExif(orientation: number) {
  // APP1 marker, length 34, "Exif\0\0", big-endian TIFF header, one IFD entry: 0x0112 SHORT = orientation.
  return new Uint8Array([
    0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ])
}

function stripJpeg(b: Uint8Array, orientation: number): Uint8Array | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  const keep: Uint8Array[] = [b.subarray(0, 2)]
  let insertedOrientation = orientation === 1
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    if (marker === 0xff) {
      i++
      continue
    }
    // Start of scan: compressed image data follows to the end; copy it untouched.
    if (marker === 0xda) {
      keep.push(b.subarray(i))
      break
    }
    const length = (b[i + 2] << 8) | b[i + 3]
    const end = i + 2 + length
    if (end > b.length) return null
    if (!JPEG_DROP.has(marker)) keep.push(b.subarray(i, end))
    // Right after JFIF (APP0), or first, as EXIF would have been.
    if (!insertedOrientation && marker !== 0xe0) {
      keep.splice(keep.length - (JPEG_DROP.has(marker) ? 0 : 1), 0, orientationExif(orientation))
      insertedOrientation = true
    }
    i = end
  }
  return join(keep)
}

function stripPng(b: Uint8Array): Uint8Array | null {
  if (b.length < 8 || b[0] !== 0x89 || b[1] !== 0x50) return null
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const keep: Uint8Array[] = [b.subarray(0, 8)]
  let i = 8
  while (i + 12 <= b.length) {
    const length = view.getUint32(i)
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7])
    const end = i + 12 + length
    if (end > b.length) return null
    if (!PNG_DROP.has(type)) keep.push(b.subarray(i, end))
    i = end
    if (type === 'IEND') break
  }
  return join(keep)
}

function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * The file without metadata, or null for formats this cannot handle or files it cannot parse.
 * A JPEG keeps its orientation (1-8) in a minimal EXIF block; PNG orientation is not kept.
 */
export function stripMetadata(bytes: Uint8Array, format: string, orientation = 1): Uint8Array | null {
  if (format === 'jpg' || format === 'jpeg') return stripJpeg(bytes, Math.min(8, Math.max(1, orientation)))
  if (format === 'png' && orientation === 1) return stripPng(bytes)
  return null
}
