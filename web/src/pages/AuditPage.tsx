import { useCallback, useEffect, useState } from 'react'
import { api, errorMessage } from '../api.ts'
import { EmptyState, InlineError, PageHeading, Pill, Spinner } from '../components.tsx'
import { formatDate } from '../format.ts'
import type { AuditCategory, AuditTimeline, AuditTone, PlatformState } from '../types.ts'

const CATEGORY_LABELS: Record<AuditCategory, string> = {
  source: '源结构',
  ontology: '本体',
  evolution: '演化',
  evaluation: '评测',
  dataset: '开发集',
  other: '其他',
}

const TONE_LABELS: Record<AuditTone, string> = {
  neutral: '记录',
  good: '正向',
  warn: '提醒',
  bad: '异常',
}

function fingerprintPrefix(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value
}

export function AuditPage({ state }: { state: PlatformState }) {
  const [timeline, setTimeline] = useState<AuditTimeline | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setTimeline(await api.audit())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, state])

  const health = timeline?.sourceHealth ?? state.schemaHealth
  const certified = health.status === 'certified'

  return (
    <>
      <PageHeading
        eyebrow="审计"
        title="每一次变更，都能追溯到证据"
        lede="只读投影：把现有账本、开发集评测历史和源结构认证放在同一条时间线上。不创建第二个事件存储，也不会写入任何记录。"
        actions={
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => void load()}
            disabled={loading}
          >
            {loading ? <Spinner label="刷新中" /> : '刷新时间线'}
          </button>
        }
      />

      <section
        className={`card audit-source-card ${certified ? 'certified' : 'drifted'}`}
        aria-labelledby="audit-source-title"
      >
        <div className="audit-source-head">
          <div>
            <p className="section-label">当前源结构认证 · {state.workspace.name}</p>
            <h2 id="audit-source-title">
              {certified ? '当前源结构与已认证形状一致' : '源结构已漂移，旧认证已失效'}
            </h2>
          </div>
          <Pill tone={certified ? 'green' : 'red'} dot>
            {certified ? '已认证' : '已漂移'}
          </Pill>
        </div>
        <dl className="audit-source-grid">
          <div>
            <dt>当前源指纹</dt>
            <dd>
              <code>{fingerprintPrefix(health.currentFingerprint)}</code>
            </dd>
          </div>
          <div>
            <dt>已认证指纹</dt>
            <dd>
              <code>{fingerprintPrefix(health.certifiedFingerprint)}</code>
            </dd>
          </div>
          <div>
            <dt>认证时间</dt>
            <dd>{formatDate(health.certifiedAt)}</dd>
          </div>
          <div>
            <dt>不兼容问题</dt>
            <dd>{health.compatibilityIssues.length} 处</dd>
          </div>
        </dl>
        {health.compatibilityIssues.length > 0 ? (
          <ul className="audit-source-issues">
            {health.compatibilityIssues.map((issue, index) => (
              <li key={`issue-${index}`}>{issue}</li>
            ))}
          </ul>
        ) : null}
        <p className="audit-source-note">
          {certified
            ? '漂移检测发生在读取状态时：系统每次把当前源结构与已认证形状现算比较，不会把“仍一致”写进账本。只有重新认证或从当前源重建草稿才会留下新的事件。'
            : '漂移检测本身不持久化：这里显示的是读取状态时的比较结果，而不是一条账本事件。只有重新认证或从当前源重建草稿才会有记录；请先按页面顶部提示处理，再刷新这条时间线。'}
        </p>
      </section>

      {error ? (
        <InlineError message={`读取审计时间线失败：${error}`} onRetry={() => void load()} />
      ) : null}

      {!timeline && loading ? (
        <div className="card audit-loading">
          <Spinner label="正在读取审计时间线" />
        </div>
      ) : null}

      {timeline ? (
        <>
          <div className="audit-counts">
            <div className="stat">
              <span className="stat-label">账本事件</span>
              <strong className="stat-value">{timeline.counts.ledgerEvents}</strong>
              <span className="stat-note">ledger.jsonl 中追加的记录</span>
            </div>
            <div className="stat">
              <span className="stat-label">开发集评测</span>
              <strong className="stat-value">{timeline.counts.devRuns}</strong>
              <span className="stat-note">评测历史中 kind 为 dev 的运行</span>
            </div>
            <div className="stat">
              <span className="stat-label">时间线事件</span>
              <strong className="stat-value">{timeline.counts.events}</strong>
              <span className="stat-note">账本事件与开发集评测之和</span>
            </div>
          </div>

          <section className="card audit-timeline-card" aria-labelledby="audit-timeline-title">
            <div className="card-head">
              <div>
                <p className="section-label">时间线 · 最新在前</p>
                <h2 id="audit-timeline-title">账本与开发集评测</h2>
              </div>
              <Pill tone="neutral">只读</Pill>
            </div>
            <p className="card-copy">
              账本里的每条追加记录按人类可读的方式展开；开发集运行来自评测历史中
              kind = dev 的条目。盲留出集只在账本里出现一次，且只显示聚合结果，题面与预期不会进入时间线。
            </p>

            {timeline.events.length === 0 ? (
              <EmptyState
                icon="clock"
                title="还没有审计事件"
                body="账本或开发集评测历史产生记录后，会在这里按时间倒序出现。"
              />
            ) : (
              <ol className="audit-timeline">
                {timeline.events.map((event) => (
                  <li key={event.id} className={`audit-event audit-event-${event.tone}`}>
                    <span className="audit-event-dot" aria-hidden="true" />
                    <div className="audit-event-body">
                      <div className="audit-event-meta">
                        <span className="audit-category">{CATEGORY_LABELS[event.category]}</span>
                        <span className={`audit-tone audit-tone-${event.tone}`}>
                          {TONE_LABELS[event.tone]}
                        </span>
                        <span className="audit-source">
                          {event.source === 'ledger' ? '账本' : '开发集历史'}
                        </span>
                        <time dateTime={event.at}>{formatDate(event.at)}</time>
                      </div>
                      <h3>{event.title}</h3>
                      <p className="audit-event-detail">{event.detail}</p>
                      {event.facts.length > 0 ? (
                        <ul className="audit-facts">
                          {event.facts.map((fact, index) => (
                            <li key={`${event.id}-fact-${index}`}>{fact}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      ) : null}
    </>
  )
}
