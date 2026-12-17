import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { api, errorMessage } from './api.ts'
import { classNames, formatDate } from './format.ts'
import { InlineError, Pill, Spinner } from './components.tsx'
import { Icon, type IconName } from './icons.tsx'
import type { AskSeed, Ontology, PlatformState } from './types.ts'
import { OverviewPage } from './pages/OverviewPage.tsx'
import { AskPage } from './pages/AskPage.tsx'
import { OntologyPage } from './pages/OntologyPage.tsx'
import { EvolvePage } from './pages/EvolvePage.tsx'
import { EvalsPage } from './pages/EvalsPage.tsx'
import { SettingsPage } from './pages/SettingsPage.tsx'
import { OnboardingPage } from './pages/OnboardingPage.tsx'
import { AuditPage } from './pages/AuditPage.tsx'

type Route = 'overview' | 'onboarding' | 'ask' | 'ontology' | 'evolve' | 'evals' | 'audit' | 'settings'

const NAVIGATION: Array<{ id: Route; label: string; icon: IconName }> = [
  { id: 'overview', label: '概览', icon: 'overview' },
  { id: 'onboarding', label: '数据源', icon: 'database' },
  { id: 'ask', label: '提问', icon: 'ask' },
  { id: 'ontology', label: '本体', icon: 'ontology' },
  { id: 'evolve', label: '改进', icon: 'evolve' },
  { id: 'evals', label: '评测', icon: 'evals' },
  { id: 'audit', label: '审计', icon: 'clock' },
]

function routeFromHash(): Route {
  const candidate = window.location.hash.replace(/^#\/?/, '').split('?')[0]
  const routes: Route[] = [
    'overview',
    'onboarding',
    'ask',
    'ontology',
    'evolve',
    'evals',
    'audit',
    'settings',
  ]
  return routes.includes(candidate as Route) ? (candidate as Route) : 'overview'
}

function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 28 28" width="28" height="28">
        <rect x="1" y="1" width="26" height="26" rx="8" fill="currentColor" />
        <circle cx="9" cy="9.5" r="2.4" fill="var(--sidebar)" />
        <circle cx="19" cy="9.5" r="2.4" fill="var(--sidebar)" />
        <circle cx="14" cy="19" r="2.4" fill="var(--sidebar)" />
        <path
          d="M10.8 11.3 13 16.8M17.2 11.3 15 16.8M11.4 9.5h5.2"
          stroke="var(--sidebar)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    </span>
  )
}

