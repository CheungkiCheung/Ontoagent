import type { OntologyMetric } from '../domain/ontology.ts'

/** Normalise text for deterministic business-term matching. */
export function compactTermText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s_\-－—,，.。?？!！:：;；、'"“”‘’()（）]+/g, '')
}

export function metricTerms(metric: OntologyMetric): string[] {
  return [metric.name, metric.label, ...metric.synonyms].filter((term) => compactTermText(term).length > 0)
}

/**
 * True when a reviewed metric term literally appears in the question. This is
 * the deterministic gate behind the LLM planner's strict grounding mode.
 */
export function questionMentionsMetric(question: string, metric: OntologyMetric): boolean {
  const normalised = compactTermText(question)
  return metricTerms(metric).some((term) => normalised.includes(compactTermText(term)))
}
