// Runs conformance.ts against the bucket:
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… node plugins/r2-media/run-conformance.mjs
// Pages CMS's test kit imports its sources through `#/` subpath imports, which Node and tsx do not
// resolve from outside the package, so the test is bundled with esbuild first.
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const sources = join(root, 'node_modules/pagescms/src')
// Inside node_modules, so the bundle's external imports resolve to the project's packages.
const folder = await mkdtemp(join(root, 'node_modules/.cache-r2-conformance-'))
const outfile = join(folder, 'conformance.mjs')
try {
  await build({
    entryPoints: [join(root, 'plugins/r2-media/conformance.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    packages: 'external',
    logLevel: 'error',
    plugins: [
      {
        name: 'pagescms-sources',
        setup(b) {
          const fromSources = (path) => b.resolve(`./${path}`, { resolveDir: sources, kind: 'import-statement' })
          b.onResolve({ filter: /^#\// }, (args) => fromSources(args.path.slice(2)))
          b.onResolve({ filter: /^pagescms\/(deployment|server|shared)\// }, (args) =>
            fromSources(args.path.slice('pagescms/'.length)),
          )
        },
      },
    ],
  })
  await import(pathToFileURL(outfile).href)
} finally {
  await rm(folder, { recursive: true, force: true })
}