function BootScreen({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  return (
    <div className="boot-screen">
      <div className="boot-card">
        <BrandMark />
        <p className="eyebrow">ONTOAGENT WORKBENCH</p>
        <h1>把数据变成可信的答案</h1>
        {error ? (
          <>
            <p className="boot-error">{error}</p>
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              重试
            </button>
          </>
        ) : (
          <p className="boot-loading">
            <Spinner label="正在打开工作区" />
          </p>
        )}
      </div>
    </div>
  )
}

function SchemaDriftBanner({
  state,
  onRefresh,
  onNavigate,
}: {
  state: PlatformState
  onRefresh: () => Promise<void>
  onNavigate: (route: Route) => void
}) {
  const health = state.schemaHealth
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (health.status === 'certified') return null

  const changeParts = [
    health.addedTables.length > 0 ? `新增 ${health.addedTables.join('、')}` : null,
    health.removedTables.length > 0 ? `删除 ${health.removedTables.join('、')}` : null,
    health.changedTables.length > 0 ? `改变 ${health.changedTables.join('、')}` : null,
  ].filter((part): part is string => part !== null)

  const recertify = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.recertifySchema('Reviewed source-schema drift in the workbench')
      await onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const redraft = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.redraftFromSource()
      await onRefresh()
      onNavigate('onboarding')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="schema-drift-banner" role="alert">
      <div className="schema-drift-head">
        <span className="schema-drift-icon"><Icon name="alert" size={18} /></span>
        <div>
          <strong>源结构在审核后发生了变化，当前本体认证已失效</strong>
          <p>
            上次认证 {formatDate(health.certifiedAt)} · 已认证指纹{' '}
            <code>{health.certifiedFingerprint.slice(0, 12)}…</code> · 当前源{' '}
            <code>{health.currentFingerprint.slice(0, 12)}…</code>
          </p>
        </div>
        <Pill tone="red">认证失效</Pill>
      </div>
      <p className="schema-drift-changes">
        {changeParts.length > 0 ? changeParts.join(' · ') : '源结构形状发生了变化'}
      </p>
      {health.compatibilityIssues.length > 0 ? (
        <div className="schema-drift-issues">
          <strong>旧本体有 {health.compatibilityIssues.length} 处与当前源不兼容</strong>
          <span>
            {health.compatibilityIssues.slice(0, 2).join('；')}
            {health.compatibilityIssues.length > 2 ? ` 等 ${health.compatibilityIssues.length} 处` : ''}
          </span>
        </div>
      ) : (
        <p className="schema-drift-compatible">
          旧本体与当前结构仍然兼容。只有在你人工复核这次源变更后，才能重新认证并恢复提问、评测与候选发布。
        </p>
      )}
      <div className="schema-drift-actions">
        {health.recertifiable ? (
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={() => void recertify()}
            disabled={busy}
          >
            {busy ? <Spinner label="正在处理" /> : '确认已复核，重新认证'}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => void redraft()}
          disabled={busy}
        >
          从当前源重建草稿
        </button>
        <span>完成重新认证前，提问、评测、候选提议/评测/发布和回滚都会被阻止。</span>
      </div>
      {error ? <InlineError message={error} /> : null}
    </section>
  )
}

export function App() {
  const [state, setState] = useState<PlatformState | null>(null)
  const [ontology, setOntology] = useState<Ontology | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [route, setRoute] = useState<Route>(() => routeFromHash())
  const [askSeed, setAskSeed] = useState<AskSeed | undefined>(undefined)

  const load = useCallback(async () => {
    try {
      const next = await api.state()
      setState(next)
      if (next.ontology) {
        const current = await api.ontology()
        setOntology(current.ontology)
      } else {
        setOntology(null)
      }
      setLoadError(null)
    } catch (error) {
      setLoadError(errorMessage(error))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const onHashChange = () => {
      setRoute(routeFromHash())
      window.scrollTo({ top: 0, behavior: 'instant' })
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const goAsk = useCallback((question?: string) => {
    setAskSeed({ question: question ?? '', nonce: Date.now() })
    if (window.location.hash !== '#/ask') window.location.hash = '#/ask'
  }, [])

  const navigate = useCallback((next: Route) => {
    if (window.location.hash !== `#/${next}`) window.location.hash = `#/${next}`
  }, [])

  if (!state) return <BootScreen error={loadError} onRetry={() => void load()} />

  const currentSectionLabel =
    route === 'settings' ? '设置' : (NAVIGATION.find((item) => item.id === route)?.label ?? '概览')
  const pendingCount = state.candidates.filter(
    (candidate) =>
      (candidate.state === 'proposed' || candidate.state === 'passed') &&
      candidate.baseVersion === state.ontology?.version,
  ).length
  const initials = state.workspace.name.trim().slice(0, 1).toUpperCase() || 'W'

  let page: ReactNode
  switch (route) {
    case 'onboarding':
      page = <OnboardingPage state={state} onRefresh={load} onNavigate={navigate} />
      break
    case 'ask':
      page = (
        <AskPage
          key={state.workspace.id}
          state={state}
          seed={askSeed}
          onRefresh={load}
          onNavigate={navigate}
        />
      )
      break
    case 'ontology':
      page = (
        <OntologyPage state={state} ontology={ontology} onRefresh={load} onNavigate={navigate} />
      )
      break
    case 'evolve':
      page = <EvolvePage state={state} ontology={ontology} onRefresh={load} onNavigate={navigate} />
      break
    case 'evals':
      page = <EvalsPage state={state} onRefresh={load} onNavigate={navigate} />
      break
    case 'audit':
      page = <AuditPage key={state.workspace.id} state={state} />
      break
    case 'settings':
      page = <SettingsPage state={state} />
      break
    default:
      page = (
        <OverviewPage
          state={state}
          ontology={ontology}
          onAsk={goAsk}
          onNavigate={navigate}
          onRefresh={load}
        />
      )
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#/overview" aria-label="OntoAgent 概览">
          <BrandMark />
          <span className="brand-text">
            <strong>OntoAgent</strong>
            <small>ontology-native data agent</small>
          </span>
        </a>

        <div className="workspace-card" title={state.workspace.name}>
          <span className="workspace-avatar">{initials}</span>
          <span className="workspace-text">
            <span className="workspace-name">{state.workspace.name}</span>
            <span className="workspace-source">
              <Icon name="database" size={12} />
              {state.workspace.sourceLabel}
            </span>
          </span>
        </div>

        <p className="sidebar-label">工作台</p>
        <nav className="nav" aria-label="主导航">
          {NAVIGATION.map((item) => (
            <a
              key={item.id}
              href={`#/${item.id}`}
              className={classNames('nav-item', route === item.id && 'active')}
              aria-current={route === item.id ? 'page' : undefined}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
              {item.id === 'evolve' && pendingCount > 0 ? (
                <span className="nav-count">{pendingCount}</span>
              ) : null}
            </a>
          ))}
        </nav>

        <div className="sidebar-spacer" />

        <div className="sidebar-version">
          <a href={state.ontology ? '#/ontology' : '#/onboarding'} className="version-link">
            <span className="version-orbit" aria-hidden="true" />
            <span>
              <span className="version-kicker">当前本体</span>
              <strong>{state.ontology?.version ?? (state.onboarding ? '草稿待审' : '尚未发布')}</strong>
            </span>
            {state.ontology ? (
              <Pill tone="green" dot>在线</Pill>
            ) : state.onboarding ? (
              <Pill tone="amber" dot>草稿</Pill>
            ) : null}
          </a>
        </div>

        <a
          href="#/settings"
          className={classNames('nav-item nav-settings', route === 'settings' && 'active')}
          aria-current={route === 'settings' ? 'page' : undefined}
        >
          <Icon name="settings" size={18} />
          <span>设置</span>
        </a>

        <div className="sidebar-user">
          <span className="user-avatar">L</span>
          <span className="user-text">
            <strong>本地管理员</strong>
            <small>仅在当前设备</small>
          </span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-root">工作区</span>
            <Icon name="chevronRight" size={14} />
            <span className="topbar-section">{currentSectionLabel}</span>
          </div>
          <div className="topbar-right">
            <span className="topbar-meta" title="当前使用的规划器">
              <span className="status-dot" />
              {state.planner.label}
              {state.planner.model ? ` · ${state.planner.model}` : ''}
            </span>
            <span className="topbar-meta" title="当前生效的本体版本">
              本体 {state.ontology?.version ?? (state.onboarding ? '草稿' : '—')}
            </span>
          </div>
        </header>

        {loadError ? (
          <div className="page-error-banner">
            <InlineError message={`刷新工作区失败：${loadError}`} onRetry={() => void load()} />
          </div>
        ) : null}

        <SchemaDriftBanner state={state} onRefresh={load} onNavigate={navigate} />

        <div className="page">{page}</div>
      </div>
    </div>
  )
}
