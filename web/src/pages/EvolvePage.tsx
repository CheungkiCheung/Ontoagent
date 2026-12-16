import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { api, errorMessage } from '../api.ts'
import type {
  Aggregation,
  AskResult,
  CandidateRecord,
  FailureView,
  MetricPredicate,
  MutationPayload,
  Ontology,
  PlatformState,
} from '../types.ts'
import { PageHeading, Pill, InlineError, Spinner } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { classNames, formatDate, formatValue } from '../format.ts'

type Route = 'overview' | 'ask' | 'ontology' | 'evolve' | 'evals' | 'settings'

const STATE_META: Record<
  CandidateRecord['state'],
  { label: string; tone: 'neutral' | 'green' | 'red' | 'blue' }
> = {
  proposed: { label: '等待评测', tone: 'neutral' },
  passed: { label: '已通过 · 待发布', tone: 'green' },
  rejected: { label: '未通过门禁', tone: 'red' },
  promoted: { label: '已发布', tone: 'blue' },
}

function failureViewMeta(status: FailureView['status']): {
  label: string
  tone: 'amber' | 'red'
} {
  if (status === 'needs-clarification') return { label: '需要澄清', tone: 'amber' }
  if (status === 'error') return { label: '执行失败', tone: 'red' }
  return { label: '回答不对', tone: 'red' }
}

