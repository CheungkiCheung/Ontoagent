import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api.ts'
import type { Aggregation, DraftPatch, DraftTarget, OnboardingDraft } from '../types.ts'
import { InlineError, Spinner } from '../components.tsx'
import { Icon } from '../icons.tsx'

const AGGREGATIONS: Array<{ value: Aggregation; label: string }> = [
  { value: 'sum', label: '求和' },
  { value: 'count', label: '计数' },
  { value: 'count-distinct', label: '去重计数' },
  { value: 'avg', label: '平均值' },
  { value: 'max', label: '最大值' },
  { value: 'min', label: '最小值' },
]

function splitSynonyms(text: string): string[] {
  return text
    .split(/[,，、;\n]/)
    .map((value) => value.trim())
    .filter((value, index, array) => value.length > 0 && array.indexOf(value) === index)
}

function targetKey(target: DraftTarget): string {
  if (target.kind === 'entity') return `entity:${target.name}`
  if (target.kind === 'metric') return `metric:${target.name}`
  return `property:${target.entity}.${target.property}`
}

function targetLabel(
  target: DraftTarget,
  draft: OnboardingDraft,
): string {
  if (target.kind === 'entity') {
    const entity = draft.body.entities[target.name]
    return `实体 · ${entity?.label ?? target.name}`
  }
  if (target.kind === 'metric') {
    const metric = draft.body.metrics[target.name]
    return `指标 · ${metric?.label ?? target.name}`
  }
  const property = draft.body.entities[target.entity]?.properties[target.property]
  return `字段 · ${draft.body.entities[target.entity]?.label ?? target.entity} / ${property?.label ?? target.property}`
}

function optionsFor(draft: OnboardingDraft): DraftTarget[] {
  const metrics = Object.values(draft.body.metrics).map((metric): DraftTarget => ({ kind: 'metric', name: metric.name }))
  const entities = Object.values(draft.body.entities).map((entity): DraftTarget => ({ kind: 'entity', name: entity.name }))
  const properties = Object.values(draft.body.entities).flatMap((entity) =>
    Object.values(entity.properties).map(
      (property): DraftTarget => ({ kind: 'property', entity: entity.name, property: property.name }),
    ),
  )
  return [...metrics, ...entities, ...properties]
}

