import { FileWorkspace } from '../engine/workspace.ts'
import { buildSchemaHealth } from './schema-certification.ts'
import type { EvalHistoryEntry, PlatformRuntime, SchemaHealth } from './types.ts'

export type AuditCategory = 'source' | 'ontology' | 'evolution' | 'evaluation' | 'dataset' | 'other'
export type AuditTone = 'neutral' | 'good' | 'warn' | 'bad'

export interface AuditEvent {
  id: string
  at: string
  category: AuditCategory
  title: string
  detail: string
  facts: string[]
  tone: AuditTone
  source: 'ledger' | 'eval-history'
}

export interface AuditTimeline {
  generatedAt: string
  workspace: { id: string; name: string }
  sourceHealth: SchemaHealth
  counts: { ledgerEvents: number; devRuns: number; events: number }
  events: AuditEvent[]
}

type LedgerEntry = Record<string, unknown>
type EventContent = Omit<AuditEvent, 'id' | 'at' | 'source'>

const FINGERPRINT_PREFIX_LENGTH = 12

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function passRatio(value: unknown): string {
  const summary = object(value)
  const passed = count(summary.passed)
  const total = count(summary.total)
  return passed === undefined || total === undefined ? '—' : `${passed}/${total}`
}

function shortHash(value: unknown): string {
  const raw = text(value)
  if (!raw) return '未记录'
  return raw.length > FINGERPRINT_PREFIX_LENGTH
    ? `${raw.slice(0, FINGERPRINT_PREFIX_LENGTH)}…`
    : raw
}

function mutationText(value: unknown): string {
  const mutation = object(value)
  const type = text(mutation.type)
  if (type === 'add-metric-synonym') {
    return `为指标「${text(mutation.metric) ?? '—'}」添加同义词「${text(mutation.synonym) ?? '—'}」`
  }
  if (type === 'add-property-synonym') {
    return `为实体「${text(mutation.entity) ?? '—'}」的字段「${text(mutation.property) ?? '—'}」添加同义词「${text(mutation.synonym) ?? '—'}」`
  }
  if (type === 'set-metric-definition') {
    const definition = object(mutation.definition)
    const parts = [`聚合 ${text(definition.agg) ?? '—'}`]
    if (text(definition.property)) parts.push(`字段 ${text(definition.property)}`)
    if (Array.isArray(definition.where) && definition.where.length > 0) {
      parts.push(`${definition.where.length} 条过滤`)
    }
    if (count(definition.scale) !== undefined) parts.push(`scale ${count(definition.scale)}`)
    if (text(definition.unit)) parts.push(`单位 ${text(definition.unit)}`)
    return `把指标「${text(mutation.metric) ?? '—'}」的定义设为：${parts.join('、')}`
  }
  return `未记录的变更类型 ${type ?? '—'}`
}

function verdictText(verdict: string): string {
  if (verdict === 'passed') return '通过'
  if (verdict === 'rejected') return '被拒'
  return '待定'
}

