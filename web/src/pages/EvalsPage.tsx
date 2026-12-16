import { useState } from 'react'
import { api, errorMessage } from '../api.ts'
import type { PlatformState } from '../types.ts'
import { PageHeading, Pill, InlineError, Spinner, EmptyState } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { formatDate } from '../format.ts'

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
}: {
  state: PlatformState
  onRefresh: () => Promise<void>
}) {
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = state.dev.lastRun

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

  const rate = run ? Math.round((run.report.passed / Math.max(1, run.report.total)) * 100) : null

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
            disabled={running}
          >
            {running ? <Spinner label="运行中" /> : '运行开发集评测'}
            {!running ? <Icon name="play" size={14} /> : null}
          </button>
        }
      />

      {error ? <InlineError message={error} onRetry={() => void runEval()} /> : null}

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
            {state.dev.cases.length} 条题。用来发现失败、调 prompt、跑候选门禁。它证明的是没有退化，不是泛化。
          </p>
        </section>
        <section className="card eval-set-card eval-set-blind">
          <div className="eval-set-top">
            <span className="eval-set-icon" aria-hidden="true">
              <Icon name="lock" size={20} />
            </span>
            {state.holdout.configured ? (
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
            {state.holdout.configured
              ? '当前工作区已连接盲留出集。'
              : '当前工作区没有连接盲留出集。没有它，页面上的数字只是开发集结果。'}
          </p>
        </section>
      </div>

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
            title={running ? '正在运行开发集评测' : '还没有开发集运行记录'}
            body={
              running
                ? '正在让规划器逐条读取本体并执行检查。DeepSeek 通常需要十几秒。'
                : '运行一次会给每条题打分，并保留结果用于对比候选变更。'
            }
            action={
              !running ? (
                <button type="button" className="btn btn-primary btn-small" onClick={() => void runEval()}>
                  运行开发集评测
                </button>
              ) : undefined
            }
          />
        </section>
      )}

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
