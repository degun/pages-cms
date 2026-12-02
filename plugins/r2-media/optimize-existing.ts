// Runs images already in the bucket through the upload optimizer (optimize.ts) and replaces
// them in place: same key, so sites and content need no change.
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… npx tsx plugins/r2-media/optimize-existing.ts <prefix> [--dry-run]
// A file changed by someone else meanwhile is skipped (conditional write on its version).
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createR2Client } from './r2'
import { contentType } from './storage'
import { OPTIMIZABLE, optimizeImage } from './optimize'

const [prefix, flag] = process.argv.slice(2)
if (!prefix) throw new Error('Usage: optimize-existing.ts <prefix> [--dry-run]')
const dryRun = flag === '--dry-run'
const accessKeyId = process.env.R2_ACCESS_KEY_ID
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
if (!accessKeyId || !secretAccessKey) throw new Error('Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY')
const client = createR2Client({ accountId: '413fd446f7d915d88d628dc78f489a24', bucket: 'velaj-cdn', accessKeyId, secretAccessKey })

async function walk(folder: string): Promise<{ key: string; etag: string; size: number }[]> {
  const { objects, folders } = await client.list(folder)
  return [...objects, ...(await Promise.all(folders.map(walk))).flat()]
}

const extension = (key: string) => key.slice(key.lastIndexOf('.') + 1).toLowerCase()
const images = (await walk(`${prefix.replace(/\/$/, '')}/`)).filter((o) => OPTIMIZABLE.has(extension(o.key)))
const folder = await mkdtemp(join(tmpdir(), 'r2-optimize-'))
const MB = (n: number) => (n / 1048576).toFixed(1)
let before = 0
let after = 0
let replaced = 0
let kept = 0
let skipped = 0
try {
  for (const image of images) {
    const file = join(folder, 'image')
    const etag = await client.download(image.key, file)
    const result = await optimizeImage(file, extension(image.key)).catch((error: Error) => {
      console.log(`unreadable, left as is: ${image.key} (${error.message})`)
      return undefined
    })
    before += image.size
    if (!result) {
      after += image.size
      if (result === null) kept++
      continue
    }
    after += result.bytes.length
    const resized = result.width !== result.originalWidth ? `, ${result.originalWidth}×${result.originalHeight} → ${result.width}×${result.height}` : ''
    console.log(`${image.key}: ${MB(image.size)} → ${MB(result.bytes.length)} MB${resized}`)
    if (dryRun) continue
    const stored = await client.put(
      image.key,
      result.bytes,
      { 'content-type': contentType(image.key) ?? 'application/octet-stream', 'cache-control': 'public, max-age=14400' },
      { ifMatch: etag },
    )
    if (stored === null) {
      skipped++
      console.log(`  changed meanwhile, skipped`)
    } else replaced++
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
console.log(
  `${images.length} images, ${MB(before)} → ${MB(after)} MB: ${dryRun ? 'would replace' : 'replaced'} ${dryRun ? images.length - kept : replaced}, ` +
    `kept ${kept} as they were${skipped ? `, ${skipped} skipped` : ''}`,
)
