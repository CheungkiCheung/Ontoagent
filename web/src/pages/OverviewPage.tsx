import type { Ontology, PlatformState } from '../types.ts'
import { PageHeading, Pill, EmptyState } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { formatDate, formatNumber, truncate } from '../format.ts'

type Route = 'overview' | 'ask' | 'ontology' | 'evolve' | 'evals' | 'settings'

export function OverviewPage({
  state,
  ontology,
  onAsk,
  onNavigate,
  onRefresh,
}: {
  state: PlatformState
  ontology: Ontology | null
  onAsk: (question?: string) => void
  onNavigate: (route: Route) => void
  onRefresh: () => Promise<void>
}) {
  const counts = state.ontology?.counts
  const metrics = ontology ? Object.values(ontology.metrics) : []
  const readyCandidates = state.candidates.filter(
    (candidate) => candidate.state === 'passed' && candidate.baseVersion === state.ontology?.version,
  )
  const lastRun = state.dev.lastRun
  const hasAsked = state.recentAsks.length > 0

  const steps = [
    {
      title: '连接数据源',
      detail: state.workspace.sourceLabel,
      done: true,
    },
    {
      title: '发布本体',
      detail: state.ontology ? `${state.ontology.version} 当前生效` : '等待生成',
      done: Boolean(state.ontology),
    },
    {
      title: '提一个问题',
      detail: hasAsked ? `${state.recentAsks.length} 条最近记录` : '从这里开始',
      done: hasAsked,
      current: !hasAsked,
    },
  ]

  return (
    <>
      <PageHeading
        eyebrow="工作区概览"
        title="把问题变成可信的答案"
        lede="先确认口径，再回答问题。每一次纠错都会留下证据，成为可评审、可回滚的本体改动。"
        actions={
          <>
            <button type="button" className="btn btn-primary" onClick={() => onAsk()}>
              去提问
              <Icon name="arrowRight" size={17} />
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => onNavigate('ontology')}>
              查看本体
            </button>
          </>
        }
      />

      <section className="onboarding card" aria-label="上手进度">
        <div className="onboarding-heading">
          <div>
            <p className="section-label">开始使用</p>
            <h2>三步，从数据到第一个答案</h2>
          </div>
          <span className="onboarding-count">
            {steps.filter((step) => step.done).length}/3 已完成
          </span>
        </div>
        <ol className="onboarding-steps">
          {steps.map((step, index) => (
            <li
              key={step.title}
              className={`onboarding-step ${step.done ? 'done' : ''} ${step.current ? 'current' : ''}`}
            >
              <span className="step-marker" aria-hidden="true">
                {step.done ? <Icon name="check" size={15} /> : index + 1}
              </span>
              <span className="step-copy">
                <strong>{step.title}</strong>
                <small>{step.detail}</small>
              </span>
            </li>
          ))}
        </ol>
      </section>

      <section className="stat-grid" aria-label="本体规模">
        <div className="stat">
          <span className="stat-label">业务实体</span>
          <strong className="stat-value">{counts?.entities ?? '—'}</strong>
          <span className="stat-note">人、商品、订单这类业务对象</span>
        </div>
        <div className="stat">
          <span className="stat-label">安全关系</span>
          <strong className="stat-value">{counts?.relations ?? '—'}</strong>
          <span className="stat-note">连接不会放大行数的路径</span>
        </div>
        <div className="stat stat-accent">
          <span className="stat-label">已复核指标</span>
          <strong className="stat-value">{counts?.metrics ?? '—'}</strong>
          <span className="stat-note">带口径、同义词和业务过滤</span>
        </div>
        <div className="stat">
          <span className="stat-label">本体版本</span>
          <strong className="stat-value">{state.versions.length}</strong>
          <span className="stat-note">
            {state.ontology ? `当前 ${state.ontology.version}` : '尚未发布'}
          </span>
        </div>
      </section>

      <div className="overview-columns">
        <div className="overview-main">
          <section className="card recent-card">
            <div className="card-head">
              <div>
                <p className="section-label">最近提问</p>
                <h2>这个工作区正在被问什么</h2>
              </div>
              {hasAsked ? (
                <button type="button" className="text-button" onClick={() => onAsk()}>
                  继续提问 <Icon name="arrowRight" size={14} />
                </button>
              ) : null}
            </div>
            {hasAsked ? (
              <ul className="recent-list">
                {state.recentAsks.slice(0, 5).map((recent) => (
                  <li key={`${recent.at}-${recent.question}`}>
                    <button
                      type="button"
                      className="recent-item"
                      onClick={() => onAsk(recent.question)}
                    >
                      <span
                        className={`recent-icon ${recent.status === 'answered' ? 'ok' : 'warn'}`}
                        aria-hidden="true"
                      >
                        <Icon
                          name={recent.status === 'answered' ? 'checkCircle' : 'alert'}
                          size={17}
                        />
                      </span>
                      <span className="recent-question">{truncate(recent.question, 46)}</span>
                      <span className="recent-meta">
                        {formatDate(recent.at)} · {formatNumber(recent.latencyMs)} ms
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                icon="ask"
                title="还没有提问记录"
                body="输入一个业务问题试试。答案会标明所用的本体版本，并可以展开计划与 SQL。"
                action={
                  <button type="button" className="btn btn-primary btn-small" onClick={() => onAsk()}>
                    提第一个问题
                  </button>
                }
              />
            )}
          </section>

          <section className="card answerable-card">
            <div className="card-head">
              <div>
                <p className="section-label">现在能回答什么</p>
                <h2>已复核的业务口径</h2>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={() => onNavigate('ontology')}
              >
                查看全部指标 <Icon name="arrowRight" size={14} />
              </button>
            </div>
            {metrics.length > 0 ? (
              <ul className="metric-list">
                {metrics.slice(0, 4).map((metric) => (
                  <li className="metric-line" key={metric.name}>
                    <div className="metric-line-main">
                      <span className="metric-line-label">{metric.label}</span>
                      <span className="metric-line-desc">
                        {metric.description ?? '已复核指标'}
                      </span>
                    </div>
                    <code className="metric-line-code">{metric.name}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">还没有发布指标。生成本体草稿并审核后，它们会出现在这里。</p>
            )}
          </section>
        </div>

        <div className="overview-side">
          <section className="card next-card">
            <p className="section-label">下一步</p>
            {readyCandidates.length > 0 ? (
              <>
                <h2>{readyCandidates.length} 项改进等你决定</h2>
                <p className="card-copy">
                  候选已在开发集上完成前后评测。发布前你可以看到改进数、回归数和前后通过情况。
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  onClick={() => onNavigate('evolve')}
                >
                  审核改进 <Icon name="arrowRight" size={15} />
                </button>
              </>
            ) : (
              <>
                <h2>试一个真实问题</h2>
                <p className="card-copy">
                  当前使用 {state.planner.label}
                  {state.planner.model ? ` ${state.planner.model}` : ''} 规划，答案会带上可追溯的依据。
                </p>
                <div className="suggestion-stack">
                  {state.suggestions.slice(0, 3).map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      className="suggestion suggestion-light"
                      onClick={() => onAsk(suggestion)}
                    >
                      <span>{suggestion}</span>
                      <Icon name="arrowUpRight" size={15} />
                    </button>
                  ))}
                </div>
                {state.suggestions.length === 0 ? (
                  <button type="button" className="btn btn-primary btn-small" onClick={() => onAsk()}>
                    去提问 <Icon name="arrowRight" size={15} />
                  </button>
                ) : null}
              </>
            )}
          </section>

          <section className="card eval-highlight">
            <div className="card-head compact">
              <div>
                <p className="section-label">评测状态</p>
                <h2>用题集看住退化</h2>
              </div>
              <button type="button" className="text-button" onClick={() => onNavigate('evals')}>
                评测页 <Icon name="arrowRight" size={14} />
              </button>
            </div>
            {lastRun ? (
              <>
                <div className="eval-highlight-score">
                  <strong>
                    {lastRun.report.passed}
                    <span>/{lastRun.report.total}</span>
                  </strong>
                  <span>开发集 · 最近一次</span>
                </div>
                <div className="progress">
                  <span
                    style={{
                      width: `${Math.round((lastRun.report.passed / Math.max(1, lastRun.report.total)) * 100)}%`,
                    }}
                  />
                </div>
                <p className="micro-copy">
                  {formatDate(lastRun.at)} · 本体 {lastRun.ontologyVersion} · 样本内
                </p>
              </>
            ) : (
              <p className="card-copy">还没有开发集评测记录。运行一次，看看哪些问题还没被本体覆盖。</p>
            )}
            <div className="eval-layers">
              <span>
                <Pill tone="neutral">开发集 · 可见</Pill>
                <small>用于调参与门禁</small>
              </span>
              <span>
                <Pill tone={state.holdout.configured ? 'green' : 'amber'}>
                  盲留出集 · {state.holdout.configured ? `${state.holdout.caseCount ?? ''} 题已连接` : '未配置'}
                </Pill>
                <small>只用于里程碑评审</small>
              </span>
            </div>
          </section>
        </div>
      </div>
    </>
  )
}
