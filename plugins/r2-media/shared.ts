import type { SharedPluginModule } from 'pagescms'

// Adds `storage` to `.pages.yml` media entries: `storage: r2` keeps that folder's files
// in Cloudflare R2 instead of the repository. Leaving it out keeps the default.
export default (() => ({
  configurationSchema: {
    media: {
      storage: {
        action: 'add',
        schema: (z) =>
          z
            .enum(['repository', 'r2'], {
              error: "'storage' must be 'repository' or 'r2'.",
            })
            .optional(),
      },
    },
  },
})) satisfies SharedPluginModule
