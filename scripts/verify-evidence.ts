import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { verifyEvidenceBundle } from '../src/platform/evidence.ts'

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

const file = argument('file')
if (!file) {
  console.error('Usage: pnpm evidence:verify --file=path/to/evidence.json [--json]')
  process.exit(2)
}

let parsed: unknown
try {
  parsed = JSON.parse(readFileSync(resolve(file), 'utf8'))
} catch (error) {
  console.error(`Could not read evidence bundle: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

const report = verifyEvidenceBundle(parsed)
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(report.ok ? 'Evidence bundle: VALID' : 'Evidence bundle: INVALID')
  for (const check of report.checks) {
    console.log(`${check.ok ? 'OK' : 'FAIL'}  ${check.name}${check.ok || !check.detail ? '' : ` — ${check.detail}`}`)
  }
  console.log(`Source certification at export: ${report.sourceStatus ?? 'unknown'}`)
  console.log(`Bundle digest: ${report.bundleDigest ?? '—'}`)
  console.log(
    'Note: these checks prove internal consistency and content hashes, not who signed the file or that a holdout’s committed hash matches unseen questions.',
  )
}
if (!report.ok) process.exitCode = 1
