// Stores a repository's media in Cloudflare R2 when its `.pages.yml` media entry says `storage: r2`.
//
// Only repositories listed in this plugin's options may use R2, each under its own
// key prefix, so a collaborator on one site cannot write into another site's files.
import type { ServerPluginModule } from 'pagescms'
import type { MediaProviderSelection } from 'pagescms/server/media/provider'
import { createR2Client } from './r2'
import { createR2MediaDelivery, createR2MediaStorage, createTicketSigner } from './storage'

export interface R2MediaOptions {
  /** Cloudflare account that owns the bucket. */
  accountId: string
  bucket: string
  /** Public base URL serving the bucket, e.g. https://cdn.velaj.net */
  cdn: string
  /** `owner/repo` → the bucket prefix that repository may write under. */
  repositories: Record<string, string>
  /** Largest direct upload in megabytes. */
  maxUploadMegabytes?: number
}

function stringValue(environment: Record<string, unknown>, name: string) {
  const value = environment[name]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function trimSlashes(value: string) {
  return value.replace(/^\/+|\/+$/g, '')
}

export default ((rawOptions) => {
  const options = rawOptions as unknown as R2MediaOptions
  const cdn = options.cdn.replace(/\/+$/, '')
  const repositories = new Map(
    Object.entries(options.repositories).map(([repo, prefix]) => [repo.toLowerCase(), trimSlashes(prefix)]),
  )
  const maxSize = (options.maxUploadMegabytes ?? 2048) * 1024 * 1024

  return {
    id: 'r2-media',
    create(environment) {
      const values = (typeof environment === 'object' && environment ? environment : {}) as Record<string, unknown>
      const accessKeyId = stringValue(values, 'R2_ACCESS_KEY_ID')
      const secretAccessKey = stringValue(values, 'R2_SECRET_ACCESS_KEY')
      const client =
        accessKeyId && secretAccessKey
          ? createR2Client({ accountId: options.accountId, bucket: options.bucket, accessKeyId, secretAccessKey })
          : null
      const tickets = secretAccessKey ? createTicketSigner(secretAccessKey) : null

      /** Null when this media entry stays in the repository. */
      function locate(selection: MediaProviderSelection) {
        if (selection.media.configuration?.storage !== 'r2') return null
        const repository = `${selection.owner}/${selection.repo}`
        const allowed = repositories.get(repository.toLowerCase())
        if (!allowed) throw new Error(`${repository} is not allowed to store media on ${cdn}`)
        const output = selection.media.output ?? ''
        if (!output.startsWith(`${cdn}/`))
          throw new Error(`Media stored in R2 needs an output under ${cdn}/${allowed}`)
        const prefix = trimSlashes(output.slice(cdn.length))
        if (prefix !== allowed && !prefix.startsWith(`${allowed}/`))
          throw new Error(`${repository} may only use ${cdn}/${allowed} as its media output`)
        return { root: trimSlashes(selection.media.rootPath), prefix, cdn, maxSize }
      }

      return {
        mediaProviderResolver: {
          resolveStorage(selection) {
            const location = locate(selection)
            if (!location) return null
            if (!client || !tickets)
              throw new Error('R2 media storage needs R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY')
            return createR2MediaStorage({ client, tickets, location })
          },
          resolveDelivery(selection) {
            const location = locate(selection)
            return location ? createR2MediaDelivery(location) : null
          },
        },
      }
    },
  }
}) satisfies ServerPluginModule