export function DraftEditor({
  draft,
  onRefresh,
}: {
  draft: OnboardingDraft
  onRefresh: () => Promise<void>
}) {
  const options = optionsFor(draft)
  const [target, setTarget] = useState<DraftTarget | null>(options[0] ?? null)
  const [label, setLabel] = useState('')
  const [description, setDescription] = useState('')
  const [synonymText, setSynonymText] = useState('')
  const [agg, setAgg] = useState<Aggregation>('sum')
  const [property, setProperty] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const selectedKey = target ? targetKey(target) : ''
  const metric = target?.kind === 'metric' ? draft.body.metrics[target.name] : undefined
  const metricEntity = metric ? draft.body.entities[metric.entity] : undefined

  useEffect(() => {
    if (!target && options[0]) setTarget(options[0])
  }, [options, target])

  useEffect(() => {
    if (!target) return
    if (target.kind === 'entity') {
      const entity = draft.body.entities[target.name]
      if (!entity) return
      setLabel(entity.label)
      setDescription(entity.description ?? '')
      setSynonymText(entity.synonyms.join('，'))
    } else if (target.kind === 'property') {
      const prop = draft.body.entities[target.entity]?.properties[target.property]
      if (!prop) return
      setLabel(prop.label)
      setDescription(prop.description ?? '')
      setSynonymText(prop.synonyms.join('，'))
    } else {
      const currentMetric = draft.body.metrics[target.name]
      if (!currentMetric) return
      setLabel(currentMetric.label)
      setDescription(currentMetric.description ?? '')
      setSynonymText(currentMetric.synonyms.join('，'))
      setAgg(currentMetric.agg)
      setProperty(currentMetric.property ?? '')
    }
  }, [selectedKey, draft])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!target || busy) return
    setError(null)
    setNotice(null)
    if (!label.trim()) {
      setError('业务名称不能为空。')
      return
    }
    const patch: DraftPatch = {
      label: label.trim(),
      description: description.trim(),
      synonyms: splitSynonyms(synonymText),
    }
    if (target.kind === 'metric') {
      patch.agg = agg
      patch.property = property
    }
    setBusy(true)
    try {
      await api.editOnboardingDraft(target, patch)
      await onRefresh()
      setNotice('已保存到草稿，发布前不会影响任何已发布版本。')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const choose = (value: string) => {
    setTarget(JSON.parse(value) as DraftTarget)
    setNotice(null)
    setError(null)
  }

  return (
    <details className="draft-editor">
      <summary>
        <span>
          <Icon name="spark" size={15} /> 编辑业务名、同义词与指标口径
        </span>
        <small>改动先留在草稿里</small>
      </summary>
      <form className="draft-editor-body" onSubmit={(event) => void submit(event)}>
        <div className="field draft-editor-target">
          <label htmlFor="draft-edit-target">选择词项</label>
          <select
            id="draft-edit-target"
            value={target ? JSON.stringify(target) : ''}
            onChange={(event) => choose(event.target.value)}
            disabled={busy}
          >
            {options.map((option) => (
              <option key={targetKey(option)} value={JSON.stringify(option)}>
                {targetLabel(option, draft)}
              </option>
            ))}
          </select>
        </div>

        <div className="draft-editor-grid">
          <div className="field">
            <label htmlFor="draft-edit-label">业务名称</label>
            <input
              id="draft-edit-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              maxLength={80}
              disabled={busy}
            />
          </div>
          <div className="field">
            <label htmlFor="draft-edit-synonyms">同义词（逗号、顿号或换行分隔）</label>
            <input
              id="draft-edit-synonyms"
              value={synonymText}
              onChange={(event) => setSynonymText(event.target.value)}
              placeholder="例如：销售额，营业额"
              disabled={busy}
            />
          </div>
          <div className="field draft-editor-description">
            <label htmlFor="draft-edit-description">描述（可留空）</label>
            <textarea
              id="draft-edit-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={1000}
              rows={2}
              disabled={busy}
            />
          </div>
          {metric && metricEntity ? (
            <>
              <div className="field">
                <label htmlFor="draft-edit-agg">聚合方式</label>
                <select
                  id="draft-edit-agg"
                  value={agg}
                  onChange={(event) => {
                    const next = event.target.value as Aggregation
                    setAgg(next)
                    if (next === 'count') setProperty('')
                  }}
                  disabled={busy}
                >
                  {AGGREGATIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="draft-edit-property">指标字段 · {metricEntity.label}</label>
                <select
                  id="draft-edit-property"
                  value={property}
                  onChange={(event) => setProperty(event.target.value)}
                  disabled={busy || agg === 'count'}
                >
                  <option value="">不使用字段（仅计数）</option>
                  {Object.values(metricEntity.properties).map((option) => (
                    <option key={option.name} value={option.name}>
                      {option.label} · {option.name} ({option.type})
                    </option>
                  ))}
                </select>
              </div>
              <p className="draft-editor-hint draft-editor-description">
                只改聚合方式与指标字段；指标自带的 where 过滤、缩放和关系由结构推断决定，这一版尚未开放编辑。
              </p>
            </>
          ) : null}
        </div>

        <div className="onboarding-actions">
          <button type="submit" className="btn btn-secondary btn-small" disabled={busy}>
            {busy ? <Spinner label="正在保存" /> : '保存到草稿'}
            {!busy ? <Icon name="check" size={15} /> : null}
          </button>
          <span className="muted">保存时会追加一条「人工审核」证据；发布时仍然生成新的版本。</span>
        </div>
        {error ? <InlineError message={error} /> : null}
        {notice ? (
          <div className="notice" role="status">
            <Icon name="checkCircle" size={17} /> {notice}
          </div>
        ) : null}
      </form>
    </details>
  )
}
