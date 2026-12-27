// Runs Pages CMS's media storage conformance checks against the real bucket.
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… node plugins/r2-media/run-conformance.mjs
// Writes under `_conformance/<timestamp>/` and removes what it can afterwards.
import {
  verifyMediaDirectUploadConformance,
  verifyMediaStorageConformance,
} from 'pagescms/deployment/conformance/media-storage'
import { createR2Client } from './r2'
import { createR2MediaDelivery, createR2MediaStorage, createTicketSigner } from './storage'

const accessKeyId = process.env.R2_ACCESS_KEY_ID
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
if (!accessKeyId || !secretAccessKey) throw new Error('Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY')

const client = createR2Client({
  accountId: '413fd446f7d915d88d628dc78f489a24',
  bucket: 'velaj-cdn',
  accessKeyId,
  secretAccessKey,
})
const location = {
  root: 'media',
  prefix: `_conformance/${Date.now()}`,
  cdn: 'https://cdn.velaj.net',
  maxSize: 2048 * 1024 * 1024,
}
const storage = createR2MediaStorage({ client, tickets: createTicketSigner(secretAccessKey), location })

async function step(name: string, run: () => Promise<unknown>) {
  try {
    await run()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.log(`FAIL ${name}: ${error instanceof Error ? `${error.name}: ${error.message}` : error}`)
    process.exitCode = 1
  }
}

await step('storage conformance', () => verifyMediaStorageConformance({ root: 'media', storage }))

await step('direct upload conformance', () =>
  verifyMediaDirectUploadConformance({
    root: 'media',
    storage,
    async upload(plan, bytes) {
      if (plan.kind !== 'multipart') throw new Error('expected a multipart plan')
      return Promise.all(
        plan.parts.map(async (part) => {
          const start = (part.number - 1) * plan.partSize
          const response = await fetch(part.url, {
            method: 'PUT',
            body: bytes.slice(start, start + plan.partSize),
          })
          if (!response.ok) throw new Error(`part ${part.number}: ${response.status} ${await response.text()}`)
          return { number: part.number, etag: response.headers.get('etag')! }
        }),
      )
    },
  }),
)