function ledgerContent(entry: LedgerEntry): EventContent {
  const type = text(entry.type) ?? 'unknown'
  switch (type) {
    case 'ontology/published': {
      const version = text(entry.version) ?? '未知版本'
      const parent = text(entry.parent)
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'ontology',
        title: `发布本体 ${version}`,
        detail: `本体 ${version} 已发布${parent ? `，父版本 ${parent}` : '，这是首个版本'}。原因：${reason}。`,
        facts: [`版本 ${version}`, parent ? `父版本 ${parent}` : '首个版本', `原因：${reason}`],
        tone: 'good',
      }
    }
    case 'ontology/activated': {
      const version = text(entry.version) ?? '未知版本'
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'ontology',
        title: `激活本体 ${version}`,
        detail: `本体 ${version} 被设为当前生效版本。原因：${reason}。`,
        facts: [`版本 ${version}`, `原因：${reason}`],
        tone: 'neutral',
      }
    }
    case 'candidate/proposed': {
      const candidateId = text(entry.candidateId) ?? '未知候选'
      const baseVersion = text(entry.baseVersion) ?? '未知版本'
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'evolution',
        title: '提出候选变更',
        detail: `${mutationText(entry.mutation)}。候选 ${candidateId} 基于本体 ${baseVersion}，原因：${reason}。`,
        facts: [
          `候选 ${candidateId}`,
          `基础版本 ${baseVersion}`,
          `原因：${reason}`,
          ...strings(entry.evidence).map((item) => `证据：${item}`),
        ],
        tone: 'neutral',
      }
    }
    case 'candidate/evidence_added': {
      const candidateId = text(entry.candidateId) ?? '未知候选'
      const evidence = strings(entry.evidence)
      return {
        category: 'evolution',
        title: '补充候选证据',
        detail: `为候选 ${candidateId} 追加 ${evidence.length} 条证据。`,
        facts: [`候选 ${candidateId}`, ...evidence.map((item) => `证据：${item}`)],
        tone: 'neutral',
      }
    }
    case 'candidate/evaluated': {
      const candidateId = text(entry.candidateId) ?? '未知候选'
      const verdict = text(entry.verdict) ?? '未知判定'
      const before = passRatio(entry.before)
      const after = passRatio(entry.after)
      const improvements = strings(entry.improvements)
      const regressions = strings(entry.regressions)
      return {
        category: 'evolution',
        title: `候选评测：${verdictText(verdict)}`,
        detail: `候选 ${candidateId} 的开发集门禁结果：${before} → ${after}，判定 ${verdict}。`,
        facts: [
          `判定 ${verdict}`,
          `评测前 ${before}`,
          `评测后 ${after}`,
          `改善 ${improvements.length > 0 ? improvements.join('、') : '0 条'}`,
          `回归 ${regressions.length > 0 ? regressions.join('、') : '0 条'}`,
        ],
        tone: verdict === 'passed' ? 'good' : verdict === 'rejected' ? 'bad' : 'warn',
      }
    }
    case 'candidate/promoted': {
      const candidateId = text(entry.candidateId) ?? '未知候选'
      const from = text(entry.from) ?? '未知版本'
      const to = text(entry.to) ?? '未知版本'
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'evolution',
        title: `发布本体 ${from} → ${to}`,
        detail: `候选 ${candidateId} 已发布：${mutationText(entry.mutation)}。本体从 ${from} 升级到 ${to}，原因：${reason}。`,
        facts: [
          `候选 ${candidateId}`,
          `版本 ${from} → ${to}`,
          `原因：${reason}`,
          ...strings(entry.evidence).map((item) => `证据：${item}`),
        ],
        tone: 'good',
      }
    }
    case 'candidate/invalidated': {
      const candidateId = text(entry.candidateId) ?? '未知候选'
      const previousVerdict = text(entry.previousVerdict) ?? '未知判定'
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'evolution',
        title: '候选评测失效',
        detail: `候选 ${candidateId} 的原判定 ${previousVerdict} 已失效：${reason}。需要重新评测后才能发布。`,
        facts: [`候选 ${candidateId}`, `原判定 ${previousVerdict}`, `原因：${reason}`],
        tone: 'warn',
      }
    }
    case 'evolution/rolled_back': {
      const from = text(entry.from) ?? '未知版本'
      const to = text(entry.to) ?? '未知版本'
      const reason = text(entry.reason) ?? '未填写'
      return {
        category: 'evolution',
        title: `回滚本体 ${from} → ${to}`,
        detail: `当前本体从 ${from} 回滚到 ${to}。原因：${reason}。`,
        facts: [`版本 ${from} → ${to}`, `原因：${reason}`],
        tone: 'warn',
      }
    }
    case 'holdout/evaluated': {
      const name = text(entry.name) ?? '盲留出集'
      const setVersion = text(entry.version)
      const label = setVersion ? `${name} v${setVersion}` : name
      const total = count(entry.total)
      const passed = count(entry.passed)
      const answerable = passRatio(entry.answerable)
      const clarification = passRatio(entry.clarification)
      const errors = count(entry.errors) ?? 0
      const scoringVersion = text(entry.scoringVersion)
      return {
        category: 'evaluation',
        title: `盲留出集评测 ${passed ?? '—'}/${total ?? '—'}`,
        detail: `盲留出集「${label}」的聚合结果：通过 ${passed ?? '—'}/${total ?? '—'}，可答 ${answerable}，正确澄清 ${clarification}，执行错误 ${errors}。`,
        facts: [
          `本体版本 ${text(entry.ontologyVersion) ?? '未记录'}`,
          `总计 ${passed ?? '—'}/${total ?? '—'}`,
          `可答 ${answerable}`,
          `正确澄清 ${clarification}`,
          `错误 ${errors}`,
          `题集哈希 ${shortHash(entry.sha256)}`,
          ...(scoringVersion ? [`评分版本 ${scoringVersion}`] : []),
        ],
        tone: total !== undefined && total > 0 && passed === total ? 'good' : 'warn',
      }
    }
    case 'dev-case/added':
    case 'dev-case/removed': {
      const caseId = text(entry.caseId) ?? '未知题目'
      const total = count(entry.count)
      const added = type === 'dev-case/added'
      return {
        category: 'dataset',
        title: added ? '添加开发题' : '移除开发题',
        detail: `开发集${added ? '新增' : '移除'}题目 ${caseId}${total === undefined ? '' : `，当前共 ${total} 条`}。`,
        facts: [`题目 ${caseId}`, ...(total === undefined ? [] : [`当前题数 ${total}`])],
        tone: 'neutral',
      }
    }
    case 'schema/recertified': {
      const previous = shortHash(entry.previousFingerprint)
      const next = shortHash(entry.fingerprint)
      const ontologyVersion = text(entry.ontologyVersion) ?? '未记录'
      const note = text(entry.note) ?? '未填写'
      const operator = text(entry.operator)
      return {
        category: 'source',
        title: '源结构重新认证',
        detail: `人工复核后重新认证源结构：指纹 ${previous} → ${next}，本体版本 ${ontologyVersion}。备注：${note}。${operator ? `操作者：${operator}。` : ''}`,
        facts: [
          `指纹 ${previous} → ${next}`,
          `本体版本 ${ontologyVersion}`,
          `备注：${note}`,
          ...(operator ? [`操作者：${operator}`] : []),
        ],
        tone: 'good',
      }
    }
    case 'schema/redraft_from_source': {
      const ontologyVersion = text(entry.ontologyVersion) ?? '未记录'
      const note = text(entry.note) ?? '未填写'
      const operator = text(entry.operator)
      return {
        category: 'source',
        title: '从当前源重建草稿',
        detail: `源结构变化后从当前源重建了待审核草稿；重新发布前旧认证保持失效。备注：${note}。${operator ? `操作者：${operator}。` : ''}`,
        facts: [
          `本体版本 ${ontologyVersion}`,
          `备注：${note}`,
          ...(operator ? [`操作者：${operator}`] : []),
        ],
        tone: 'warn',
      }
    }
    default: {
      const fields = Object.keys(entry).filter((key) => key !== 'type' && key !== 'at')
      return {
        category: 'other',
        title: `其他事件 · ${type}`,
        detail: `账本里有一条尚未识别的事件（原始类型 ${type}），保留原始类型与字段名供人工阅读。`,
        facts: [`原始类型 ${type}`, ...fields.slice(0, 8).map((key) => `字段 ${key}`)],
        tone: 'neutral',
      }
    }
  }
}

