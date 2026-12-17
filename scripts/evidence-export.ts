import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

const output = argument('out')
if (!output) {
  console.error('Usage: pnpm evidence:export --out=path/to/evidence.json [--url=http://127.0.0.1:4320]')
  process.exit(2)
}

// Export from the running platform, so the bundle reflects the active
// workspace, its planner config and its env-provided holdout binding exactly.
const base = argument('url') ?? process.env.ONTOAGENT_URL ?? 'http://127.0.0.1:4320'
let response: Response
try {
  response = await fetch(`${base}/api/evidence`)
} catch (error) {
  console.error(`Could not reach the OntoAgent platform at ${base}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
if (!response.ok) {
  console.error(`Evidence export failed: HTTP ${response.status}`)
  process.exit(1)
}
const bundle = await response.json()
const destination = resolve(output)
mkdirSync(dirname(destination), { recursive: true })
writeFileSync(destination, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
console.log(`Exported evidence for workspace ${bundle.workspace?.name ?? 'unknown'} to ${destination}`)
console.log(`Source status at export: ${bundle.source?.health?.status ?? 'unknown'}`)
console.log('Holdout questions are excluded; only its metadata, digest and aggregate results are included.')