function CandidatePreview({ result }: { result: AskResult }) {
  if (result.status !== 'answered') {
    return (
      <div className="failure-preview">
        <div className="failure-preview-head">
          <strong>候选回答预览</strong>
          <Pill tone={result.status === 'needs-clarification' ? 'amber' : 'red'}>
            {result.status === 'needs-clarification' ? '仍需澄清' : '执行失败'}
          </Pill>
        </div>
        <p>{result.status === 'needs-clarification' ? result.message : result.message}</p>
        <small>这个候选没有让问题得到可确认的答案，不能把它当预期结果。</small>
      </div>
    )
  }
  const scalar = result.rows.length === 1 && result.columns.length === 1
  return (
    <div className="failure-preview">
      <div className="failure-preview-head">
        <strong>候选回答预览</strong>
        <Pill tone="green" dot>已回答</Pill>
        <code>{result.ontologyVersion}</code>
      </div>
      {scalar ? (
        <div className="failure-preview-scalar">
          <strong>{formatValue(result.rows[0]![result.columns[0]!.ref])}</strong>
          <span>{result.columns[0]!.label}</span>
        </div>
      ) : (
        <div className="answer-table-wrap">
          <table className="data-table answer-table">
            <thead>
              <tr>
                {result.columns.map((column) => (
                  <th key={column.ref}>{column.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, index) => (
                <tr key={index}>
                  {result.columns.map((column) => (
                    <td key={column.ref}>{formatValue(row[column.ref])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="trace-details">
        <summary>查看候选计划与 SQL</summary>
        <pre className="code-block">{result.sql}</pre>
        <pre className="code-block">{JSON.stringify(result.plan, null, 2)}</pre>
      </details>
      <small>这是应用候选后的预览，尚未发布，也不是当前版本的回答。</small>
    </div>
  )
}

function mutationText(mutation: CandidateRecord['mutation'], ontology: Ontology | null): string {
  if (mutation.type === 'add-metric-synonym') {
    const label = ontology?.metrics[mutation.metric]?.label
    return label
      ? `给指标「${label}」增加同义词「${mutation.synonym}」`
      : `给指标 ${mutation.metric} 增加同义词「${mutation.synonym}」`
  }
  if (mutation.type === 'add-property-synonym') {
    const label = ontology?.entities[mutation.entity]?.properties[mutation.property]?.label
    return label
      ? `给字段「${label}」增加同义词「${mutation.synonym}」`
      : `给字段 ${mutation.entity}.${mutation.property} 增加同义词「${mutation.synonym}」`
  }
  const metric = ontology?.metrics[mutation.metric]
  const definition = mutation.definition
  const parts = [`聚合 ${definition.agg}`]
  if (definition.property) parts.push(`字段 ${definition.property}`)
  if (definition.where?.length) parts.push(`${definition.where.length} 条过滤`)
  if (definition.scale !== undefined) parts.push(`scale ${definition.scale}`)
  if (definition.unit) parts.push(`单位 ${definition.unit}`)
  return `修改指标「${metric?.label ?? mutation.metric}」口径：${parts.join('、')}`
}

function GateBlock({ candidate }: { candidate: CandidateRecord }) {
  if (!candidate.before || !candidate.after) {
    return <p className="gate-pending">还没有评测结果。发布前必须用开发集做一次前后对比。</p>
  }
  const before = candidate.before
  const after = candidate.after
  return (
    <div className="gate-block">
      <div className="gate-score">
        <span>变更前</span>
        <strong>
          {before.passed}
          <small>/{before.total}</small>
        </strong>
      </div>
      <span className="gate-arrow" aria-hidden="true">
        <Icon name="arrowRight" size={19} />
      </span>
      <div className={classNames('gate-score', after.passed > before.passed && 'gain')}>
        <span>变更后</span>
        <strong>
          {after.passed}
          <small>/{after.total}</small>
        </strong>
      </div>
      <div className="gate-notes">
        {candidate.improvements.length > 0 ? (
          <span className="gate-improved">
            +{candidate.improvements.length} 改进
          </span>
        ) : (
          <span className="muted">没有新增通过</span>
        )}
        {candidate.regressions.length > 0 ? (
          <span className="gate-regressed">−{candidate.regressions.length} 回归</span>
        ) : (
          <span className="muted">没有回归</span>
        )}
      </div>
    </div>
  )
}

function CandidateCard({
  candidate,
  ontology,
  busy,
  activeVersion,
  onEvaluate,
  onPromote,
  onRepropose,
}: {
  candidate: CandidateRecord
  ontology: Ontology | null
  busy: boolean
  activeVersion: string | null
  onEvaluate: () => void
  onPromote: () => void
  onRepropose: () => void
}) {
  const stale =
    (candidate.state === 'proposed' || candidate.state === 'passed') &&
    activeVersion !== null &&
    candidate.baseVersion !== activeVersion
  const meta = stale ? { label: '已过期 · 基准已变', tone: 'amber' as const } : STATE_META[candidate.state]
  const promotedVersionIsNotActive =
    candidate.state === 'promoted' &&
    candidate.promotedVersion !== undefined &&
    candidate.promotedVersion !== activeVersion
  return (
    <article className={classNames('card candidate-card', candidate.state === 'promoted' && 'candidate-promoted')}>
      <div className="candidate-head">
        <div className="candidate-title">
          <span className="candidate-id">{candidate.id.replace('c-', '')}</span>
          <h3>{mutationText(candidate.mutation, ontology)}</h3>
        </div>
        <Pill tone={meta.tone} dot>
          {meta.label}
        </Pill>
      </div>
      <p className="candidate-reason">{candidate.reason}</p>
      <div className="candidate-meta">
        <span>始于 {formatDate(candidate.createdAt)}</span>
        <span>基准 {candidate.baseVersion}</span>
        {candidate.evidence.length > 0 ? (
          <span className="candidate-evidence">
            <Icon name="lock" size={12} /> 证据 {candidate.evidence.length} 条
          </span>
        ) : (
          <span>人工提出</span>
        )}
      </div>

      <GateBlock candidate={candidate} />
      {stale ? (
        <p className="stale-note">
          当前生效版本是 {activeVersion}。这份评测基于 {candidate.baseVersion}，不能再发布或继续评测。请用当前版本重新提议。
        </p>
      ) : null}
      {candidate.state === 'rejected' ? (
        <p className="candidate-verdict">
          {candidate.regressions.length > 0
            ? `有 ${candidate.regressions.length} 条原本通过的开发题在变更后失败。系统没有发布它。`
            : '这组开发题上没有带来改进，所以没有发布。'}
        </p>
      ) : null}

      <div className="candidate-foot">
        <div className="candidate-links">
          {candidate.state === 'promoted' && candidate.promotedVersion ? (
            <>
              <Pill tone="green" dot>
                已发布为 {candidate.promotedVersion}
              </Pill>
              {promotedVersionIsNotActive ? (
                <span className="muted"> 当前生效 {activeVersion}</span>
              ) : null}
            </>
          ) : null}
          {!stale && candidate.state === 'passed' ? (
            <span className="muted">评测通过。是否发布由你决定。</span>
          ) : null}
          {!stale && candidate.state === 'proposed' ? (
            <span className="muted">用开发集跑前后对比，才能决定是否发布。</span>
          ) : null}
        </div>
        <div className="candidate-actions">
          {stale ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={onRepropose}
              disabled={busy}
            >
              {busy ? <Spinner label="重新评测中" /> : '用当前版本重新提议'}
              {!busy ? <Icon name="refresh" size={14} /> : null}
            </button>
          ) : null}
          {!stale && candidate.state === 'proposed' ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={onEvaluate}
              disabled={busy}
            >
              {busy ? <Spinner label="评测中" /> : '运行评测'}
              {!busy ? <Icon name="play" size={14} /> : null}
            </button>
          ) : null}
          {!stale && candidate.state === 'passed' ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={onPromote}
              disabled={busy}
            >
              {busy ? <Spinner label="发布中" /> : '发布为下一版本'}
              {!busy ? <Icon name="arrowRight" size={15} /> : null}
            </button>
          ) : null}
        </div>
      </div>
    </article>
  )
}

export function EvolvePage({
  state,
  ontology,
  onRefresh,
  onNavigate,
}: {
  state: PlatformState
  ontology: Ontology | null
  onRefresh: () => Promise<void>
  onNavigate: (route: Route) => void
}) {
  const [target, setTarget] = useState('')
  const [synonym, setSynonym] = useState('')
  const [reason, setReason] = useState('')
  const [formBusy, setFormBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyCandidate, setBusyCandidate] = useState<{
    id: string
    action: 'evaluate' | 'promote' | 'repropose'
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failureBusy, setFailureBusy] = useState<string | null>(null)
  const [failureError, setFailureError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ failureId: string; result: AskResult } | null>(null)
  const [definitionMetric, setDefinitionMetric] = useState('')
  const [definitionAgg, setDefinitionAgg] = useState<Aggregation>('sum')
  const [definitionProperty, setDefinitionProperty] = useState('')
  const [definitionWhere, setDefinitionWhere] = useState('[]')
  const [definitionScale, setDefinitionScale] = useState('')
  const [definitionUnit, setDefinitionUnit] = useState('')
  const [definitionReason, setDefinitionReason] = useState('')
  const [definitionBusy, setDefinitionBusy] = useState(false)
  const [definitionError, setDefinitionError] = useState<string | null>(null)

  useEffect(() => {
    if (target || !ontology) return
    const names = Object.keys(ontology.metrics)
    const preferred = names.includes('revenue') ? 'revenue' : names[0]
    if (preferred) setTarget(`metric:${preferred}`)
  }, [ontology, target])

  const candidates = state.candidates
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const selectedDefinitionMetric = definitionMetric ? ontology?.metrics[definitionMetric] : undefined
  const selectedDefinitionEntity = selectedDefinitionMetric
    ? ontology?.entities[selectedDefinitionMetric.entity]
    : undefined

  const runCandidateAction = async (
    candidateId: string,
    action: 'evaluate' | 'promote',
  ) => {
    setError(null)
    setNotice(null)
    setBusyCandidate({ id: candidateId, action })
    try {
      if (action === 'evaluate') await api.evaluate(candidateId)
      else await api.promote(candidateId)
      await onRefresh()
      setNotice(action === 'evaluate' ? '评测完成，结果已更新。' : '变更已发布为新的本体版本。')
    } catch (cause) {
      setError(errorMessage(cause))
      await onRefresh()
    } finally {
      setBusyCandidate(null)
    }
  }

  const reproposeCandidate = async (candidate: CandidateRecord) => {
    setError(null)
    setNotice(null)
    setBusyCandidate({ id: candidate.id, action: 'repropose' })
    try {
      const proposed = await api.propose({
        mutation: candidate.mutation,
        reason: candidate.reason,
        evidence: candidate.evidence,
      })
      await onRefresh()
      setNotice('已基于当前版本重新创建候选，正在用开发集评测…')
      const evaluated = await api.evaluate(proposed.candidate.id)
      await onRefresh()
      setNotice(
        evaluated.candidate.state === 'passed'
          ? '重新提议的候选已通过评测。'
          : '重新提议的候选没有通过门禁。',
      )
    } catch (cause) {
      setError(errorMessage(cause))
      await onRefresh()
    } finally {
      setBusyCandidate(null)
    }
  }

  const submitProposal = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setFormError(null)
    setNotice(null)
    if (!target) {
      setFormError('请选择要给哪个指标或字段增加同义词。')
      return
    }
    if (!synonym.trim()) {
      setFormError('请填写新的业务说法。')
      return
    }
    let mutation: MutationPayload
    if (target.startsWith('metric:')) {
      mutation = {
        type: 'add-metric-synonym',
        metric: target.slice('metric:'.length),
        synonym: synonym.trim(),
      }
    } else {
      const [entity, property] = target.slice('property:'.length).split('.')
      mutation = {
        type: 'add-property-synonym',
        entity: entity ?? '',
        property: property ?? '',
        synonym: synonym.trim(),
      }
    }

    setFormBusy(true)
    let proposedId: string | null = null
    try {
      const proposed = await api.propose({
        mutation,
        reason: reason.trim() || '在改进中心登记的业务别名',
        evidence: [],
      })
      proposedId = proposed.candidate.id
      await onRefresh()
      setNotice('候选已创建，正在用开发集做前后评测…')
      const evaluated = await api.evaluate(proposedId)
      await onRefresh()
      setNotice(
        evaluated.candidate.state === 'passed'
          ? '评测通过。现在可以发布为新的本体版本。'
          : '评测完成，但这次变更没有通过门禁。',
      )
      setSynonym('')
      setReason('')
    } catch (cause) {
      setFormError(errorMessage(cause))
      if (proposedId) await onRefresh()
    } finally {
      setFormBusy(false)
    }
  }

  const chooseDefinitionMetric = (name: string) => {
    setDefinitionMetric(name)
    setDefinitionError(null)
    const metric = ontology?.metrics[name]
    if (!metric) return
    setDefinitionAgg(metric.agg)
    setDefinitionProperty(metric.property ?? '')
    setDefinitionWhere(JSON.stringify(metric.where ?? [], null, 2))
    setDefinitionScale(metric.scale === undefined ? '' : String(metric.scale))
    setDefinitionUnit(metric.unit ?? '')
  }

  const submitDefinition = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setDefinitionError(null)
    setNotice(null)
    if (!definitionMetric) {
      setDefinitionError('请选择要修改口径的指标。')
      return
    }
    let where: MetricPredicate[] = []
    if (definitionWhere.trim()) {
      try {
        where = JSON.parse(definitionWhere) as MetricPredicate[]
      } catch {
        setDefinitionError('where 过滤不是有效的 JSON。')
        return
      }
      if (!Array.isArray(where)) {
        setDefinitionError('where 过滤必须是 JSON 数组。')
        return
      }
    } else {
      where = []
    }
    let scale: number | undefined
    if (definitionScale.trim()) {
      scale = Number(definitionScale)
      if (!Number.isFinite(scale)) {
        setDefinitionError('scale 必须是有效数字。')
        return
      }
    }
    const mutation: MutationPayload = {
      type: 'set-metric-definition',
      metric: definitionMetric,
      definition: {
        agg: definitionAgg,
        ...(definitionProperty ? { property: definitionProperty } : {}),
        ...(where.length > 0 ? { where } : {}),
        ...(scale !== undefined ? { scale } : {}),
        ...(definitionUnit.trim() ? { unit: definitionUnit.trim() } : {}),
      },
    }
    setDefinitionBusy(true)
    let proposedId: string | null = null
    try {
      const proposed = await api.propose({
        mutation,
        reason: definitionReason.trim() || '在改进中心修改的指标口径',
        evidence: [],
      })
      proposedId = proposed.candidate.id
      await onRefresh()
      setNotice('口径候选已创建，正在用开发集做前后评测…')
      const evaluated = await api.evaluate(proposedId)
      await onRefresh()
      setNotice(
        evaluated.candidate.state === 'passed'
          ? '口径候选通过开发集门禁。现在可以发布为新的本体版本。'
          : '口径候选已评测，但没有通过门禁。',
      )
      setDefinitionReason('')
    } catch (cause) {
      setDefinitionError(errorMessage(cause))
      if (proposedId) await onRefresh()
    } finally {
      setDefinitionBusy(false)
    }
  }

  const proposeFromFailure = async (failure: FailureView) => {
    setFailureError(null)
    setNotice(null)
    setFailureBusy(failure.id)
    try {
      const proposed = await api.proposeFailure(failure.id)
      await onRefresh()
      setNotice('已从失败问题生成候选，正在用开发集做前后评测…')
      const evaluated = await api.evaluate(proposed.candidate.id)
      await onRefresh()
      setNotice(
        evaluated.candidate.state === 'passed'
          ? '候选通过开发集门禁。现在可以发布为新的本体版本。'
          : '候选已评测，但没有通过门禁。',
      )
    } catch (cause) {
      setFailureError(errorMessage(cause))
      await onRefresh()
    } finally {
      setFailureBusy(null)
    }
  }

  const dismissFailure = async (failure: FailureView) => {
    setFailureError(null)
    setNotice(null)
    setFailureBusy(failure.id)
    try {
      await api.dismissFailure(failure.id)
      await onRefresh()
      setNotice('已忽略这条失败记录。')
    } catch (cause) {
      setFailureError(errorMessage(cause))
    } finally {
      setFailureBusy(null)
    }
  }

  const previewFailure = async (failure: FailureView) => {
    setFailureError(null)
    setNotice(null)
    setFailureBusy(failure.id)
    try {
      const response = await api.previewFailureSolution(failure.id)
      setPreview({ failureId: failure.id, result: response.preview })
    } catch (cause) {
      setFailureError(errorMessage(cause))
    } finally {
      setFailureBusy(null)
    }
  }

  const confirmPreview = async (failure: FailureView) => {
    if (!preview || preview.failureId !== failure.id || preview.result.status !== 'answered') return
    setFailureError(null)
    setNotice(null)
    setFailureBusy(failure.id)
    try {
      const existing = state.dev.cases.find(
        (testCase) => testCase.question.trim().toLowerCase() === failure.question.trim().toLowerCase(),
      )
      const expected = preview.result.rows
      if (
        existing &&
        (existing.expectClarification ||
          JSON.stringify(existing.expected ?? []) !== JSON.stringify(expected))
      ) {
        throw new Error('这个问题已有开发题，但预期结果与候选预览不同。请先到「评测」页移除旧开发题，再回来确认。')
      }
      if (!existing) await api.addDevCase({ question: failure.question, expected })
      const proposed = await api.proposeFailure(failure.id)
      await onRefresh()
      setNotice('已确认候选答案并固定为开发题，正在用开发集评测…')
      const evaluated = await api.evaluate(proposed.candidate.id)
      await onRefresh()
      setPreview(null)
      setNotice(
        evaluated.candidate.state === 'passed'
          ? '候选通过开发集门禁。现在可以发布为新的本体版本。'
          : '候选已评测，但没有通过门禁。',
      )
    } catch (cause) {
      setFailureError(errorMessage(cause))
      await onRefresh()
    } finally {
      setFailureBusy(null)
    }
  }

  return (
    <>
      <PageHeading
        eyebrow="自进化"
        title="把一次失败，变成一个可验证的改进"
        lede="每个候选先写清类型和理由，再用开发集做前后对比。没有通过的回归不发布，发布后也能回滚。"
        actions={
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void onRefresh()}>
            <Icon name="refresh" size={15} /> 刷新
          </button>
        }
      />

      <div className="evolve-summary">
        <div className="evolve-summary-main">
          <span className="evolve-orbit" aria-hidden="true">
            <Icon name="evolve" size={22} />
          </span>
          <div>
            <p className="section-label">当前方式</p>
            <h2>评测通过，再等你发布</h2>
            <p>系统不会自动改写已经上线的口径。低风险变更也要先看到前后结果和回归记录。</p>
          </div>
        </div>
        <button type="button" className="text-button" onClick={() => onNavigate('evals')}>
          查看开发集 <Icon name="arrowRight" size={14} />
        </button>
      </div>

      {error ? <InlineError message={error} onRetry={() => void onRefresh()} /> : null}
      {notice ? (
        <div className="notice" role="status">
          <Icon name="checkCircle" size={17} /> {notice}
        </div>
      ) : null}

      <section className="card failure-inbox">
        <div className="card-head">
          <div>
            <p className="section-label">失败收件箱</p>
            <h2>最近没能回答好的问题</h2>
          </div>
          <Pill tone={state.failures.length > 0 ? 'amber' : 'neutral'}>{state.failures.length} 条</Pill>
        </div>
        <p className="card-copy">
          需要澄清和执行失败会自动记进来；回答不对时可在提问卡片下标记。选择一条失败，系统会给出有证据的候选，它仍要过工作区开发集门禁。
        </p>
        {failureError ? <InlineError message={failureError} /> : null}
        {state.failures.length === 0 ? (
          <p className="failure-empty">目前没有未处理的失败记录。</p>
        ) : (
          <ul className="failure-list">
            {state.failures.map((failure) => {
              const meta = failureViewMeta(failure.status)
              return (
                <li key={failure.id} className="failure-item">
                  <div className="failure-main">
                    <p>{failure.question}</p>
                    <div className="failure-meta">
                      <Pill tone={meta.tone}>{meta.label}</Pill>
                      {failure.code ? <code>{failure.code}</code> : null}
                      <span>
                        {failure.count} 次 · 最近 {formatDate(failure.lastSeenAt)}
                      </span>
                      {failure.lastCandidateId ? (
                        <span>已生成候选 {failure.lastCandidateId}</span>
                      ) : null}
                    </div>
                    {failure.suggestion ? (
                      <p className="failure-suggestion">
                        <Icon name="spark" size={14} /> {failure.suggestion.summary}
                      </p>
                    ) : (
                      <p className="failure-suggestion muted">
                        这条失败暂时没有确定的自动建议；可以在下面的表单里登记一个业务说法。
                      </p>
                    )}
                    {preview?.failureId === failure.id ? (
                      <div>
                        <CandidatePreview result={preview.result} />
                        {preview.result.status === 'answered' ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-small failure-preview-confirm"
                            onClick={() => void confirmPreview(failure)}
                            disabled={failureBusy !== null}
                          >
                            {failureBusy === failure.id
                              ? <Spinner label="正在应用并评测" />
                              : '确认这个答案，固定为开发题并评测'}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="failure-actions">
                    {failure.suggestion ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => void previewFailure(failure)}
                          disabled={failureBusy !== null}
                        >
                          预览候选回答
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => void proposeFromFailure(failure)}
                          disabled={failureBusy !== null}
                        >
                          {failureBusy === failure.id ? <Spinner label="正在评测" /> : '直接生成候选并评测'}
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="text-button muted-button"
                      onClick={() => void dismissFailure(failure)}
                      disabled={failureBusy !== null}
                    >
                      忽略
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="card definition-form-card">
        <div className="card-head">
          <div>
            <p className="section-label">指标口径变更</p>
            <h2>改聚合、字段或过滤，也必须过门禁</h2>
          </div>
          <Pill tone="amber">高风险</Pill>
        </div>
        <p className="card-copy">
          修改的是类型化定义，不是 SQL。candidate 仍会在开发集上做前后评测，盲留出集不参与；发布后可以回滚。
        </p>
        <form className="improve-form" onSubmit={(event) => void submitDefinition(event)}>
          <div className="field field-grow">
            <label htmlFor="definition-metric">改哪个指标？</label>
            <select
              id="definition-metric"
              value={definitionMetric}
              onChange={(event) => chooseDefinitionMetric(event.target.value)}
              disabled={definitionBusy || !ontology}
            >
              <option value="">选择指标</option>
              {ontology
                ? Object.values(ontology.metrics).map((metric) => (
                    <option key={metric.name} value={metric.name}>
                      {metric.label} · {metric.name}
                    </option>
                  ))
                : null}
            </select>
          </div>
          <div className="field">
            <label htmlFor="definition-reason">为什么改？</label>
            <input
              id="definition-reason"
              value={definitionReason}
              onChange={(event) => setDefinitionReason(event.target.value)}
              placeholder="例如：平均库存量而不是合计"
              disabled={definitionBusy}
            />
          </div>
          {selectedDefinitionMetric ? (
            <>
              <div className="field">
                <label htmlFor="definition-agg">聚合方式</label>
                <select
                  id="definition-agg"
                  value={definitionAgg}
                  onChange={(event) => {
                    const next = event.target.value as Aggregation
                    setDefinitionAgg(next)
                    if (next === 'count') setDefinitionProperty('')
                  }}
                  disabled={definitionBusy}
                >
                  {['sum', 'count', 'count-distinct', 'avg', 'max', 'min'].map((value) => (
                    <option key={value} value={value}>{value}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="definition-property">指标字段</label>
                <select
                  id="definition-property"
                  value={definitionProperty}
                  onChange={(event) => setDefinitionProperty(event.target.value)}
                  disabled={definitionBusy || definitionAgg === 'count'}
                >
                  <option value="">不使用字段（仅计数）</option>
                  {selectedDefinitionEntity
                    ? Object.values(selectedDefinitionEntity.properties).map((property) => (
                        <option key={property.name} value={property.name}>
                          {property.label} · {property.name} ({property.type})
                        </option>
                      ))
                    : null}
                </select>
              </div>
              <div className="field">
                <label htmlFor="definition-unit">单位</label>
                <input
                  id="definition-unit"
                  value={definitionUnit}
                  onChange={(event) => setDefinitionUnit(event.target.value)}
                  placeholder="例如：件、次、元"
                  disabled={definitionBusy}
                />
              </div>
              <div className="field">
                <label htmlFor="definition-scale">scale</label>
                <input
                  id="definition-scale"
                  value={definitionScale}
                  onChange={(event) => setDefinitionScale(event.target.value)}
                  placeholder="例如 0.01"
                  inputMode="decimal"
                  disabled={definitionBusy}
                />
              </div>
              <div className="field field-full">
                <label htmlFor="definition-where">where 过滤（JSON 数组；留空表示没有）</label>
                <textarea
                  id="definition-where"
                  value={definitionWhere}
                  onChange={(event) => setDefinitionWhere(event.target.value)}
                  rows={2}
                  disabled={definitionBusy}
                />
                <p className="eval-set-hint">
                  只接受 eq / in 的结构化过滤。当前口径：{JSON.stringify(selectedDefinitionMetric.where ?? [])}
                </p>
              </div>
            </>
          ) : null}
          <div className="improve-actions">
            <button
              type="submit"
              className="btn btn-secondary"
              disabled={definitionBusy || !ontology}
            >
              {definitionBusy ? <Spinner label="正在评测" /> : '提议口径候选并评测'}
              {!definitionBusy ? <Icon name="arrowRight" size={16} /> : null}
            </button>
            <p>
              会用 <strong>{state.dev.cases.length} 条开发题</strong>做变更前后对比，不会使用盲留出集。
            </p>
          </div>
          {definitionError ? <div className="field-error field-full">{definitionError}</div> : null}
        </form>
      </section>

      <section className="card improve-form-card">
        <div className="card-head">
          <div>
            <p className="section-label">登记业务说法</p>
            <h2>给已复核的词项加一个别名</h2>
          </div>
          <Pill tone="amber">人工提议</Pill>
        </div>
        <form className="improve-form" onSubmit={(event) => void submitProposal(event)}>
          <div className="field">
            <label htmlFor="improve-target">给哪一项增加同义词？</label>
            <select
              id="improve-target"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              disabled={formBusy}
            >
              <option value="">选择指标或字段</option>
              {ontology ? (
                <optgroup label="指标（带聚合口径）">
                  {Object.values(ontology.metrics).map((metric) => (
                    <option key={metric.name} value={`metric:${metric.name}`}>
                      {metric.label} · {metric.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {ontology
                ? Object.values(ontology.entities).map((entity) => (
                    <optgroup key={entity.name} label={`字段 · ${entity.label}`}>
                      {Object.values(entity.properties).map((property) => (
                        <option
                          key={`property:${entity.name}.${property.name}`}
                          value={`property:${entity.name}.${property.name}`}
                        >
                          {property.label} · {entity.name}.{property.name}
                        </option>
                      ))}
                    </optgroup>
                  ))
                : null}
            </select>
          </div>
          <div className="field field-grow">
            <label htmlFor="improve-synonym">新的业务说法</label>
            <input
              id="improve-synonym"
              type="text"
              value={synonym}
              onChange={(event) => setSynonym(event.target.value)}
              placeholder="例如：销售额"
              maxLength={80}
              disabled={formBusy}
            />
          </div>
          <div className="field field-full">
            <label htmlFor="improve-reason">为什么它应该被接受？</label>
            <input
              id="improve-reason"
              type="text"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="例如：业务团队一直用「销售额」指订单金额"
              maxLength={240}
              disabled={formBusy}
            />
          </div>
          <div className="improve-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={formBusy || !ontology || !target || synonym.trim().length === 0}
            >
              {formBusy ? <Spinner label="正在评测" /> : '提议并评测'}
              {!formBusy ? <Icon name="arrowRight" size={16} /> : null}
            </button>
            <p>
              会用 <strong>{state.dev.cases.length} 条开发题</strong>做变更前后对比，不会使用盲留出集。通过后仍需你确认发布。
            </p>
          </div>
          {formError ? <div className="field-error field-full">{formError}</div> : null}
        </form>
      </section>

      <div className="section-heading-row">
        <div>
          <p className="section-label">候选变更</p>
          <h2>已提出的改进</h2>
        </div>
        <span className="muted">{candidates.length} 个候选</span>
      </div>

      {candidates.length === 0 ? (
        <div className="card empty-simple evolve-empty">
          <span className="empty-icon">
            <Icon name="evolve" size={22} />
          </span>
          <h3>还没有候选变更</h3>
          <p>先在上面的表单登记一个业务别名，或者运行开发集评测，从失败问题出发。</p>
        </div>
      ) : (
        <div className="candidate-list">
          {candidates.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              ontology={ontology}
              busy={busyCandidate?.id === candidate.id}
              activeVersion={state.ontology?.version ?? null}
              onEvaluate={() => void runCandidateAction(candidate.id, 'evaluate')}
              onPromote={() => void runCandidateAction(candidate.id, 'promote')}
              onRepropose={() => void reproposeCandidate(candidate)}
            />
          ))}
        </div>
      )}
    </>
  )
}
