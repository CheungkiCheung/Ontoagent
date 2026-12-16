import { useEffect, useRef, useState } from 'react'
import { api, errorMessage } from '../api.ts'
import type { AskResult, AskSeed, PlatformState } from '../types.ts'
import { PageHeading, Pill, Spinner } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { classNames, formatNumber, formatValue } from '../format.ts'

type Route = 'overview' | 'ask' | 'ontology' | 'evolve' | 'evals' | 'settings'

interface ChatEntry {
  id: string
  askedAt: string
  result: AskResult
}

const STORAGE_PREFIX = 'ontoagent.ask.v2'

function storageKey(workspaceId: string): string {
  return `${STORAGE_PREFIX}:${workspaceId}`
}

function loadEntries(workspaceId: string): ChatEntry[] {
  try {
    const raw = localStorage.getItem(storageKey(workspaceId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as ChatEntry[]).slice(0, 12) : []
  } catch {
    return []
  }
}

function isScalarAnswer(result: Extract<AskResult, { status: 'answered' }>): boolean {
  return result.rows.length === 1 && result.columns.length === 1
}

function TraceDetails({ result }: { result: Extract<AskResult, { status: 'answered' }> }) {
  return (
    <details className="trace-details">
      <summary>
        <span className="trace-summary-main">
          <Icon name="filter" size={15} />
          查看依据与 SQL
        </span>
        <span className="trace-summary-meta">
          {result.columns.length} 列 · {result.latencyMs} ms
          <Icon name="chevronRight" size={15} className="trace-chevron" />
        </span>
      </summary>
      <div className="trace-body">
        <div className="trace-grid">
          <div>
            <p className="trace-label">指标</p>
            <code>{result.plan.metric}</code>
          </div>
          <div>
            <p className="trace-label">本体版本</p>
            <code>{result.ontologyVersion}</code>
          </div>
          <div>
            <p className="trace-label">维度</p>
            <code>{result.plan.dimensions?.join(', ') || '无'}</code>
          </div>
          <div>
            <p className="trace-label">过滤</p>
            <code>{result.plan.filters?.length ?? 0} 条</code>
          </div>
        </div>
        <p className="trace-label">SQL</p>
        <pre className="code-block">{result.sql}</pre>
        <p className="trace-label">参数</p>
        <pre className="code-block">{JSON.stringify(result.params)}</pre>
        <p className="trace-label">计划</p>
        <pre className="code-block">{JSON.stringify(result.plan, null, 2)}</pre>
      </div>
    </details>
  )
}

function AnsweredResult({
  result,
  onNavigate,
}: {
  result: Extract<AskResult, { status: 'answered' }>
  onNavigate: (route: Route) => void
}) {
  const scalar = isScalarAnswer(result)
  return (
    <div className="answer-body">
      <div className="answer-status-row">
        <Pill tone="green" dot>
          已回答
        </Pill>
        <span className="answer-status-meta">
          本体 {result.ontologyVersion} · {result.rows.length} 行结果
        </span>
      </div>

      {scalar ? (
        <div className="answer-scalar">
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
                  {result.columns.map((column) => {
                    const value = row[column.ref]
                    return (
                      <td
                        key={column.ref}
                        className={typeof value === 'number' ? 'numeric' : undefined}
                      >
                        {formatValue(value)}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <TraceDetails result={result} />
      <button type="button" className="text-button answer-more" onClick={() => onNavigate('ontology')}>
        查看这个指标的定义 <Icon name="arrowRight" size={14} />
      </button>
    </div>
  )
}

function ClarificationResult({ result }: { result: Extract<AskResult, { status: 'needs-clarification' }> }) {
  return (
    <div className="answer-body">
      <div className="answer-status-row">
        <Pill tone="amber" dot>
          需要澄清
        </Pill>
        <code className="answer-code">{result.code}</code>
      </div>
      <div className="clarify-block">
        <span className="clarify-icon" aria-hidden="true">
          <Icon name="alert" size={20} />
        </span>
        <div>
          <h3>我还不能可靠地回答这个问题</h3>
          <p>{result.message}</p>
          {result.hint ? <p className="clarify-hint">{result.hint}</p> : null}
        </div>
      </div>
      <p className="clarify-next">
        如果这是团队在用的业务说法，可以在改进中心把它登记为已复核的同义词。登记前系统不会猜 SQL。
      </p>
    </div>
  )
}

function ErrorResult({ result }: { result: Extract<AskResult, { status: 'error' }> }) {
  return (
    <div className="answer-body">
      <div className="answer-status-row">
        <Pill tone="red" dot>
          执行失败
        </Pill>
        <code className="answer-code">{result.code}</code>
      </div>
      <div className="error-block">
        <span className="clarify-icon" aria-hidden="true">
          <Icon name="alert" size={20} />
        </span>
        <div>
          <h3>这次没有生成可执行的答案</h3>
          <p>{result.message}</p>
        </div>
      </div>
    </div>
  )
}

export function AskPage({
  state,
  seed,
  onRefresh,
  onNavigate,
}: {
  state: PlatformState
  seed?: AskSeed
  onRefresh: () => Promise<void>
  onNavigate: (route: Route) => void
}) {
  const workspaceId = state.workspace.id
  const [entries, setEntries] = useState<ChatEntry[]>(() => loadEntries(workspaceId))
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [devCaseBusy, setDevCaseBusy] = useState<string | null>(null)
  const [devCaseNotice, setDevCaseNotice] = useState<string | null>(null)
  const [devCaseError, setDevCaseError] = useState<string | null>(null)
  const [wrongBusy, setWrongBusy] = useState<string | null>(null)
  const [failureNotice, setFailureNotice] = useState<string | null>(null)
  const [failureError, setFailureError] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const lastSeed = useRef(0)

  useEffect(() => {
    if (!seed || seed.nonce === lastSeed.current) return
    lastSeed.current = seed.nonce
    if (seed.question) {
      setInput(seed.question)
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(seed.question.length, seed.question.length)
    }
  }, [seed])

  useEffect(() => {
    try {
      localStorage.setItem(storageKey(workspaceId), JSON.stringify(entries.slice(0, 12)))
    } catch {
      // Conversation history is a convenience; the server remains the source of truth.
    }
  }, [entries, workspaceId])

  const submit = async (question = input) => {
    const trimmed = question.trim()
    if (!trimmed || busy) return
    setSubmitError(null)
    setBusy(true)
    try {
      const result = await api.ask(trimmed)
      setEntries((current) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          askedAt: new Date().toISOString(),
          result,
        },
        ...current,
      ].slice(0, 12))
      if (result.status === 'answered') setInput('')
      await onRefresh()
    } catch (error) {
      setSubmitError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const clearHistory = () => {
    if (!window.confirm('清空这个工作区在这台设备上的问答记录？服务端历史不受影响。')) return
    setEntries([])
    try {
      localStorage.removeItem(storageKey(workspaceId))
    } catch {
      // ignore storage failures
    }
  }

  const isDevCase = (question: string): boolean =>
    state.dev.cases.some(
      (testCase) => testCase.question.trim().toLowerCase() === question.trim().toLowerCase(),
    )

  const addDevCaseFor = async (entry: ChatEntry) => {
    const result = entry.result
    if (result.status === 'error' || devCaseBusy) return
    setDevCaseError(null)
    setDevCaseNotice(null)
    setDevCaseBusy(entry.id)
    try {
      const response = await api.addDevCase(
        result.status === 'answered'
          ? { question: result.question, expected: result.rows }
          : {
              question: result.question,
              expectClarification: true,
              acceptableCodes: [result.code],
            },
      )
      setDevCaseNotice(
        `已加入开发题。这个工作区现在有 ${response.cases.length} 条开发题，后续本体改动会用它做门禁。`,
      )
      await onRefresh()
    } catch (error) {
      setDevCaseError(errorMessage(error))
    } finally {
      setDevCaseBusy(null)
    }
  }

  const markWrongAnswer = async (entry: ChatEntry) => {
    const result = entry.result
    if (result.status !== 'answered' || wrongBusy) return
    setFailureError(null)
    setFailureNotice(null)
    setWrongBusy(entry.id)
    try {
      await api.recordWrongAnswer(result.question)
      await onRefresh()
      setFailureNotice('已记入失败收件箱。到「改进」页可以看到它和相关候选变更。')
    } catch (error) {
      setFailureError(errorMessage(error))
    } finally {
      setWrongBusy(null)
    }
  }

  return (
    <>
      <PageHeading
        eyebrow="提问与取证"
        title="今天想了解什么？"
        lede="用日常业务语言提问。答案会标明本体版本；点开依据可以看到指标、过滤和实际执行的 SQL。"
        actions={
          entries.length > 0 ? (
            <button type="button" className="text-button muted-button" onClick={clearHistory}>
              清空本机记录
            </button>
          ) : undefined
        }
      />

      <form
        className="ask-composer card"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <div className="composer-top">
          <span className="composer-icon" aria-hidden="true">
            <Icon name="ask" size={20} />
          </span>
          <textarea
            ref={inputRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void submit()
              }
            }}
            rows={2}
            maxLength={2000}
            placeholder={
              state.suggestions[0]
                ? `例如：${state.suggestions[0]}`
                : state.ontology
                  ? '用业务语言提问'
                  : '先到「数据源」审核并发布本体'
            }
            aria-label="输入业务问题"
            disabled={busy}
          />
        </div>
        <div className="composer-foot">
          <span className="composer-note">
            <Icon name="shield" size={14} />
            只读执行 · 值用参数绑定 · 不生成任意 SQL
          </span>
          <button
            type="submit"
            className="btn btn-primary btn-small composer-submit"
            disabled={busy || input.trim().length === 0}
          >
            {busy ? <Spinner label="正在规划" /> : '提问'}
            {!busy ? <Icon name="arrowRight" size={15} /> : null}
          </button>
        </div>
      </form>

      {state.suggestions.length > 0 ? (
        <div className="ask-suggestions" aria-label="建议问题">
          <span className="suggestion-caption">试一个</span>
          {state.suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="suggestion"
              onClick={() => {
                setInput(suggestion)
                inputRef.current?.focus()
              }}
              disabled={busy}
            >
              {suggestion}
            </button>
          ))}
        </div>
      ) : null}

      {submitError ? <div className="ask-error"><Icon name="alert" size={17} /> {submitError}</div> : null}
      {devCaseNotice ? (
        <div className="notice" role="status">
          <Icon name="checkCircle" size={17} /> {devCaseNotice}
        </div>
      ) : null}
      {devCaseError ? (
        <div className="ask-error">
          <Icon name="alert" size={17} /> {devCaseError}
        </div>
      ) : null}
      {failureNotice ? (
        <div className="notice" role="status">
          <Icon name="checkCircle" size={17} /> {failureNotice}
        </div>
      ) : null}
      {failureError ? (
        <div className="ask-error">
          <Icon name="alert" size={17} /> {failureError}
        </div>
      ) : null}

      {busy ? (
        <section className="card chat-entry thinking-card" aria-live="polite">
          <span className="thinking-pulse" aria-hidden="true" />
          <div>
            <strong>{input.trim() || '正在理解问题'}</strong>
            <p>正在读取本体、评估词项并编译计划…</p>
          </div>
        </section>
      ) : null}

      {entries.length === 0 && !busy ? (
        <section className="ask-welcome">
          <div className="ask-welcome-rule" />
          <p>
            每个答案都会记录<strong>用的哪一版本体</strong>、<strong>哪些口径</strong>和
            <strong>实际执行的 SQL</strong>。没有把握的问题会被明确标成“需要澄清”。
          </p>
          <div className="ask-welcome-stats">
            <span>
              <strong>{state.dev.cases.length}</strong>
              条开发题
            </span>
            <span>
              <strong>{state.ontology?.version ?? '—'}</strong>
              当前本体
            </span>
            <span>
              <strong>{state.planner.label}</strong>
              当前规划器
            </span>
          </div>
        </section>
      ) : null}

      <div className="chat-list">
        {entries.map((entry) => (
          <article className="chat-entry card" key={entry.id}>
            <div className="chat-question">
              <span className="chat-question-avatar" aria-hidden="true">
                <Icon name="ask" size={16} />
              </span>
              <p>{entry.result.question}</p>
            </div>
            {entry.result.status === 'answered' ? (
              <AnsweredResult result={entry.result} onNavigate={onNavigate} />
            ) : entry.result.status === 'needs-clarification' ? (
              <ClarificationResult result={entry.result} />
            ) : (
              <div>
                <ErrorResult result={entry.result} />
              </div>
            )}
            {entry.result.status === 'needs-clarification' ? (
              <button
                type="button"
                className="text-button answer-more"
                onClick={() => onNavigate('evolve')}
              >
                去改进中心登记词义 <Icon name="arrowRight" size={14} />
              </button>
            ) : null}
            {entry.result.status === 'answered' || entry.result.status === 'needs-clarification' ? (
              <button
                type="button"
                className="text-button answer-more"
                onClick={() => void addDevCaseFor(entry)}
                disabled={devCaseBusy === entry.id || isDevCase(entry.result.question)}
                title="把当前问题与预期结果固定进这个工作区的开发题集"
              >
                {devCaseBusy === entry.id
                  ? '正在加入开发题…'
                  : isDevCase(entry.result.question)
                    ? '已在开发题里'
                    : entry.result.status === 'answered'
                      ? '把这次问答固定为开发题'
                      : '把这次澄清固定为开发题'}
              </button>
            ) : null}
            {entry.result.status === 'answered' ? (
              <button
                type="button"
                className="text-button answer-more"
                onClick={() => void markWrongAnswer(entry)}
                disabled={wrongBusy === entry.id}
              >
                {wrongBusy === entry.id ? '正在记录…' : '这个答案不对，记入失败收件箱'}
              </button>
            ) : null}
          </article>
        ))}
      </div>
    </>
  )
}
