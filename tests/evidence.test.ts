import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LexicalPlanner } from '../src/engine/lexical-planner.ts'
import { buildEvidenceBundle, verifyEvidenceBundle } from '../src/platform/evidence.ts'
import { startPlatformServer } from '../src/platform/server.ts'
import { WorkspaceManager } from '../src/platform/workspaces.ts'

test('evidence bundle verifies its content, detects tampering and excludes holdout questions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ontoagent-evidence-'))
  const manager = new WorkspaceManager({
    dataDir: join(root, 'platform'),
    planner: new LexicalPlanner(),
    plannerInfo: { label: 'Lexical planner' },
  })
  await manager.initialize()
  const holdout = {
    name: 'secret-holdout',
    version: '1',
    cases: [
      {
        id: 'secret-1',
        question: 'SECRET HOLDOUT QUESTION?',
        category: 'privacy',
        expectClarification: true,
        acceptableCodes: ['NO_METRIC'],
      },
    ],
  }
  await manager.bindHoldout({
    dataBase64: Buffer.from(JSON.stringify(holdout)).toString('base64'),
  })
  const api = await startPlatformServer(manager, { port: 0, quiet: true })
  t.after(async () => {
    await api.close()
    await manager.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const response = await fetch(`${api.url}/api/evidence`)
  assert.equal(response.status, 200)
  const bundle = await response.json()
  assert.equal(bundle.format, 'ontoagent-evidence-bundle')
  assert.equal(bundle.version, 1)
  assert.equal(bundle.workspace.name, 'Commerce demo')
  assert.equal(bundle.holdout.configured, true)
  assert.equal('cases' in bundle.holdout, false)
  assert.equal(JSON.stringify(bundle).includes('SECRET HOLDOUT QUESTION?'), false)
  assert.equal(bundle.integrity.bundleDigest.length, 64)
  assert.ok(bundle.ontology.versions.length >= 1)

  const verified = verifyEvidenceBundle(bundle)
  assert.equal(verified.ok, true)
  assert.equal(verified.sourceStatus, 'certified')
  assert.ok(verified.checks.every((check: { ok: boolean }) => check.ok))
  assert.ok(verified.checks.some((check: { name: string }) => check.name === '盲留出集只含元数据'))

  const tamperedDev = structuredClone(bundle)
  tamperedDev.dev.cases[0].question = 'A quietly changed dev question'
  const badDev = verifyEvidenceBundle(tamperedDev)
  assert.equal(badDev.ok, false)
  assert.ok(
    badDev.checks.some((check: { name: string; ok: boolean }) => !check.ok && check.name === '开发题摘要'),
  )

  const tamperedOntology = structuredClone(bundle)
  tamperedOntology.ontology.versions[0].body.entities[Object.keys(tamperedOntology.ontology.versions[0].body.entities)[0]!].label = 'Changed'
  const badOntology = verifyEvidenceBundle(tamperedOntology)
  assert.equal(badOntology.ok, false)
  assert.ok(
    badOntology.checks.some(
      (check: { name: string; ok: boolean }) => !check.ok && check.name === '每个本体版本的正文摘要',
    ),
  )

  const leaky = structuredClone(bundle)
  leaky.holdout.lastRun = { ...(leaky.holdout.lastRun ?? {}), question: 'SECRET HOLDOUT QUESTION?' }
  const leaked = verifyEvidenceBundle(leaky)
  assert.equal(leaked.ok, false)
})
