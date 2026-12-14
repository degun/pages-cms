// A minimal Cloudflare R2 client over its S3 API: just the calls the media storage needs.
import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { AwsClient } from 'aws4fetch'

export interface R2Credentials {
  accountId: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
}

export interface R2Object {
  key: string
  etag: string
  size: number
}

export class R2Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'R2Error'
  }
}

/** S3 ETags arrive quoted; versions are kept bare so they survive JSON and URLs. */
export function bareEtag(value: string | null) {
  return value ? value.replace(/^W\//, '').replace(/^"|"$/g, '') : null
}

function encodeKey(key: string) {
  return key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')
}

function decodeXml(value: string) {
  return value.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    switch (e.toLowerCase()) {
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      case 'amp':
        return '&'
      default:
        return String.fromCodePoint(
          e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10),
        )
    }
  })
}

function tag(xml: string, name: string) {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return match ? decodeXml(match[1]) : null
}

function blocks(xml: string, name: string) {
  return [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map(
    (match) => match[1],
  )
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function createR2Client(credentials: R2Credentials, fetcher: typeof fetch = fetch) {
  const aws = new AwsClient({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    service: 's3',
    region: 'auto',
  })
  const endpoint = `https://${credentials.accountId}.r2.cloudflarestorage.com/${encodeURIComponent(credentials.bucket)}`
  const objectUrl = (key: string, query?: Record<string, string>) => {
    const url = new URL(`${endpoint}/${encodeKey(key)}`)
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value)
    return url
  }

  async function send(url: URL, init: RequestInit & { headers?: Record<string, string> } = {}) {
    const signed = await aws.sign(url.toString(), init)
    return fetcher(signed)
  }

  async function fail(response: Response, action: string): Promise<never> {
    const body = await response.text().catch(() => '')
    const code = tag(body, 'Code')
    const message = tag(body, 'Message')
    throw new R2Error(
      response.status,
      code,
      `R2 ${action} failed (${response.status}${code ? ` ${code}` : ''})${message ? `: ${message}` : ''}`,
    )
  }

  return {
    async head(key: string): Promise<{ etag: string; size: number; contentType: string | null } | null> {
      const response = await send(objectUrl(key), { method: 'HEAD' })
      if (response.status === 404) return null
      if (!response.ok) return fail(response, `HEAD ${key}`)
      return {
        etag: bareEtag(response.headers.get('etag')) ?? '',
        size: Number(response.headers.get('content-length') ?? 0),
        contentType: response.headers.get('content-type'),
      }
    },

    async get(key: string) {
      const response = await send(objectUrl(key))
      if (response.status === 404) return null
      if (!response.ok) return fail(response, `GET ${key}`)
      return {
        etag: bareEtag(response.headers.get('etag')) ?? '',
        bytes: new Uint8Array(await response.arrayBuffer()),
      }
    },

    /** Streams an object to a local file (large uploads are never held in memory whole). */
    async download(key: string, path: string) {
      const response = await send(objectUrl(key))
      if (!response.ok || !response.body) return fail(response, `GET ${key}`)
      await pipeline(Readable.fromWeb(response.body as WebReadableStream), createWriteStream(path))
      return bareEtag(response.headers.get('etag')) ?? ''
    },

    /** The first `length` bytes of an object, e.g. to read an image's header. */
    async getRange(key: string, length: number) {
      const response = await send(objectUrl(key), { headers: { range: `bytes=0-${length - 1}` } })
      if (response.status === 404) return null
      if (!response.ok) return fail(response, `GET ${key}`)
      return new Uint8Array(await response.arrayBuffer())
    },

    /**
     * Writes conditionally: `ifNoneMatch: '*'` creates only, `ifMatch` replaces only that version.
     * Returns null when the condition failed.
     */
    async put(
      key: string,
      body: Uint8Array,
      headers: Record<string, string>,
      condition: { ifMatch?: string; ifNoneMatch?: '*' },
    ) {
      const response = await send(objectUrl(key), {
        method: 'PUT',
        body: body as Uint8Array<ArrayBuffer>,
        headers: {
          ...headers,
          ...(condition.ifMatch ? { 'if-match': `"${condition.ifMatch}"` } : {}),
          ...(condition.ifNoneMatch ? { 'if-none-match': condition.ifNoneMatch } : {}),
        },
      })
      if (response.status === 412) return null
      if (!response.ok) return fail(response, `PUT ${key}`)
      return bareEtag(response.headers.get('etag')) ?? ''
    },

    /**
     * Server-side copy of one exact version. By default the destination must be free; with `ifMatch`
     * it must hold that version. Returns null when either condition failed.
     */
    async copy(source: string, sourceEtag: string, destination: string, condition: { ifMatch?: string } = {}) {
      const response = await send(objectUrl(destination), {
        method: 'PUT',
        headers: {
          'x-amz-copy-source': `/${encodeURIComponent(credentials.bucket)}/${encodeKey(source)}`,
          'x-amz-copy-source-if-match': `"${sourceEtag}"`,
          // R2 ignores If-Match on a copy's destination; it reads its own header instead.
          ...(condition.ifMatch
            ? { 'cf-copy-destination-if-match': `"${condition.ifMatch}"` }
            : { 'if-none-match': '*' }),
        },
      })
      if (response.status === 412) return null
      if (!response.ok) return fail(response, `COPY ${source}`)
      const body = await response.text()
      return bareEtag(tag(body, 'ETag'))
    },

    async remove(key: string) {
      const response = await send(objectUrl(key), { method: 'DELETE' })
      if (!response.ok && response.status !== 404) return fail(response, `DELETE ${key}`)
    },

    /** One directory level: files directly in `prefix` and the names of its subfolders. */
    async list(prefix: string) {
      const objects: R2Object[] = []
      const folders: string[] = []
      let token: string | null = null
      do {
        const url = new URL(`${endpoint}`)
        url.searchParams.set('list-type', '2')
        url.searchParams.set('prefix', prefix)
        url.searchParams.set('delimiter', '/')
        if (token) url.searchParams.set('continuation-token', token)
        const response = await send(url)
        if (!response.ok) return fail(response, `LIST ${prefix}`)
        const xml = await response.text()
        for (const block of blocks(xml, 'Contents')) {
          objects.push({
            key: tag(block, 'Key') ?? '',
            etag: bareEtag(tag(block, 'ETag')) ?? '',
            size: Number(tag(block, 'Size') ?? 0),
          })
        }
        for (const block of blocks(xml, 'CommonPrefixes')) {
          const folder = tag(block, 'Prefix')
          if (folder) folders.push(folder)
        }
        token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : null
      } while (token)
      return { objects, folders }
    },

    async createMultipart(key: string, headers: Record<string, string>) {
      const response = await send(objectUrl(key, { uploads: '' }), { method: 'POST', headers })
      if (!response.ok) return fail(response, `create upload for ${key}`)
      const uploadId = tag(await response.text(), 'UploadId')
      if (!uploadId) throw new R2Error(response.status, null, 'R2 returned no upload ID')
      return uploadId
    },

    /** A URL the browser can PUT one part to, without credentials. */
    async presignPart(key: string, uploadId: string, partNumber: number, expiresIn: number) {
      const url = objectUrl(key, {
        partNumber: String(partNumber),
        uploadId,
        'X-Amz-Expires': String(expiresIn),
      })
      const signed = await aws.sign(url.toString(), { method: 'PUT', aws: { signQuery: true } })
      return signed.url
    },

    /**
     * Returns the object's ETag, or null when the condition fails: by default the key must not exist yet;
     * with `ifMatch` it must still hold that version (a replacement). The caller then aborts the upload.
     */
    async completeMultipart(
      key: string,
      uploadId: string,
      parts: readonly { number: number; etag: string }[],
      condition: { ifMatch?: string } = {},
    ) {
      const body =
        '<CompleteMultipartUpload>' +
        [...parts]
          .sort((a, b) => a.number - b.number)
          .map(
            (part) =>
              `<Part><PartNumber>${part.number}</PartNumber><ETag>${escapeXml(`"${bareEtag(part.etag)}"`)}</ETag></Part>`,
          )
          .join('') +
        '</CompleteMultipartUpload>'
      const response = await send(objectUrl(key, { uploadId }), {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/xml',
          ...(condition.ifMatch ? { 'if-match': `"${condition.ifMatch}"` } : { 'if-none-match': '*' }),
        },
      })
      if (response.status === 412) return null
      if (!response.ok) return fail(response, `complete upload for ${key}`)
      const xml = await response.text()
      // S3 can report a failure inside a 200 response.
      if (/<Error>/.test(xml)) {
        throw new R2Error(500, tag(xml, 'Code'), `R2 upload failed: ${tag(xml, 'Message') ?? 'unknown error'}`)
      }
      return bareEtag(tag(xml, 'ETag')) ?? ''
    },

    async abortMultipart(key: string, uploadId: string) {
      const response = await send(objectUrl(key, { uploadId }), { method: 'DELETE' })
      if (!response.ok && response.status !== 404) return fail(response, `abort upload for ${key}`)
    },
  }
}

export type R2Client = ReturnType<typeof createR2Client>
