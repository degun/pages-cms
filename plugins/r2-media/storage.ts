// Media storage and delivery for Cloudflare R2, served from a public CDN domain.
//
// A media folder's files live under `<prefix>/` in the bucket, where the prefix is
// the path of the media `output` URL (https://cdn.velaj.net/bezhe → `bezhe`).
// The CMS speaks in repository paths (`media/photos/a.jpg`); the object key swaps
// the media `input` folder for the prefix (`bezhe/photos/a.jpg`).
import type {
  MediaAsset,
  MediaDelivery,
  MediaDeliveryLease,
  MediaMutationResult,
  MediaOrigin,
  MediaStorage,
  MediaVariant,
} from 'pagescms/server/media/provider'
import { MediaNotFoundError, MediaUploadConflict } from 'pagescms/shared/media-error'
import type { R2Client } from './r2'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HEADER_BYTES, oversizedImageMessage } from './dimensions'
import { ImageReadError, OPTIMIZABLE, optimizeImage } from './optimize'

const DIRECTORY_MARKER = '.gitkeep'
const CACHE_CONTROL = 'public, max-age=14400'
/** Bucket folder, outside every site's prefix, holding files while their replacement is checked. */
const BACKUP_PREFIX = '_replace-backups'
/** Browsers upload parts of this size, three at a time. */
const PART_SIZE = 16 * 1024 * 1024
/** Upload URLs stay valid this long: enough for a large video on a slow connection. */
const UPLOAD_LIFETIME_SECONDS = 12 * 60 * 60

/** Pages, scripts and executables would run with the CDN domain's authority, or harm whoever downloads them. */
const BLOCKED_EXTENSIONS = new Set([
  'htm', 'html', 'xhtml', 'shtml', 'mht', 'mhtml', 'xht', 'hta',
  'js', 'mjs', 'cjs', 'wasm', 'php', 'phtml', 'asp', 'aspx', 'jsp', 'cgi', 'pl', 'py', 'rb', 'sh', 'bash',
  'exe', 'msi', 'dll', 'com', 'scr', 'bat', 'cmd', 'ps1', 'vbs', 'jar', 'app', 'dmg', 'pkg', 'deb', 'rpm', 'apk',
])

const CONTENT_TYPES: Record<string, string> = {
  avif: 'image/avif', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  vtt: 'text/vtt', srt: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  json: 'application/json', pdf: 'application/pdf', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  dwg: 'image/vnd.dwg', dxf: 'image/vnd.dxf', glb: 'model/gltf-binary', gltf: 'model/gltf+json',
}

/** Cloudflare Image Transformations accept these; everything else is delivered as is. */
const RESIZABLE = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'])

const VARIANT_OPTIONS: Record<Exclude<MediaVariant, 'original'>, string> = {
  thumbnail: 'width=400,height=400,fit=scale-down,format=auto,quality=80',
  card: 'width=800,fit=scale-down,format=auto,quality=82',
  preview: 'width=1600,fit=scale-down,format=auto,quality=85',
}

