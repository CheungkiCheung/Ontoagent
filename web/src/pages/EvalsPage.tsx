import { useRef, useState } from 'react'
import { api, errorMessage } from '../api.ts'
import type { EvalCase, PlatformState } from '../types.ts'
import { PageHeading, Pill, InlineError, Spinner, EmptyState } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { formatDate } from '../format.ts'

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) reject(new Error('无法读取这个文件。'))
      else resolve(result.slice(comma + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('无法读取这个文件。'))
    reader.readAsDataURL(file)
  })
}

function RunResultList({ state }: { state: PlatformState }) {
  const run = state.dev.lastRun
  if (!run) return null
  const resultById = new Map(run.report.results.map((result) => [result.id, result]))
  return (
    <ul className="eval-result-list">
      {state.dev.cases.map((testCase) => {
        const result = resultById.get(testCase.id)
        const passed = result?.passed === true
        return (
          <li key={testCase.id} className={`eval-result ${passed ? 'pass' : 'fail'}`}>
            <span className="eval-result-icon" aria-hidden="true">
              <Icon name={passed ? 'checkCircle' : 'alert'} size={18} />
            </span>
            <div className="eval-result-main">
              <p>{testCase.question}</p>
              <code>{testCase.id}</code>
            </div>
            <span className="eval-result-status">{passed ? '通过' : '失败'}</span>
            {!passed && result?.detail ? (
              <details className="eval-failure-detail">
                <summary>查看失败详情</summary>
                <pre>{result.detail}</pre>
              </details>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

export function EvalsPage({
  state,
  onRefresh,
  onNavigate,
}: {
  state: PlatformState
  onRefresh: () => Promise<void>
  onNavigate: (route: 'ask') => void
}) {
  const [running, setRunning] = useState(false)
  const [runningHoldout, setRunningHoldout] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [holdoutError, setHoldoutError] = useState<string | null>(null)
  const [bindingHoldout, setBindingHoldout] = useState(false)
  const [caseBusy, setCaseBusy] = useState<string | null>(null)
  const [caseError, setCaseError] = useState<string | null>(null)
  const [caseNotice, setCaseNotice] = useState<string | null>(null)
  const run = state.dev.lastRun
  const holdout = state.holdout
  const holdoutRun = holdout.lastRun ?? null
  const holdoutInput = useRef<HTMLInputElement>(null)

  const runEval = async () => {
    setError(null)
    setRunning(true)
    try {
      await api.runDevEval()
      await onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setRunning(false)
    }
  }

  const runHoldout = async () => {
    setHoldoutError(null)
    setRunningHoldout(true)
    try {
      await api.runHoldoutEval()
      await onRefresh()
    } catch (cause) {
      setHoldoutError(errorMessage(cause))
    } finally {
      setRunningHoldout(false)
    }
  }

  const bindHoldoutFile = async (file: File | undefined) => {
    if (!file) return
    setHoldoutError(null)
    if (file.size === 0) {
      setHoldoutError('这个盲留出集文件是空的。')
      return
    }
    if (file.size > 4 * 1024 * 1024) {
      setHoldoutError('盲留出集文件不能超过 4 MB。')
      return
    }
    setBindingHoldout(true)
    try {
      await api.bindHoldout(await readFileAsBase64(file))
      await onRefresh()
    } catch (cause) {
      setHoldoutError(errorMessage(cause))
    } finally {
      setBindingHoldout(false)
    }
  }

  const removeCase = async (testCase: EvalCase) => {
    if (!window.confirm(`删除这条开发题？\n\n${testCase.question}\n\n候选评测会失效，需要重新评测。`)) return
    setCaseError(null)
    setCaseNotice(null)
    setCaseBusy(testCase.id)
    try {
      await api.removeDevCase(testCase.id)
      await onRefresh()
      setCaseNotice('已移除开发题；此前通过或拒绝的候选需要重新评测。')
    } catch (cause) {
      setCaseError(errorMessage(cause))
    } finally {
      setCaseBusy(null)
    }
  }

  const expectedLabel = (testCase: EvalCase): string => {
    if (testCase.expectClarification) {
      return testCase.acceptableCodes?.length
        ? `应澄清 · ${testCase.acceptableCodes.join(' / ')}`
        : '应澄清'
    }
    return `${testCase.expected?.length ?? 0} 行预期结果`
  }

  const rate = run ? Math.round((run.report.passed / Math.max(1, run.report.total)) * 100) : null
  const holdoutRate = holdoutRun
    ? Math.round((holdoutRun.passed / Math.max(1, holdoutRun.total)) * 100)
    : null
  const canRunDev = state.ontology !== null && state.dev.cases.length > 0

  return (
    <>
      <PageHeading
        eyebrow="评测"
        title="先看住退化，再谈准确率"
        lede="开发集可以逐题查看，用来改进系统；盲留出集只看汇总，不拿来改 prompt，也不在仓库里保存。"
        actions={
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={() => void runEval()}
            disabled={running || !canRunDev}
            title={!canRunDev ? '当前工作区还没有可评测的已发布本体或开发题' : undefined}
          >
            {running ? <Spinner label="运行中" /> : '运行开发集评测'}
            {!running ? <Icon name="play" size={14} /> : null}
          </button>
        }
      />

      {error ? (
        <InlineError message={error} onRetry={canRunDev ? () => void runEval() : undefined} />
      ) : null}

      <div className="eval-set-grid">
        <section className="card eval-set-card eval-set-dev">
          <div className="eval-set-top">
            <span className="eval-set-icon" aria-hidden="true">
              <Icon name="evals" size={20} />
            </span>
            <Pill tone="blue">可见 · 可迭代</Pill>
          </div>
          <h2>开发集</h2>
          <p>
            {state.dev.cases.length} 条题。
            {state.dev.cases.length === 0
              ? '当前工作区还没有开发题。没有开发题时，候选门禁和开发集评测都不会放行。'
              : '用来发现失败、调 prompt、跑候选门禁。它证明的是没有退化，不是泛化。'}
          </p>
        </section>
        <section className="card eval-set-card eval-set-blind">
          <div className="eval-set-top">
            <span className="eval-set-icon" aria-hidden="true">
              <Icon name="lock" size={20} />
            </span>
            {holdout.configured ? (
              <Pill tone="green">已配置</Pill>
            ) : (
              <Pill tone="amber">未配置</Pill>
            )}
          </div>
          <h2>盲留出集</h2>
          <p>
            由评测负责人冻结，只返回汇总指标。题目和逐题结果不进入日常开发流程，也不能用来调 prompt。
          </p>
          <p className="eval-set-note">
            {holdout.configured
              ? `${holdout.name ?? '盲留出集'} v${holdout.version ?? '?'} · ${holdout.caseCount ?? '?'} 条 · 哈希 ${(holdout.sha256 ?? '').slice(0, 12)}…`
              : '当前工作区没有连接盲留出集。没有它，页面上的数字只是开发集结果。'}
          </p>
          <input
            ref={holdoutInput}
            type="file"
            className="file-hidden"
            accept=".json,application/json"
            aria-label="选择盲留出集文件"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              void bindHoldoutFile(file)
            }}
            disabled={bindingHoldout}
          />
          <div className="holdout-box">
            <div className="holdout-actions">
              {holdout.configured ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => void runHoldout()}
                  disabled={runningHoldout || !state.ontology}
                  title={!state.ontology ? '先发布本体，才能运行盲留出集' : undefined}
                >
                  {runningHoldout ? <Spinner label="正在评测" /> : '运行盲留出集'}
                  {!runningHoldout ? <Icon name="lock" size={14} /> : null}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={() => holdoutInput.current?.click()}
                disabled={bindingHoldout || runningHoldout}
              >
                {bindingHoldout ? <Spinner label="正在校验" /> : holdout.configured ? '更换盲留出集' : '上传盲留出集'}
                {!bindingHoldout ? <Icon name="lock" size={14} /> : null}
              </button>
            </div>
            <span>
              {holdout.configured
                ? '只返回汇总，不显示题目和逐题结果。更换会清除旧的盲留出集汇总。'
                : '上传 JSON 文件；绑定后这里只显示题数、版本与哈希，不显示题目。'}
            </span>
            {holdoutError ? <div className="field-error">{holdoutError}</div> : null}
          </div>
          {!holdout.configured ? (
            <p className="eval-set-hint">
              也可以用 <code>ONTOAGENT_HOLDOUT_FILE</code> 为 demo 指定启动时默认文件；每个工作区的日常绑定走上传。
            </p>
          ) : null}
        </section>
      </div>

      <section className="card dev-cases-card">
        <div className="card-head">
          <div>
            <p className="section-label">评测资产 · 工作区开发题</p>
            <h2>这个工作区的开发题</h2>
          </div>
          <Pill tone="blue">{state.dev.cases.length} 条</Pill>
        </div>
        <p className="card-copy">
          在「提问」页得到答案或澄清后，可以把这次结果固定为开发题。开发题用于调 prompt 和候选门禁；盲留出集不参与。
        </p>
        {caseNotice ? (
          <div className="notice" role="status">
            <Icon name="checkCircle" size={17} /> {caseNotice}
          </div>
        ) : null}
        {caseError ? <InlineError message={caseError} /> : null}
        {state.dev.cases.length === 0 ? (
          <div className="dev-cases-empty">
            <p>这个工作区还没有开发题。候选门禁不会在 0 条题上空转。</p>
            <button type="button" className="btn btn-secondary btn-small" onClick={() => onNavigate('ask')}>
              去提一个问题 <Icon name="arrowRight" size={14} />
            </button>
          </div>
        ) : (
          <ul className="dev-case-list">
            {state.dev.cases.map((testCase) => (
              <li key={testCase.id}>
                <div>
                  <p>{testCase.question}</p>
                  <span>
                    {expectedLabel(testCase)}
                    <code>{testCase.id}</code>
                  </span>
                </div>
                <button
                  type="button"
                  className="text-button workspace-delete"
                  onClick={() => void removeCase(testCase)}
                  disabled={caseBusy !== null}
                >
                  {caseBusy === testCase.id ? <Spinner label="移除中" /> : '移除'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {run ? (
        <section className="card eval-run-card">
          <div className="eval-run-head">
            <div>
              <p className="section-label">最近一次运行</p>
              <h2>开发集结果，样本内</h2>
              <p className="eval-run-meta">
                {formatDate(run.at)} · 本体 {run.ontologyVersion} · {state.planner.label}
                {state.planner.model ? ` ${state.planner.model}` : ''}
              </p>
            </div>
            <div className="eval-score">
              <strong>{run.report.passed}</strong>
              <span>/ {run.report.total}</span>
              <small>{rate}% 通过</small>
            </div>
          </div>
          <div className="progress progress-large">
            <span style={{ width: `${rate ?? 0}%` }} />
          </div>
          <div className="eval-run-legend">
            <span>
              <span className="legend-dot pass" /> 通过 {run.report.passed}
            </span>
            <span>
              <span className="legend-dot fail" /> 失败 {run.report.total - run.report.passed}
            </span>
            <span className="eval-run-caveat">
              这是同一批开发题上的结果，不能当留出集结论。
            </span>
          </div>
          <RunResultList state={state} />
        </section>
      ) : (
        <section className="card eval-run-card eval-run-empty">
          <EmptyState
            icon="evals"
            title={
              running
                ? '正在运行开发集评测'
                : state.ontology === null
                  ? '先发布本体，再运行开发集'
                  : state.dev.cases.length === 0
                    ? '这个工作区还没有开发题'
                    : '还没有开发集运行记录'
            }
            body={
              running
                ? '正在让规划器逐条读取本体并执行检查。DeepSeek 通常需要十几秒。'
                : state.ontology === null
                  ? '草稿不会参与问答或评测。到「数据源」审核并发布后，才有可评测的本体。'
                  : state.dev.cases.length === 0
                    ? '到「提问」页得到答案或澄清后，点「固定为开发题」。有了开发题，候选门禁才有依据。'
                    : '运行一次会给每条题打分，并保留结果用于对比候选变更。'
            }
            action={
              !running && canRunDev ? (
                <button type="button" className="btn btn-primary btn-small" onClick={() => void runEval()}>
                  运行开发集评测
                </button>
              ) : undefined
            }
          />
        </section>
      )}

      {holdoutRun ? (
        <section className="card eval-run-card holdout-run-card">
          <div className="eval-run-head">
            <div>
              <p className="section-label">盲留出集 · 只显示汇总</p>
              <h2>没拿来调过参的结果</h2>
              <p className="eval-run-meta">
                {formatDate(holdoutRun.at)} · 本体 {holdoutRun.ontologyVersion} · 哈希{' '}
                <code>{holdoutRun.sha256.slice(0, 16)}…</code>
              </p>
            </div>
            <div className="eval-score">
              <strong>{holdoutRun.passed}</strong>
              <span>/ {holdoutRun.total}</span>
              <small>{holdoutRate}% 总通过</small>
            </div>
          </div>
          <div className="progress progress-large">
            <span style={{ width: `${holdoutRate ?? 0}%` }} />
          </div>
          <div className="holdout-stat-grid">
            <div className="holdout-stat">
              <span>可答题</span>
              <strong>
                {holdoutRun.answerable.passed}/{holdoutRun.answerable.total}
              </strong>
            </div>
            <div className="holdout-stat">
              <span>正确澄清</span>
              <strong>
                {holdoutRun.clarification.passed}/{holdoutRun.clarification.total}
              </strong>
            </div>
            <div className="holdout-stat">
              <span>执行错误</span>
              <strong>{holdoutRun.errors}</strong>
            </div>
          </div>
          <details className="holdout-categories">
            <summary>按类别汇总</summary>
            <div className="holdout-category-list">
              {Object.entries(holdoutRun.byCategory).map(([category, counts]) => (
                <span key={category}>
                  {category} <strong>{counts.passed}/{counts.total}</strong>
                </span>
              ))}
            </div>
          </details>
          <p className="eval-run-caveat holdout-caveat">
            站点不显示题目或逐题答案。看失败明细会把题目消耗掉，需要换新的 holdout 版本。
          </p>
        </section>
      ) : null}

      {state.evalHistory.length > 0 ? (
        <section className="card eval-history-card">
          <div className="card-head">
            <div>
              <p className="section-label">评测历史 · 冻结配置</p>
              <h2>每次运行当时的题、模型与版本</h2>
            </div>
            <Pill tone="neutral">{state.evalHistory.length} 次</Pill>
          </div>
          <p className="card-copy">
            新记录靠前。开发集历史保留逐题结果；盲留出集历史只保留汇总。题集哈希、本体版本、模型和 prompt 版本随每条运行一起保存。
          </p>
          <ul className="eval-history-list">
            {state.evalHistory.slice(0, 20).map((entry) => (
              <li key={entry.id} className="eval-history-item">
                <div className="eval-history-main">
                  <div className="eval-history-head">
                    <Pill tone={entry.kind === 'dev' ? 'blue' : 'green'}>
                      {entry.kind === 'dev' ? '开发集' : '盲留出集'}
                    </Pill>
                    <strong>
                      {entry.passed}/{entry.total}
                    </strong>
                    <span>本体 {entry.ontologyVersion}</span>
                    <span>{formatDate(entry.at)}</span>
                  </div>
                  <div className="eval-history-meta">
                    <span>{entry.config.datasetLabel}</span>
                    <span>
                      题集哈希 <code>{entry.config.datasetHash.slice(0, 12)}…</code>
                    </span>
                    <span>
                      {entry.config.planner.label}
                      {entry.config.planner.model ? ` · ${entry.config.planner.model}` : ''}
                    </span>
                    <span>
                      prompt {entry.config.promptVersion ?? '—'}
                    </span>
                    {entry.config.planner.grounding ? (
                      <span>grounding {entry.config.planner.grounding}</span>
                    ) : null}
                  </div>
                  {entry.kind === 'dev' && entry.report ? (
                    <details className="eval-history-details">
                      <summary>
                        查看当时逐题结果（{entry.report.results.filter((result) => result.passed).length} 通过）
                      </summary>
                      <ul>
                        {entry.report.results.map((result) => (
                          <li key={result.id}>
                            <span className={result.passed ? 'eval-history-pass' : 'eval-history-fail'}>
                              {result.passed ? '通过' : '失败'}
                            </span>
                            <code>{result.id}</code>
                            {result.detail ? <small>{result.detail}</small> : null}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {state.evalHistory.length > 20 ? (
            <p className="eval-set-hint">这里显示最近 20 次；更早条目已保存在工作区的 eval-history.jsonl。</p>
          ) : null}
        </section>
      ) : null}

      <section className="eval-principles card">
        <p className="section-label">评测约定</p>
        <div className="eval-principles-grid">
          <div>
            <strong>开发集不升级成留出集</strong>
            <p>一道题被用来调过 prompt 或在页面里逐题看过失败详情，它就只属于开发集。</p>
          </div>
          <div>
            <strong>先冻结，再运行</strong>
            <p>盲留出集接入后会先冻结再运行，并记录题面哈希、提交、prompt 版本和模型。</p>
          </div>
          <div>
            <strong>不许把数字合并成一个</strong>
            <p>可答题准确率、正确澄清率和危险查询拦截率分开报告，分母清楚。</p>
          </div>
        </div>
      </section>
    </>
  )
}
