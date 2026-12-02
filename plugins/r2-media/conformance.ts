// Runs Pages CMS's media storage conformance checks against the real bucket.
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… npx tsx plugins/r2-media/conformance.ts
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
  maxSize: 64 * 1024 * 1024,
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

/** Just a PNG header claiming 12000×10000 (120 MP): enough for the size check, no pixels needed. */
function fakePng(width: number, height: number) {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, width)
  new DataView(b.buffer).setUint32(20, height)
  return b
}

await step('images over 100 MP are refused, small and direct uploads alike', async () => {
  const huge = fakePng(12000, 10000)
  const inline = await storage
    .write({ path: 'media/huge.png', content: Buffer.from(huge).toString('base64'), metadata: { message: '' } })
    .then(() => null, (e: Error) => e)
  if (!inline || !/exceeds/.test(inline.message)) throw new Error(`inline upload gave ${inline?.message ?? 'success'}`)
  if (await client.head(`${location.prefix}/huge.png`)) throw new Error('inline upload left a file')

  const plan = await storage.directUpload!.initiate({ path: 'media/huge.png', size: huge.length, contentType: 'image/png', metadata: { message: '' }, reservationId: 'r' })
  if (plan.kind !== 'multipart') throw new Error('expected multipart')
  const response = await fetch(plan.parts[0].url, { method: 'PUT', body: huge })
  const direct = await storage
    .directUpload!.complete({ path: 'media/huge.png', ticket: plan.ticket, parts: [{ number: 1, etag: response.headers.get('etag')! }] })
    .then(() => null, (e: Error) => e)
  if (!direct || !/exceeds/.test(direct.message)) throw new Error(`direct upload gave ${direct?.message ?? 'success'}`)
  if (await client.head(`${location.prefix}/huge.png`)) throw new Error('direct upload left the file in the bucket')

  const fine = await storage.write({ path: 'media/fine.png', content: Buffer.from(fakePng(8000, 6000)).toString('base64'), metadata: { message: '' } })
  await storage.remove({ path: 'media/fine.png', version: fine.version!, metadata: { message: '' } })
  console.log('     message: ' + direct.message)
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
