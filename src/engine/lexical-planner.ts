import type { FieldRef, OntologyMetric, OntologyProperty } from '../domain/ontology.ts'
import { fieldRef } from '../domain/ontology.ts'
import type {
  PlanResult,
  Planner,
  PlannerRequest,
  PlanningIssueCode,
  QueryFilter,
  QueryOrderBy,
  QueryPlan,
} from '../domain/query.ts'
import { MAX_QUERY_ROWS } from '../domain/query.ts'
import { preferredTimeField, reachableFrom } from './ontology-graph.ts'

/**
 * Normalise text for substring matching. This planner is deliberately small:
 * it matches reviewed business terms and explicit time phrases. It is the
 * offline baseline and the deterministic fallback when no LLM planner is set.
 */
function compact(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s_\-－—,，.。?？!！:：;；、'"“”‘’()（）]+/g, '')
}

function termsOf(metric: OntologyMetric): string[] {
  return [metric.name, metric.label, ...metric.synonyms].filter((term) => term.trim().length > 0)
}

function propertyTerms(property: OntologyProperty): string[] {
  return [property.name, property.label, ...property.synonyms].filter((term) => term.trim().length > 0)
}

function longestMatch(question: string, terms: string[]): string | undefined {
  let best: string | undefined
  for (const term of terms) {
    const needle = compact(term)
    if (!needle) continue
    if (!question.includes(needle)) continue
    if (!best || needle.length > compact(best).length) best = term
  }
  return best
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function reject(code: PlanningIssueCode, message: string, hint?: string): PlanResult {
  return { ok: false, issue: hint ? { code, message, hint } : { code, message } }
}

export class LexicalPlanner implements Planner {
  plan(request: PlannerRequest): PlanResult {
    const { question, ontology: body } = request
    const normalized = compact(question)
    if (!normalized) {
      return reject('INVALID_QUESTION', 'The question is empty.')
    }

    const metricHits: Array<{ metric: OntologyMetric; term: string; length: number }> = []
    for (const metric of Object.values(body.metrics)) {
      const term = longestMatch(normalized, termsOf(metric))
      if (term) metricHits.push({ metric, term, length: compact(term).length })
    }
    if (metricHits.length === 0) {
      return reject(
        'NO_METRIC',
        'No reviewed metric matches this question.',
        `Known metrics: ${Object.values(body.metrics).map((metric) => metric.label).join(', ')}`,
      )
    }
    const longest = Math.max(...metricHits.map((hit) => hit.length))
    const bestHits = metricHits.filter((hit) => hit.length === longest)
    if (bestHits.length > 1) {
      return reject(
        'AMBIGUOUS_METRIC',
        `"${bestHits[0]!.term}" matches more than one metric: ${bestHits.map((hit) => hit.metric.name).join(', ')}.`,
      )
    }
    const metric = bestHits[0]!.metric
    if (!body.entities[metric.entity]) {
      return reject('NO_METRIC', `Metric ${metric.name} points at an unknown entity.`)
    }
    const reachable = reachableFrom(body, metric.entity)

    const filters: QueryFilter[] = []
    const filteredFields = new Set<string>()

    // Values observed during profiling let us ground exact filters without an
    // LLM. Short values and numbers are skipped because they collide with
    // ordinary words and years. Overlapping values on one field are only
    // accepted when the longest match subsumes every shorter mention.
    for (const entity of Object.values(body.entities)) {
      if (!reachable.has(entity.name)) continue
      for (const property of Object.values(entity.properties)) {
        if (property.role !== 'dimension') continue
        const matchedValues: string[] = []
        for (const example of property.examples ?? []) {
          if (typeof example !== 'string') continue
          const needle = compact(example)
          if (needle.length < 2 || !normalized.includes(needle)) continue
          if (!matchedValues.includes(example)) matchedValues.push(example)
        }
        if (matchedValues.length === 0) continue

        const longest = [...matchedValues].sort((a, b) => compact(b).length - compact(a).length)[0]!
        const longestCompact = compact(longest)
        const remainder = normalized.replaceAll(longestCompact, '')
        for (const shorter of matchedValues) {
          if (shorter === longest) continue
          if (!longestCompact.includes(compact(shorter)) || remainder.includes(compact(shorter))) {
            return reject(
              'AMBIGUOUS_FILTER',
              `This question matches several ${property.label} values: ${matchedValues.join(', ')}.`,
              `Use one value from ${property.label} in a question.`,
            )
          }
        }
        const field = fieldRef(entity.name, property.name)
        filteredFields.add(field)
        filters.push({ field, op: 'eq', value: longest })
      }
    }

    // Explicit year and month phrases. Relative phrases fail loudly in this
    // slice rather than being silently ignored.
    const yearMonth = normalized.match(/(\d{4})年(?:(\d{1,2})月)?/)
    let timeField: FieldRef | undefined
    if (yearMonth) {
      const year = Number(yearMonth[1])
      const month = yearMonth[2] ? Number(yearMonth[2]) : undefined
      if (year < 1900 || year > 2100 || (month !== undefined && (month < 1 || month > 12))) {
        return reject('UNSUPPORTED_TIME', `The time phrase "${yearMonth[0]}" is not a valid period.`)
      }
      timeField = preferredTimeField(body, metric.entity)
      if (!timeField) {
        return reject(
          'UNSUPPORTED_TIME',
          `Metric ${metric.name} has no time field reachable without multiplying rows.`,
        )
      }
      let start: string
      let end: string
      if (month !== undefined) {
        start = `${year}-${pad2(month)}-01`
        end = month === 12 ? `${year + 1}-01-01` : `${year}-${pad2(month + 1)}-01`
      } else {
        start = `${year}-01-01`
        end = `${year + 1}-01-01`
      }
      filters.push({ field: timeField, op: 'gte', value: start })
      filters.push({ field: timeField, op: 'lt', value: end })
    } else if (/(今年|去年|明年|本月|上月|本季度|上季度|thisyear|lastyear|thismonth)/.test(normalized)) {
      return reject(
        'UNSUPPORTED_TIME',
        'Relative time phrases need the LLM planner. Use an explicit year or month in this slice.',
      )
    }

    const dimensions: FieldRef[] = []
    for (const entity of Object.values(body.entities)) {
      for (const property of Object.values(entity.properties)) {
        if (property.role !== 'dimension') continue
        const term = longestMatch(normalized, propertyTerms(property))
        if (!term) continue
        const field = fieldRef(entity.name, property.name)
        if (filteredFields.has(field)) continue
        if (!reachable.has(entity.name)) {
          return reject(
            'UNREACHABLE_FIELD',
            `"${term}" maps to ${field}, which cannot be joined to metric ${metric.name} without multiplying rows.`,
            `Ask for a metric defined on ${entity.name}, or narrow the question to a reachable dimension.`,
          )
        }
        if (!dimensions.includes(field)) dimensions.push(field)
      }
    }

    let orderBy: QueryOrderBy | undefined
    let limit: number | undefined
    const topMatch = normalized.match(/(?:前|最高的?|最多的?|最大的?|top)(\d+)个?/)
    const ascending = /(最低|最少|最小|最差|bottom)/.test(normalized)
    const descending = /(最高|最多|最大|最好|top|排名|前\d+)/.test(normalized)
    if (topMatch) {
      const candidateLimit = Number(topMatch[1])
      if (!Number.isInteger(candidateLimit) || candidateLimit < 1 || candidateLimit > MAX_QUERY_ROWS) {
        return reject('INVALID_LIMIT', `The requested row count must be from 1 to ${MAX_QUERY_ROWS}.`)
      }
      limit = candidateLimit
    }
    if (topMatch || ascending || descending) {
      orderBy = { by: 'metric', direction: ascending && !descending ? 'asc' : 'desc' }
    }

    const plan: QueryPlan = { metric: metric.name }
    if (dimensions.length > 0) plan.dimensions = dimensions
    if (filters.length > 0) plan.filters = filters
    if (orderBy) plan.orderBy = orderBy
    if (limit !== undefined) plan.limit = limit
    return { ok: true, plan }
  }
}