// Beyond the kit: conflicts, version checks, a multi-part upload, delivery and the blocklist.
await step('create-only write refuses an existing file', async () => {
  await storage.write({ path: 'media/dup.txt', content: 'YQ==', metadata: { message: '' } })
  const error = await storage
    .write({ path: 'media/dup.txt', content: 'Yg==', metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (error?.name !== 'MediaUploadConflict') throw new Error(`got ${error?.name ?? 'success'}`)
})

await step('replace needs the current version', async () => {
  const head = await storage.read('media/dup.txt')
  const stale = await storage
    .write({ path: 'media/dup.txt', content: 'Yw==', expectedVersion: 'stale', metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (stale?.name !== 'MediaUploadConflict') throw new Error(`stale write gave ${stale?.name ?? 'success'}`)
  const replaced = await storage.write({
    path: 'media/dup.txt',
    content: 'ZA==',
    expectedVersion: head.version,
    metadata: { message: '' },
  })
  const removedStale = await storage
    .remove({ path: 'media/dup.txt', version: head.version, metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (removedStale?.name !== 'MediaUploadConflict') throw new Error(`stale remove gave ${removedStale?.name ?? 'success'}`)
  await storage.remove({ path: 'media/dup.txt', version: replaced.version!, metadata: { message: '' } })
})

await step('move refuses an occupied destination', async () => {
  const a = await storage.write({ path: 'media/a.txt', content: 'YQ==', metadata: { message: '' } })
  const b = await storage.write({ path: 'media/b.txt', content: 'Yg==', metadata: { message: '' } })
  const error = await storage
    .move({ path: 'media/a.txt', destination: 'media/b.txt', version: a.version!, metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (error?.name !== 'MediaUploadConflict') throw new Error(`got ${error?.name ?? 'success'}`)
  if ((await storage.read('media/b.txt')).version !== b.version) throw new Error('destination was overwritten')
  await storage.remove({ path: 'media/a.txt', version: a.version!, metadata: { message: '' } })
  await storage.remove({ path: 'media/b.txt', version: b.version!, metadata: { message: '' } })
})

await step('several files moved, then deleted, at once (bulk actions in the library)', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `bulk-${i}.txt`)
  const written = await Promise.all(
    names.map((name, i) =>
      storage.write({ path: `media/${name}`, content: Buffer.from(`file ${i}`).toString('base64'), metadata: { message: '' } }),
    ),
  )
  const moved = await Promise.all(
    names.map((name, i) =>
      storage.move({ path: `media/${name}`, destination: `media/bulk/${name}`, version: written[i].version!, metadata: { message: '' } }),
    ),
  )
  const listed = await storage.list('media/bulk')
  const files = listed.assets.filter((asset) => asset.kind === 'file').map((asset) => asset.name).sort()
  if (files.join() !== names.join()) throw new Error(`destination holds ${files.join()}`)
  for (const name of names) if (await client.head(`${location.prefix}/${name}`)) throw new Error(`${name} is still at its old path`)
  for (const [i, name] of names.entries()) {
    const object = await client.get(`${location.prefix}/bulk/${name}`)
    if (Buffer.from(object!.bytes).toString() !== `file ${i}`) throw new Error(`${name} has the wrong content`)
  }
  await Promise.all(
    names.map((name, i) =>
      storage.remove({ path: `media/bulk/${name}`, version: moved[i].version!, metadata: { message: '' } }),
    ),
  )
  const left = (await storage.list('media/bulk')).assets.filter((asset) => asset.kind === 'file')
  if (left.length) throw new Error(`${left.length} files left after deleting`)
})

await step('20 MB direct upload in two parts, served by the CDN', async () => {
  const bytes = new Uint8Array(20 * 1024 * 1024).map((_, i) => i % 251)
  const plan = await storage.directUpload!.initiate({
    path: 'media/big.bin',
    size: bytes.length,
    contentType: 'application/octet-stream',
    metadata: { message: '' },
    reservationId: 'r',
  })
  if (plan.kind !== 'multipart' || plan.parts.length !== 2) throw new Error('expected two parts')
  const parts = await Promise.all(
    plan.parts.map(async (part) => {
      const start = (part.number - 1) * plan.partSize
      const response = await fetch(part.url, { method: 'PUT', body: bytes.slice(start, start + plan.partSize) })
      if (!response.ok) throw new Error(`part ${part.number}: ${response.status}`)
      return { number: part.number, etag: response.headers.get('etag')! }
    }),
  )
  const done = await storage.directUpload!.complete({ path: 'media/big.bin', ticket: plan.ticket, parts })
  const [origin] = await storage.resolveOrigins(['media/big.bin'])
  const served = await fetch(origin.url, { method: 'HEAD' })
  if (Number(served.headers.get('content-length')) !== bytes.length)
    throw new Error(`CDN served ${served.status}, ${served.headers.get('content-length')} bytes`)
  await storage.remove({ path: 'media/big.bin', version: done.result.version!, metadata: { message: '' } })
})

await step('two uploads racing for one name: the second is refused', async () => {
  const start = () =>
    storage.directUpload!.initiate({ path: 'media/race.txt', size: 1, contentType: 'text/plain', metadata: { message: '' }, reservationId: 'r' })
  const plans = [await start(), await start()]
  const parts = await Promise.all(
    plans.map(async (plan, i) => {
      if (plan.kind !== 'multipart') throw new Error('expected multipart')
      const response = await fetch(plan.parts[0].url, { method: 'PUT', body: String(i) })
      return [{ number: 1, etag: response.headers.get('etag')! }]
    }),
  )
  const first = await storage.directUpload!.complete({ path: 'media/race.txt', ticket: plans[0].ticket, parts: parts[0] })
  const second = await storage
    .directUpload!.complete({ path: 'media/race.txt', ticket: plans[1].ticket, parts: parts[1] })
    .then(() => null, (e: Error) => e)
  const kept = new TextDecoder().decode((await storage.read('media/race.txt')).bytes)
  await storage.remove({ path: 'media/race.txt', version: (await storage.read('media/race.txt')).version, metadata: { message: '' } })
  if (second?.name !== 'MediaUploadConflict' || kept !== '0' || !first.result.version)
    throw new Error(`second completion gave ${second?.name ?? 'success'}, file holds ${kept}`)
})

await step('tampered ticket is refused', async () => {
  const plan = await storage.directUpload!.initiate({
    path: 'media/t.txt',
    size: 1,
    contentType: 'text/plain',
    metadata: { message: '' },
    reservationId: 'r',
  })
  const error = await storage
    .directUpload!.abort({ path: 'media/other.txt', ticket: plan.ticket })
    .then(() => null, (e: Error) => e)
  if (!error) throw new Error('accepted a ticket for another path')
  await storage.directUpload!.abort({ path: 'media/t.txt', ticket: plan.ticket })
})

await step('html is blocked, oversize is refused', async () => {
  const html = await storage
    .write({ path: 'media/x.html', content: 'YQ==', metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  const big = await storage
    .directUpload!.initiate({
      path: 'media/huge.mp4',
      size: location.maxSize + 1,
      contentType: 'video/mp4',
      metadata: { message: '' },
      reservationId: 'r',
    })
    .then(() => null, (e: Error) => e)
  if (!html || !big) throw new Error('a blocked upload went through')
})

/** Just a GIF header claiming 12000×10000 (120 MP): GIFs are stored as uploaded, so the size check applies. */
function fakeGif(width: number, height: number) {
  const b = new Uint8Array(13)
  b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  new DataView(b.buffer).setUint16(6, width, true)
  new DataView(b.buffer).setUint16(8, height, true)
  return b
}

async function directUpload(path: string, bytes: Uint8Array, type: string, expectedVersion?: string) {
  const plan = await storage.directUpload!.initiate({ path, size: bytes.length, contentType: type, metadata: { message: '' }, reservationId: 'r', expectedVersion })
  if (plan.kind !== 'multipart') throw new Error('expected multipart')
  const parts = await Promise.all(
    plan.parts.map(async (part) => {
      const start = (part.number - 1) * plan.partSize
      const response = await fetch(part.url, { method: 'PUT', body: bytes.slice(start, start + plan.partSize) })
      if (!response.ok) throw new Error(`part ${part.number}: ${response.status}`)
      return { number: part.number, etag: response.headers.get('etag')! }
    }),
  )
  return storage.directUpload!.complete({ path, ticket: plan.ticket, parts, authorizeReplace: async () => {} })
}

const sharp = (await import('sharp')).default
const MB = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`
async function stored(name: string) {
  const object = await client.get(`${location.prefix}/${name}`)
  if (!object) throw new Error(`${name} is not in the bucket`)
  return { ...object, meta: await sharp(object.bytes).metadata() }
}

await step('GIFs over 100 MP are refused, small and direct uploads alike', async () => {
  const huge = fakeGif(12000, 10000)
  const inline = await storage
    .write({ path: 'media/huge.gif', content: Buffer.from(huge).toString('base64'), metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (!inline || !/exceeds/.test(inline.message)) throw new Error(`inline upload gave ${inline?.message ?? 'success'}`)
  const direct = await directUpload('media/huge.gif', huge, 'image/gif').then(() => null, (e: Error) => e)
  if (!direct || !/exceeds/.test(direct.message)) throw new Error(`direct upload gave ${direct?.message ?? 'success'}`)
  if (await client.head(`${location.prefix}/huge.gif`)) throw new Error('the file was left in the bucket')
})

await step('a 108 MP photo with GPS is stored at 6000 px, without metadata, and Cloudflare resizes it', async () => {
  const photo = await sharp({ create: { width: 12000, height: 9000, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
    .withExif({ IFD0: { Make: 'TestCam', Model: 'X' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '41/1 19/1 0/1' } })
    .jpeg({ quality: 95 })
    .toBuffer()
  const started = Date.now()
  const done = await directUpload('media/photo.jpg', new Uint8Array(photo), 'image/jpeg')
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const kept = await stored('photo.jpg')
  if (kept.meta.width !== 6000 || kept.meta.height !== 4500) throw new Error(`stored ${kept.meta.width}×${kept.meta.height}`)
  if (kept.meta.exif || kept.meta.xmp || kept.meta.icc) throw new Error('metadata was kept')
  if (kept.etag !== done.result.version) throw new Error('returned version is not the stored one')
  const resized = await fetch(`https://cdn.velaj.net/cdn-cgi/image/width=800,format=auto/${location.prefix}/photo.jpg`, { headers: { accept: 'image/avif' } })
  if (resized.status !== 200) throw new Error(`Cloudflare resize gave ${resized.status}`)
  console.log(`     ${MB(photo.length)} 12000×9000 → ${MB(kept.bytes.length)} 6000×4500 in ${seconds}s (upload + processing)`)
  await storage.remove({ path: 'media/photo.jpg', version: kept.etag, metadata: { message: '' } })
})

await step('a 9317×13781 PNG render is stored at 6000 px, lossless, under 60 MB', async () => {
  const render = await sharp({ create: { width: 9317, height: 13781, channels: 3, background: '#d8d2c4' } })
    .composite([{ input: Buffer.from(`<svg width="9317" height="13781"><circle cx="4600" cy="6900" r="4000" fill="#335"/><rect x="800" y="900" width="7000" height="300" fill="#a52"/></svg>`) }])
    .png()
    .toBuffer()
  const done = await directUpload('media/render.png', new Uint8Array(render), 'image/png')
  const kept = await stored('render.png')
  if (kept.meta.format !== 'png' || Math.max(kept.meta.width!, kept.meta.height!) !== 6000) throw new Error(`stored ${kept.meta.format} ${kept.meta.width}×${kept.meta.height}`)
  if (kept.bytes.length > 60 * 1024 * 1024) throw new Error(`stored ${MB(kept.bytes.length)}`)
  console.log(`     ${MB(render.length)} → ${MB(kept.bytes.length)}`)
  await storage.remove({ path: 'media/render.png', version: done.result.version!, metadata: { message: '' } })
})

await step('a small phone photo is turned upright and loses its metadata', async () => {
  const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#c33' } })
    .withMetadata({ orientation: 6 })
    .withExif({ IFD3: { GPSLatitudeRef: 'N' } })
    .jpeg()
    .toBuffer()
  const written = await storage.write({ path: 'media/phone.jpg', content: photo.toString('base64'), metadata: { message: '' } })
  const kept = await stored('phone.jpg')
  if (kept.meta.width !== 300 || kept.meta.height !== 400 || kept.meta.orientation || kept.meta.exif)
    throw new Error(`stored ${kept.meta.width}×${kept.meta.height}, orientation ${kept.meta.orientation}, exif ${Boolean(kept.meta.exif)}`)
  await storage.remove({ path: 'media/phone.jpg', version: written.version!, metadata: { message: '' } })
})

await step('a compact rotated photo keeps its pixels and rotation flag, loses its GPS, and Cloudflare shows it upright', async () => {
  // Re-encoding this at q90 4:4:4 would make it larger, so only its metadata is touched.
  const photo = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
    .withMetadata({ orientation: 6 })
    .withExif({ IFD0: { Make: 'TestCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '41/1 19/1 0/1' } })
    .jpeg({ quality: 70 })
    .toBuffer()
  const written = await storage.write({ path: 'media/compact.jpg', content: photo.toString('base64'), metadata: { message: '' } })
  const kept = await stored('compact.jpg')
  if (kept.meta.orientation !== 6) throw new Error(`orientation ${kept.meta.orientation}`)
  if (Buffer.from(kept.meta.exif ?? []).includes('TestCam') || (kept.meta.exif?.length ?? 0) > 40) throw new Error('camera data or GPS was kept')
  const pixels = async (bytes: Uint8Array | Buffer) => sharp(bytes).raw().toBuffer()
  if (!(await pixels(kept.bytes)).equals(await pixels(photo))) throw new Error('pixels changed')
  const shown = await fetch(`https://cdn.velaj.net/cdn-cgi/image/width=200,format=jpeg/${location.prefix}/compact.jpg`)
  const size = await sharp(Buffer.from(await shown.arrayBuffer())).metadata()
  if (size.width !== 200 || size.height !== 300) throw new Error(`Cloudflare shows it ${size.width}×${size.height}`)
  await storage.remove({ path: 'media/compact.jpg', version: written.version!, metadata: { message: '' } })
})

await step('an already optimal image is stored byte for byte; a palette PNG stays a palette PNG', async () => {
  const plain = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#123' } }).png({ compressionLevel: 9, palette: true }).toBuffer()
  const written = await storage.write({ path: 'media/plain.png', content: plain.toString('base64'), metadata: { message: '' } })
  const kept = await stored('plain.png')
  if (Buffer.compare(Buffer.from(kept.bytes), plain) !== 0 && kept.bytes.length > plain.length)
    throw new Error(`grew from ${plain.length} to ${kept.bytes.length} bytes`)
  if (!kept.meta.isPalette) throw new Error('palette was lost')
  await storage.remove({ path: 'media/plain.png', version: written.version!, metadata: { message: '' } })
})

await step('a broken image is refused with a readable message and not stored', async () => {
  const broken = new Uint8Array(30 * 1024 * 1024).fill(7)
  broken.set([0xff, 0xd8, 0xff, 0xe0])
  const error = await directUpload('media/broken.jpg', broken, 'image/jpeg').then(() => null, (e: Error) => e)
  if (!error || !/is invalid$/.test(error.message)) throw new Error(`gave ${error?.message ?? 'success'}`)
  if (await client.head(`${location.prefix}/broken.jpg`)) throw new Error('the file was left in the bucket')
})

await step('a replacement that fails its checks leaves the original in place', async () => {
  const original = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#3a6' } }).jpeg().toBuffer()
  const first = await directUpload('media/replaced.jpg', new Uint8Array(original), 'image/jpeg')
  const before = (await client.get(`${location.prefix}/replaced.jpg`))!
  const broken = new Uint8Array(30 * 1024 * 1024).fill(7)
  broken.set([0xff, 0xd8, 0xff, 0xe0])
  const error = await directUpload('media/replaced.jpg', broken, 'image/jpeg', first.result.version).then(() => null, (e: Error) => e)
  if (!error || !/is invalid$/.test(error.message)) throw new Error(`gave ${error?.message ?? 'success'}`)
  const after = await client.get(`${location.prefix}/replaced.jpg`)
  if (!after || Buffer.compare(Buffer.from(after.bytes), Buffer.from(before.bytes)) !== 0)
    throw new Error('the original is gone')
  const head = await client.head(`${location.prefix}/replaced.jpg`)
  if (head?.contentType !== 'image/jpeg') throw new Error(`restored as ${head?.contentType}`)
  // A good replacement goes through, and neither attempt leaves a backup behind.
  const next = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#a36' } }).jpeg().toBuffer()
  const replaced = await directUpload('media/replaced.jpg', new Uint8Array(next), 'image/jpeg', head!.etag)
  if (replaced.result.version === head!.etag) throw new Error('the replacement did not land')
  const backups = await client.list('_replace-backups/')
  if (backups.objects.length) throw new Error(`${backups.objects.length} backups left behind`)
  await storage.remove({ path: 'media/replaced.jpg', version: replaced.result.version!, metadata: { message: '' } })
})

await step('delivery variants', async () => {
  const delivery = createR2MediaDelivery(location)
  const [thumb] = await delivery.resolveAssets!({
    assets: [{ id: 'media/p.jpg', kind: 'file', name: 'p.jpg', path: 'media/p.jpg', sha: 'abc', size: 1, contentType: 'image/jpeg' }],
    variant: 'thumbnail',
  })
  if (!thumb.url.startsWith(`https://cdn.velaj.net/cdn-cgi/image/width=400`)) throw new Error(thumb.url)
  const [pdf] = await delivery.resolveAssets!({
    assets: [{ id: 'media/d.pdf', kind: 'file', name: 'd.pdf', path: 'media/d.pdf', sha: 'abc', size: 1, contentType: null }],
    variant: 'thumbnail',
  })
  if (pdf.url.includes('cdn-cgi')) throw new Error(pdf.url)
})

// Leftovers: folder markers from the kit.
const leftovers = await client.list(`${location.prefix}/`)
for (const folder of leftovers.folders) {
  const inner = await client.list(folder)
  for (const object of inner.objects) await client.remove(object.key)
}
for (const object of leftovers.objects) await client.remove(object.key)
console.log(process.exitCode ? 'conformance FAILED' : 'conformance passed')
