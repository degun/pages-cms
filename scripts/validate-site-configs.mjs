// Checks every allow-listed site's .pages.yml against this Pages CMS version, with our plugins:
//   node scripts/validate-site-configs.mjs [owner/repo=path/to/.pages.yml …]
// Run it before upgrading Pages CMS. Configs are fetched from GitHub with the `gh` CLI; an
// `owner/repo=path` argument checks a local copy for that site instead, before you push it.
// Pages CMS's validator imports its sources through `#/` subpath imports and a module its build
// generates (#pagescms/deployment/client), so the check is bundled with esbuild, with that module
// replaced by one that registers the shared parts of the plugins in pagescms.config.ts.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sources = join(root, 'node_modules/pagescms/src')

const config = await readFile(join(root, 'pagescms.config.ts'), 'utf8')
const repositories = [...new Set([...config.matchAll(/'([\w.-]+\/[\w.-]+)':\s*'[^']+'/g)].map((m) => m[1]))].sort()
// Every owner/repo string in the file should be an allow-list entry: stop if the pattern missed one.
const mentioned = new Set(config.match(/'[\w.-]+\/[\w.-]+'/g) ?? [])
if (!repositories.length || mentioned.size !== repositories.length)
  throw new Error(`Found ${repositories.length} allow-listed repositories but ${mentioned.size} in pagescms.config.ts`)

const local = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [repository, path] = arg.split('=')
    if (!path || !repositories.includes(repository)) throw new Error(`Expected an allow-listed owner/repo=path, got ${arg}`)
    return [repository, resolve(path)]
  }),
)
// Plugins as definePlugin lists them: an id, then optionally a shared module.
const plugins = [...config.matchAll(/definePlugin\(\{([\s\S]*?)\}\)/g)].map(([, body]) => ({
  id: /id:\s*'([^']+)'/.exec(body)?.[1],
  shared: /shared:\s*new URL\('([^']+)'/.exec(body)?.[1],
}))
if (!plugins.length || plugins.some((plugin) => !plugin.id)) throw new Error('Could not read the plugins in pagescms.config.ts')

// Inside node_modules, so the bundle's external imports resolve to the project's packages.
const folder = await mkdtemp(join(root, 'node_modules/.cache-validate-'))
try {
  const configs = {}
  for (const repository of repositories) {
    configs[repository] = local[repository]
      ? await readFile(local[repository], 'utf8')
      : execFileSync('gh', ['api', `repos/${repository}/contents/.pages.yml`, '-H', 'Accept: application/vnd.github.raw'], {
      encoding: 'utf8',
    })
  }
  const shared = plugins.filter((plugin) => plugin.shared)
  await writeFile(
    join(folder, 'deployment.ts'),
    `${shared.map((plugin, i) => `import p${i} from ${JSON.stringify(join(root, plugin.shared))}`).join('\n')}
const modules = [${shared.map((plugin, i) => `{ id: ${JSON.stringify(plugin.id)}, ...p${i}() }`).join(', ')}]
export default { plugins: modules, fields: Object.assign({}, ...modules.map((m) => m.fields ?? {})) }
`,
  )
  await writeFile(
    join(folder, 'check.ts'),
    `import { validateConfigurationSource } from '#/shared/configuration-source'
import { DeploymentConfigurationSchema } from '#/shared/configuration-schema'
export function check(source: string) {
  return validateConfigurationSource(source, DeploymentConfigurationSchema).diagnostics
}
`,
  )
  const outfile = join(folder, 'check.mjs')
  await build({
    entryPoints: [join(folder, 'check.ts')],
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
          b.onResolve({ filter: /^#pagescms\/deployment\/client$/ }, () => ({ path: join(folder, 'deployment.ts') }))
          b.onResolve({ filter: /^#\// }, (args) =>
            b.resolve(`./${args.path.slice(2)}`, { resolveDir: sources, kind: 'import-statement' }),
          )
        },
      },
    ],
  })
  const { check } = await import(pathToFileURL(outfile).href)
  let invalid = 0
  for (const [repository, source] of Object.entries(configs)) {
    const diagnostics = check(source)
    const errors = diagnostics.filter((d) => d.severity === 'error')
    if (errors.length) invalid++
    console.log(`${errors.length ? 'FAIL' : 'ok  '} ${repository}${local[repository] ? ' (local copy)' : ''}`)
    for (const d of diagnostics) console.log(`     ${d.severity} ${d.code}${d.line ? ` line ${d.line}` : ''}: ${d.message}`)
  }
  console.log(invalid ? `${invalid} of ${repositories.length} invalid` : `all ${repositories.length} valid`)
  if (invalid) process.exitCode = 1
} finally {
  await rm(folder, { recursive: true, force: true })
}
