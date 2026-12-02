// Copies a site's media folder into the bucket, for moving a site to R2.
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… npx tsx plugins/r2-media/upload-folder.ts <folder> <prefix> [--skip dir,dir]
// Files already in the bucket are left alone; dotfiles other than folder markers are skipped.
// Images go through the upload optimizer first (optimize.ts), as if an editor had uploaded them.
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { createR2Client } from './r2'
import { contentType } from './storage'
import { optimizeImage } from './optimize'

const [folder, prefix, flag, skipList] = process.argv.slice(2)
if (!folder || !prefix) throw new Error('Usage: upload-folder.ts <folder> <prefix> [--skip dir,dir]')
const skip = new Set(flag === '--skip' && skipList ? skipList.split(',') : [])
const accessKeyId = process.env.R2_ACCESS_KEY_ID
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
if (!accessKeyId || !secretAccessKey) throw new Error('Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY')

const client = createR2Client({
  accountId: '413fd446f7d915d88d628dc78f489a24',
  bucket: 'velaj-cdn',
  accessKeyId,
  secretAccessKey,
})

const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && (!entry.name.startsWith('.') || entry.name === '.gitkeep'))
  .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter((path) => !skip.has(path.split('/')[0]))

let uploaded = 0
let existing = 0
let next = 0
let before = 0
let after = 0
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (next < files.length) {
      const path = files[next++]
      const original = new Uint8Array(await readFile(join(folder, path)))
      const optimized = await optimizeImage(original, path.slice(path.lastIndexOf('.') + 1))
      before += original.length
      after += (optimized?.bytes ?? original).length
      const etag = await client.put(
        `${prefix}/${path}`,
        optimized?.bytes ?? original,
        {
          'content-type': contentType(path) ?? 'application/octet-stream',
          'cache-control': 'public, max-age=14400',
        },
        { ifNoneMatch: '*' },
      )
      if (etag === null) existing++
      else uploaded++
    }
  }),
)
const MB = (n: number) => (n / 1048576).toFixed(1)
console.log(`${files.length} files (${MB(before)} → ${MB(after)} MB): ${uploaded} uploaded, ${existing} already there`)