function extension(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function contentType(path: string) {
  return CONTENT_TYPES[extension(path)] ?? null
}

function basename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function base64Bytes(value: string) {
  return new Uint8Array(Buffer.from(value, 'base64'))
}

function base64url(bytes: Uint8Array | string) {
  return Buffer.from(bytes).toString('base64url')
}

export class R2UploadError extends Error {}

interface Ticket {
  /** Repository path the upload was planned for. */
  p: string
  /** Object key. */
  k: string
  /** Multipart upload ID. */
  u: string
  /** Reservation ID to hand back on completion or abort. */
  r: string
  /** Declared size in bytes. */
  s: number
  /** Part count. */
  n: number
  /** Version being replaced; absent for a new file. */
  e?: string
}

/** Tickets carry upload state through the browser; the HMAC keeps them from being altered. */
export function createTicketSigner(secret: string) {
  const key = crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`pagescms-r2-ticket:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  return {
    async sign(ticket: Ticket) {
      const payload = base64url(JSON.stringify(ticket))
      const signature = await crypto.subtle.sign('HMAC', await key, new TextEncoder().encode(payload))
      return `${payload}.${base64url(new Uint8Array(signature))}`
    },
    async verify(value: string, path: string): Promise<Ticket> {
      const [payload, signature] = value.split('.')
      const valid =
        payload &&
        signature &&
        (await crypto.subtle.verify(
          'HMAC',
          await key,
          Buffer.from(signature, 'base64url'),
          new TextEncoder().encode(payload),
        ))
      if (!valid) throw new R2UploadError('Upload ticket is invalid')
      const ticket = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Ticket
      if (ticket.p !== path) throw new R2UploadError('Upload ticket belongs to another file')
      return ticket
    },
  }
}

export type TicketSigner = ReturnType<typeof createTicketSigner>

export interface R2MediaLocation {
  /** The media `input` folder, as a repository path ('' for the repository root). */
  root: string
  /** Bucket key prefix, without slashes at either end. */
  prefix: string
  /** Public base URL of the CDN, without a trailing slash. */
  cdn: string
  /** Largest file a browser may upload directly, in bytes. */
  maxSize: number
}

function createKeys({ root, prefix }: Pick<R2MediaLocation, 'root' | 'prefix'>) {
  return {
    /** Repository path → object key. */
    key(path: string) {
      const relative = root ? (path === root ? '' : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null) : path
      if (relative === null || relative.split('/').some((part) => part === '..' || part === '.'))
        throw new R2UploadError(`${path} is outside the media folder`)
      return relative ? `${prefix}/${relative}` : prefix
    },
    /** Object key → repository path. */
    path(key: string) {
      const relative = key === prefix ? '' : key.slice(prefix.length + 1)
      return root ? (relative ? `${root}/${relative}` : root) : relative
    },
  }
}

export function createR2MediaStorage({
  client,
  tickets,
  location,
}: {
  client: R2Client
  tickets: TicketSigner
  location: R2MediaLocation
}): MediaStorage {
  const keys = createKeys(location)
  const objectHeaders = (path: string, fallback?: string) => ({
    'content-type': contentType(path) ?? fallback ?? 'application/octet-stream',
    'cache-control': CACHE_CONTROL,
  })
  const result = (path: string, version: string | null): MediaMutationResult => ({
    path,
    version,
    revision: null,
  })

  function checkExtension(path: string) {
    if (BLOCKED_EXTENSIONS.has(extension(path)))
      // Worded so Pages CMS shows it to the editor ("… not allowed").
      throw new R2UploadError(`Uploading .${extension(path)} files to the CDN is not allowed`)
  }

  /** Worded so Pages CMS shows it to the editor ("… is invalid"). */
  const unreadable = (path: string) => new R2UploadError(`The image ${basename(path)} is invalid`)

  /** Small uploads: the web-ready bytes to store (see optimize.ts). */
  async function webReady(path: string, bytes: Uint8Array) {
    const optimized = await optimizeImage(bytes, extension(path)).catch((error: unknown) => {
      throw error instanceof ImageReadError ? unreadable(path) : error
    })
    if (optimized) return optimized.bytes
    // Formats we do not convert (HEIC, GIF…) must still fit Cloudflare's resizing limits.
    const oversized = oversizedImageMessage(basename(path), bytes.subarray(0, HEADER_BYTES))
    if (oversized) throw new R2UploadError(oversized)
    return bytes
  }

  /** Direct uploads: replaces the stored file with its web-ready version; returns the version stored. */
  async function makeStoredWebReady(path: string, key: string, etag: string, size: number): Promise<string> {
    if (!OPTIMIZABLE.has(extension(path))) {
      const header = size > 0 ? await client.getRange(key, Math.min(HEADER_BYTES, size)) : null
      const oversized = header && oversizedImageMessage(basename(path), header)
      if (oversized) {
        await client.remove(key)
        throw new R2UploadError(oversized)
      }
      return etag
    }
    const folder = await mkdtemp(join(tmpdir(), 'r2-media-'))
    try {
      const file = join(folder, 'upload')
      await client.download(key, file)
      const optimized = await optimizeImage(file, extension(path)).catch(async (error: unknown) => {
        if (!(error instanceof ImageReadError)) throw error
        await client.remove(key)
        throw unreadable(path)
      })
      if (!optimized) return etag
      const stored = await client.put(key, optimized.bytes, objectHeaders(path), { ifMatch: etag })
      return stored ?? conflict(path, key)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }

  /** Puts a replaced file back after its replacement failed, unless someone changed the file meanwhile. */
  async function restore(key: string, backup: { key: string; etag: string }, version: string) {
    try {
      const current = await client.head(key)
      if (current?.etag === version) return
      await client.copy(backup.key, backup.etag, key, current ? { ifMatch: current.etag } : {})
    } finally {
      await client.remove(backup.key)
    }
  }

  async function conflict(path: string, key: string): Promise<never> {
    const current = await client.head(key)
    throw new MediaUploadConflict(path, current?.etag ?? null)
  }

  /** Confirms the file is still the version the editor saw. */
  async function requireVersion(path: string, key: string, version: string) {
    const current = await client.head(key)
    if (!current) throw new MediaNotFoundError(path)
    if (current.etag !== version) throw new MediaUploadConflict(path, current.etag)
  }

  return {
    id: 'r2',
    capabilities: {
      createDirectory: true,
      directUpload: true,
      replace: true,
      upload: true,
      move: true,
      rename: true,
      remove: true,
    },

    async list(directory) {
      const key = keys.key(directory)
      const { objects, folders } = await client.list(`${key}/`)
      const assets: MediaAsset[] = [
        ...folders.map((folder) => {
          const path = keys.path(folder.replace(/\/$/, ''))
          return { id: path, kind: 'directory' as const, name: basename(path), path, sha: null, size: null, contentType: null }
        }),
        ...objects
          .filter((object) => basename(object.key) !== DIRECTORY_MARKER && object.key !== `${key}/`)
          .map((object) => {
            const path = keys.path(object.key)
            return {
              id: path,
              kind: 'file' as const,
              name: basename(path),
              path,
              sha: object.etag,
              size: object.size,
              contentType: contentType(path),
            }
          }),
      ]
      return { provider: 'r2', directory, assets }
    },

    async resolveOrigins(paths) {
      const origins: MediaOrigin[] = []
      let next = 0
      await Promise.all(
        Array.from({ length: Math.min(8, paths.length) }, async () => {
          while (next < paths.length) {
            const path = paths[next++]
            const key = keys.key(path)
            const head = await client.head(key)
            if (!head) continue
            origins.push({
              assetId: path,
              path,
              url: `${location.cdn}/${key.split('/').map(encodeURIComponent).join('/')}`,
              expiresAt: null,
              cacheKey: head.etag,
            })
          }
        }),
      )
      return origins
    },

    async read(path) {
      const object = await client.get(keys.key(path))
      if (!object) throw new MediaNotFoundError(path)
      return { version: object.etag, bytes: object.bytes }
    },

    async write({ path, content, expectedVersion }) {
      checkExtension(path)
      const bytes = await webReady(path, base64Bytes(content))
      const key = keys.key(path)
      const etag = await client.put(
        key,
        bytes,
        objectHeaders(path),
        expectedVersion ? { ifMatch: expectedVersion } : { ifNoneMatch: '*' },
      )
      if (etag === null) {
        if (expectedVersion && !(await client.head(key))) throw new MediaNotFoundError(path)
        return conflict(path, key)
      }
      return result(path, etag)
    },

    async createDirectory({ path }) {
      const key = keys.key(path)
      await client.put(`${key}/${DIRECTORY_MARKER}`, new Uint8Array(), { 'content-type': 'text/plain' }, {})
      return result(path, null)
    },

    async remove({ path, version }) {
      const key = keys.key(path)
      await requireVersion(path, key, version)
      await client.remove(key)
      return result(path, null)
    },

    async move({ path, destination, version }) {
      checkExtension(destination)
      const source = keys.key(path)
      const target = keys.key(destination)
      // R2 ignores If-None-Match on copies, so the destination is checked first.
      if (await client.head(target)) return conflict(destination, target)
      const etag = await client.copy(source, version, target)
      if (etag === null) {
        // Either the file changed, or something already sits at the destination.
        await requireVersion(path, source, version)
        return conflict(destination, target)
      }
      await requireVersion(path, source, version)
      await client.remove(source)
      return result(destination, etag)
    },

    directUpload: {
      async initiate({ path, size, contentType: declaredType, reservationId, expectedVersion }) {
        checkExtension(path)
        if (!Number.isSafeInteger(size) || size < 0)
          throw new R2UploadError('Upload size is invalid')
        if (size > location.maxSize)
          throw new R2UploadError(
            `${basename(path)} exceeds the ${Math.round(location.maxSize / 1024 ** 2)} MB upload limit`,
          )
        const key = keys.key(path)
        if (expectedVersion) await requireVersion(path, key, expectedVersion)
        else {
          const existing = await client.head(key)
          if (existing) throw new MediaUploadConflict(path, existing.etag)
        }

        // Browser-declared types are used only for extensions we do not know.
        const fallback = /^[\w.+-]+\/[\w.+-]+$/.test(declaredType) && !/html|javascript|xml/i.test(declaredType)
          ? declaredType
          : undefined
        const uploadId = await client.createMultipart(key, objectHeaders(path, fallback))
        const count = Math.max(1, Math.ceil(size / PART_SIZE))
        const parts = await Promise.all(
          Array.from({ length: count }, async (_, index) => ({
            number: index + 1,
            url: await client.presignPart(key, uploadId, index + 1, UPLOAD_LIFETIME_SECONDS),
          })),
        )
        return {
          kind: 'multipart' as const,
          ticket: await tickets.sign({
            p: path,
            k: key,
            u: uploadId,
            r: reservationId,
            s: size,
            n: count,
            ...(expectedVersion ? { e: expectedVersion } : {}),
          }),
          partSize: PART_SIZE,
          parts,
          expiresAt: new Date(Date.now() + UPLOAD_LIFETIME_SECONDS * 1000).toISOString(),
        }
      },

      async complete({ path, ticket: value, parts, authorizeReplace }) {
        const ticket = await tickets.verify(value, path)
        const numbers = new Set(parts?.map((part) => part.number))
        if (!parts || parts.length !== ticket.n || numbers.size !== ticket.n || [...numbers].some((n) => n < 1 || n > ticket.n))
          throw new R2UploadError('The upload is missing parts')
        // A replacement publishes only if the editor may still replace it and it is still the version they saw.
        if (ticket.e) await authorizeReplace?.()
        // The version being replaced is set aside, so a replacement that fails the checks below can be undone.
        const backup = ticket.e ? { key: `${BACKUP_PREFIX}/${crypto.randomUUID()}`, etag: '' } : null
        if (backup && ticket.e) {
          // A copy has its own ETag: a multipart original's ends in -N, the copy's does not.
          const copied = await client.copy(ticket.k, ticket.e, backup.key)
          if (copied === null) {
            await client.abortMultipart(ticket.k, ticket.u)
            return conflict(path, ticket.k)
          }
          backup.etag = copied
        }
        const discardBackup = async () => {
          if (backup) await client.remove(backup.key)
        }
        const etag = await client
          .completeMultipart(ticket.k, ticket.u, parts, ticket.e ? { ifMatch: ticket.e } : {})
          .catch(async (error: unknown) => {
            await discardBackup()
            throw error
          })
        if (etag === null) {
          await client.abortMultipart(ticket.k, ticket.u)
          await discardBackup()
          return conflict(path, ticket.k)
        }
        let version: string
        try {
          // The size check runs after the fact: a part URL cannot cap its body.
          const stored = await client.head(ticket.k)
          if (!stored || stored.size !== ticket.s) {
            if (stored?.etag === etag) await client.remove(ticket.k)
            throw new R2UploadError('The uploaded file does not match its declared size')
          }
          // Images are only readable once in the bucket: make them web-ready now.
          version = await makeStoredWebReady(path, ticket.k, etag, ticket.s)
        } catch (error) {
          if (backup && ticket.e) await restore(ticket.k, backup, ticket.e)
          throw error
        }
        await discardBackup()
        return { result: result(path, version), reservationId: ticket.r }
      },

      async abort({ path, ticket: value }) {
        const ticket = await tickets.verify(value, path)
        await client.abortMultipart(ticket.k, ticket.u)
        return { path, reservationId: ticket.r }
      },
    },
  }
}

export function createR2MediaDelivery(location: Pick<R2MediaLocation, 'root' | 'prefix' | 'cdn'>): MediaDelivery {
  const keys = createKeys(location)
  const lease = (path: string, cacheKey: string | null, variant: MediaVariant): MediaDeliveryLease => {
    const encoded = keys.key(path).split('/').map(encodeURIComponent).join('/')
    // The version in the query string keeps the CMS from showing a replaced file's cached copy.
    const version = cacheKey ? `?v=${encodeURIComponent(cacheKey.slice(0, 12))}` : ''
    const url =
      variant !== 'original' && RESIZABLE.has(extension(path))
        ? `${location.cdn}/cdn-cgi/image/${VARIANT_OPTIONS[variant]}/${encoded}${version}`
        : `${location.cdn}/${encoded}${version}`
    return { assetId: path, path, url, expiresAt: null, cacheKey, variant }
  }
  return {
    id: 'r2-cdn',
    async resolve(origins, options) {
      return origins.map((origin) => lease(origin.path, origin.cacheKey, options?.variant ?? 'original'))
    },
    async resolveAssets({ assets, variant }) {
      return assets.filter((asset) => asset.kind === 'file').map((asset) => lease(asset.path, asset.sha, variant))
    },
  }
}
