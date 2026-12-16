import type {
  Aggregation,
  DraftPatch,
  DraftTarget,
  OntologyBody,
  OntologyEntity,
  OntologyMetric,
  OntologyProperty,
} from '../domain/ontology.ts'
import { cloneOntologyBody } from '../domain/ontology.ts'
import { SemanticError, compileQuery } from './semantic-compiler.ts'

const AGGREGATIONS = new Set<Aggregation>(['sum', 'count', 'count-distinct', 'avg', 'max', 'min'])
const MAX_SYNONYMS = 40
const MAX_LABEL_LENGTH = 80
const MAX_DESCRIPTION_LENGTH = 1000

export class DraftEditError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'DraftEditError'
    this.code = code
  }
}

function assertText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new DraftEditError('INVALID_PATCH', `${field} 必须是文本。`)
  const text = value.trim()
  if (text.length === 0) throw new DraftEditError('INVALID_PATCH', `${field} 不能为空。`)
  if (text.length > max) throw new DraftEditError('INVALID_PATCH', `${field} 超过 ${max} 个字符。`)
  return text
}

function normalizeSynonyms(value: unknown): string[] {
  if (!Array.isArray(value)) throw new DraftEditError('INVALID_PATCH', 'synonyms 必须是字符串数组。')
  if (value.length > MAX_SYNONYMS) {
    throw new DraftEditError('INVALID_PATCH', `同义词最多 ${MAX_SYNONYMS} 个。`)
  }
  const seen = new Set<string>()
  const output: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') throw new DraftEditError('INVALID_PATCH', '同义词必须是文本。')
    const synonym = raw.trim()
    if (!synonym) continue
    if (synonym.length > MAX_LABEL_LENGTH) {
      throw new DraftEditError('INVALID_PATCH', `同义词不能超过 ${MAX_LABEL_LENGTH} 个字符。`)
    }
    const key = synonym.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    output.push(synonym)
  }
  return output
}

function assertAllowedKeys(target: DraftTarget, patch: DraftPatch): void {
  const allowed = new Set(target.kind === 'metric'
    ? ['label', 'description', 'synonyms', 'agg', 'property']
    : ['label', 'description', 'synonyms'])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) {
      throw new DraftEditError('INVALID_PATCH', `${target.kind} 不支持修改 ${key}。`)
    }
  }
}

function targetItem(
  body: OntologyBody,
  target: DraftTarget,
): OntologyEntity | OntologyProperty | OntologyMetric {
  if (target.kind === 'entity') {
    const entity = body.entities[target.name]
    if (!entity) throw new DraftEditError('UNKNOWN_TARGET', `找不到实体 ${target.name}。`)
    return entity
  }
  if (target.kind === 'property') {
    const property = body.entities[target.entity]?.properties[target.property]
    if (!property) {
      throw new DraftEditError('UNKNOWN_TARGET', `找不到字段 ${target.entity}.${target.property}。`)
    }
    return property
  }
  const metric = body.metrics[target.name]
  if (!metric) throw new DraftEditError('UNKNOWN_TARGET', `找不到指标 ${target.name}。`)
  return metric
}

/**
 * Apply a reviewed edit to a draft body. Only business-facing metadata and the
 * safe parts of a metric definition are mutable; table, column and join
 * structure stay owned by the evidence-backed bootstrap.
 */
export function applyDraftPatch(
  body: OntologyBody,
  target: DraftTarget,
  patch: DraftPatch,
  at: string,
): OntologyBody {
  assertAllowedKeys(target, patch)
  const next = cloneOntologyBody(body)
  const item = targetItem(next, target)
  const before = JSON.stringify(item)
  const changed: string[] = []

  if (patch.label !== undefined) {
    const label = assertText(patch.label, '业务名称', MAX_LABEL_LENGTH)
    if (item.label !== label) {
      item.label = label
      changed.push('业务名称')
    }
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== 'string') {
      throw new DraftEditError('INVALID_PATCH', '描述必须是文本。')
    }
    const description = patch.description.trim()
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new DraftEditError('INVALID_PATCH', `描述不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符。`)
    }
    const previous = item.description ?? ''
    if (previous !== description) {
      if (description) item.description = description
      else delete item.description
      changed.push('描述')
    }
  }
  if (patch.synonyms !== undefined) {
    const synonyms = normalizeSynonyms(patch.synonyms)
    if (JSON.stringify(item.synonyms) !== JSON.stringify(synonyms)) {
      item.synonyms = synonyms
      changed.push('同义词')
    }
  }

  if (target.kind === 'metric') {
    const metric = item as OntologyMetric
    if (patch.agg !== undefined) {
      if (!AGGREGATIONS.has(patch.agg)) {
        throw new DraftEditError('INVALID_PATCH', `不支持的聚合方式：${String(patch.agg)}。`)
      }
      if (metric.agg !== patch.agg) {
        metric.agg = patch.agg
        if (metric.agg === 'count' && patch.property === undefined) delete metric.property
        changed.push('聚合方式')
      }
    }
    if (patch.property !== undefined) {
      if (typeof patch.property !== 'string') {
        throw new DraftEditError('INVALID_PATCH', '指标字段必须是文本。')
      }
      const property = patch.property.trim()
      if (property && !next.entities[metric.entity]?.properties[property]) {
        throw new DraftEditError('INVALID_PATCH', `指标 ${metric.name} 在 ${metric.entity} 上没有字段 ${property}。`)
      }
      if (property) {
        if (metric.property !== property) {
          metric.property = property
          changed.push('指标字段')
        }
      } else if (metric.property !== undefined) {
        delete metric.property
        changed.push('指标字段')
      }
    }
    try {
      compileQuery(next, { metric: metric.name })
    } catch (error) {
      if (error instanceof SemanticError) {
        throw new DraftEditError('INVALID_METRIC', `指标口径无效：${error.message}`)
      }
      throw error
    }
  }

  if (JSON.stringify(item) !== before && changed.length > 0) {
    item.evidence = [
      ...(item.evidence ?? []),
      {
        kind: 'feedback',
        source: 'onboarding-review',
        detail: `${at} 人工审核修改：${changed.join('、')}。`,
      },
    ]
  }
  return next
}