function devHistoryEvent(entry: EvalHistoryEntry): AuditEvent {
  const planner = entry.config.planner
  const promptVersion = entry.config.promptVersion ?? planner.promptVersion ?? '未记录'
  return {
    id: `eval:${entry.id}`,
    at: entry.at,
    category: 'evaluation',
    title: `开发集评测 ${entry.passed}/${entry.total}`,
    detail: `开发集「${entry.config.datasetLabel}」通过 ${entry.passed}/${entry.total}，本体 ${entry.ontologyVersion}。`,
    facts: [
      `本体版本 ${entry.ontologyVersion}`,
      `模型 ${planner.label}${planner.model ? ` · ${planner.model}` : ''}`,
      `prompt ${promptVersion}`,
      `题集哈希 ${shortHash(entry.config.datasetHash)}`,
    ],
    tone: entry.passed === entry.total ? 'good' : 'warn',
    source: 'eval-history',
  }
}

function timestamp(at: string): number {
  const parsed = Date.parse(at)
  return Number.isNaN(parsed) ? 0 : parsed
}

/**
 * Read-only projection of the existing append-only ledger, the development
 * rows of the evaluation history, and the current schema certification.
 * Nothing here is persisted or written back.
 */
export function buildAuditTimeline(runtime: PlatformRuntime): AuditTimeline {
  const ledger = new FileWorkspace(runtime.ctx.ontology.workspaceDir).readLedger()
  const devRuns = runtime.evalHistory.filter((entry) => entry.kind === 'dev')
  const events: AuditEvent[] = [
    ...ledger.map((entry, index): AuditEvent => ({
      id: `ledger:${index}`,
      at: text(entry.at) ?? '',
      source: 'ledger',
      ...ledgerContent(entry as LedgerEntry),
    })),
    ...devRuns.map(devHistoryEvent),
  ]
  // Holdout runs come from the ledger only: evalHistory also records them but
  // would duplicate the same event, and the ledger row is the aggregate record.
  events.sort((left, right) => timestamp(right.at) - timestamp(left.at))
  const sourceHealth = buildSchemaHealth(
    runtime.schemaCertification,
    runtime.ctx.source.snapshot(),
    runtime.ctx.ontology.current,
  )
  return {
    generatedAt: new Date().toISOString(),
    workspace: { id: runtime.id, name: runtime.name },
    sourceHealth,
    counts: {
      ledgerEvents: ledger.length,
      devRuns: devRuns.length,
      events: events.length,
    },
    events,
  }
}
