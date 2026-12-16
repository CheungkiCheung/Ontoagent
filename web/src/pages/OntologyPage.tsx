import { useEffect, useState } from 'react'
import { api, errorMessage } from '../api.ts'
import type { Ontology, PlatformState, VersionRow } from '../types.ts'
import { PageHeading, Pill, Spinner, InlineError } from '../components.tsx'
import { Icon } from '../icons.tsx'
import { classNames, formatDate } from '../format.ts'

type Route = 'overview' | 'ask' | 'ontology' | 'evolve' | 'evals' | 'settings'
type Tab = 'metrics' | 'entities' | 'relations'

const AGGREGATION_LABELS: Record<string, string> = {
  sum: '求和',
  count: '计数',
  'count-distinct': '去重计数',
  avg: '平均',
  max: '最大值',
  min: '最小值',
}

const ROLE_LABELS: Record<string, string> = {
  identifier: '标识',
  dimension: '维度',
  measure: '度量',
  time: '时间',
}

function EvidenceList({ evidence }: { evidence: Array<{ kind: string; source: string; detail: string }> }) {
  return (
    <ul className="evidence-list">
      {evidence.map((item, index) => (
        <li key={`${item.kind}-${item.source}-${index}`}>
          <span className="evidence-kind">{item.kind}</span>
          <span className="evidence-source">{item.source}</span>
          <span className="evidence-detail">{item.detail}</span>
        </li>
      ))}
    </ul>
  )
}

function MetricsPanel({ ontology }: { ontology: Ontology }) {
  const metrics = Object.values(ontology.metrics)
  if (metrics.length === 0) {
    return <div className="card empty-simple">这个版本没有指标。</div>
  }
  return (
    <div className="ontology-grid">
      {metrics.map((metric) => (
        <article className="card metric-card" key={metric.name}>
          <div className="metric-card-head">
            <div>
              <h3>{metric.label}</h3>
              <code>{metric.name}</code>
            </div>
            <Pill tone="blue">{AGGREGATION_LABELS[metric.agg] ?? metric.agg}</Pill>
          </div>
          {metric.description ? <p className="metric-description">{metric.description}</p> : null}
          <dl className="metric-facts">
            <div>
              <dt>基础实体</dt>
              <dd>{ontology.entities[metric.entity]?.label ?? metric.entity}</dd>
            </div>
            <div>
              <dt>度量</dt>
              <dd>
                <code>{metric.property ? `${metric.entity}.${metric.property}` : '行数'}</code>
              </dd>
            </div>
            {metric.scale !== undefined ? (
              <div>
                <dt>缩放</dt>
                <dd>
                  <code>× {metric.scale}</code>
                </dd>
              </div>
            ) : null}
            {metric.unit ? (
              <div>
                <dt>单位</dt>
                <dd>{metric.unit}</dd>
              </div>
            ) : null}
          </dl>
          {metric.where && metric.where.length > 0 ? (
            <div className="metric-where">
              <span className="meta-label">内置口径</span>
              <div className="chip-row">
                {metric.where.map((predicate, index) => (
                  <code className="filter-code" key={index}>
                    {predicate.field} {predicate.op} {JSON.stringify(predicate.value)}
                  </code>
                ))}
              </div>
            </div>
          ) : null}
          <div className="synonym-row">
            <span className="meta-label">别名</span>
            {metric.synonyms.length > 0 ? (
              metric.synonyms.map((synonym) => (
                <span className="synonym" key={synonym}>
                  {synonym}
                </span>
              ))
            ) : (
              <span className="muted">未登记</span>
            )}
          </div>
          <details className="ontology-evidence">
            <summary>
              <span>证据</span>
              <span>{metric.evidence.length}</span>
            </summary>
            <EvidenceList evidence={metric.evidence} />
          </details>
        </article>
      ))}
    </div>
  )
}

function EntitiesPanel({ ontology }: { ontology: Ontology }) {
  return (
    <div className="ontology-grid">
      {Object.values(ontology.entities).map((entity) => (
        <article className="card entity-card" key={entity.name}>
          <div className="entity-head">
            <div>
              <h3>{entity.label}</h3>
              <code>{entity.name}</code>
            </div>
            <span className="entity-count">{Object.keys(entity.properties).length} 个属性</span>
          </div>
          {entity.description ? <p className="metric-description">{entity.description}</p> : null}
          <div className="entity-meta-row">
            <span className="meta-label">别名</span>
            {entity.synonyms.length > 0 ? (
              entity.synonyms.map((synonym) => (
                <span className="synonym" key={synonym}>
                  {synonym}
                </span>
              ))
            ) : (
              <span className="muted">未登记</span>
            )}
            {entity.primaryKey ? (
              <span className="entity-pk">
                主键 <code>{entity.primaryKey}</code>
              </span>
            ) : null}
          </div>
          <div className="property-table-wrap">
            <table className="property-table">
              <thead>
                <tr>
                  <th>业务字段</th>
                  <th>角色</th>
                  <th>类型</th>
                  <th>别名</th>
                </tr>
              </thead>
              <tbody>
                {Object.values(entity.properties).map((property) => (
                  <tr key={property.name}>
                    <td>
                      <strong>{property.label}</strong>
                      <code>{property.name}</code>
                    </td>
                    <td>
                      <span className={`role role-${property.role}`}>
                        {ROLE_LABELS[property.role] ?? property.role}
                      </span>
                    </td>
                    <td>
                      <code>{property.type}</code>
                    </td>
                    <td className="property-synonyms">
                      {property.synonyms.length > 0 ? property.synonyms.join('、') : '—'}
                      {property.examples && property.examples.length > 0 ? (
                        <span className="property-examples">
                          样例 {property.examples.slice(0, 4).map((value) => String(value)).join('、')}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details className="ontology-evidence">
            <summary>
              <span>证据</span>
              <span>{entity.evidence.length}</span>
            </summary>
            <EvidenceList evidence={entity.evidence} />
          </details>
        </article>
      ))}
    </div>
  )
}

function RelationsPanel({ ontology }: { ontology: Ontology }) {
  const relations = Object.values(ontology.relations)
  if (relations.length === 0) return <div className="card empty-simple">这个版本没有关系。</div>
  return (
    <div className="card relations-card">
      <ul className="relation-list">
        {relations.map((relation) => (
          <li key={relation.name} className="relation-row">
            <div className="relation-main">
              <span className="relation-entity">
                {ontology.entities[relation.from]?.label ?? relation.from}
                <code>{relation.from}</code>
              </span>
              <span className="relation-arrow" aria-hidden="true">
                <Icon name="arrowRight" size={18} />
              </span>
              <span className="relation-entity">
                {ontology.entities[relation.to]?.label ?? relation.to}
                <code>{relation.to}</code>
              </span>
              <Pill tone="green">
                {relation.cardinality === 'many-to-one' ? '多对一 · 可安全连接' : '一对一 · 双向安全'}
              </Pill>
            </div>
            <div className="relation-detail">
              <span>{relation.label}</span>
              <code>
                {relation.from}.{relation.fromColumn} → {relation.to}.{relation.toColumn}
              </code>
            </div>
            <details className="ontology-evidence">
              <summary>
                <span>证据</span>
                <span>{relation.evidence.length}</span>
              </summary>
              <EvidenceList evidence={relation.evidence} />
            </details>
          </li>
        ))}
      </ul>
      <p className="relation-note">
        <Icon name="info" size={15} />
        反向穿过“多对一”关系会把一行变成多行，编译器不会默认允许这种连接。
      </p>
    </div>
  )
}

export function OntologyPage({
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
  const activeVersion = state.ontology?.version ?? null
  const [selectedVersion, setSelectedVersion] = useState<string | null>(activeVersion)
  const [viewOntology, setViewOntology] = useState<Ontology | null>(ontology)
  const [tab, setTab] = useState<Tab>('metrics')
  const [loadingVersion, setLoadingVersion] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (selectedVersion === activeVersion && ontology) setViewOntology(ontology)
  }, [ontology, activeVersion, selectedVersion])

  const selectVersion = async (version: string) => {
    if (version === selectedVersion || loadingVersion) return
    setError(null)
    if (version === activeVersion) {
      setSelectedVersion(version)
      setViewOntology(ontology)
      return
    }
    setLoadingVersion(true)
    try {
      const loaded = await api.ontology(version)
      setSelectedVersion(version)
      setViewOntology(loaded.ontology)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingVersion(false)
    }
  }

  const restoreVersion = async () => {
    if (!selectedVersion || !activeVersion || selectedVersion === activeVersion) return
    if (
      !window.confirm(
        `把 ${selectedVersion} 重新设为当前版本？当前版本会保留在历史里，不会删除。`,
      )
    ) {
      return
    }
    setError(null)
    setRollingBack(true)
    try {
      await api.rollback(selectedVersion, 'Restored from ontology history')
      await onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setRollingBack(false)
    }
  }

  const versions = state.versions.slice().reverse()
  const isHistorical = selectedVersion !== null && selectedVersion !== activeVersion

  return (
    <>
      <PageHeading
        eyebrow="业务本体"
        title="已发布的知识，有据可查"
        lede="实体、关系和指标都把业务名、同义词、内置口径和来源证据放在一起。版本可以追溯，也可以安全回滚。"
        actions={
          selectedVersion ? (
            <Pill tone={isHistorical ? 'amber' : 'green'} dot>
              {isHistorical ? `查看历史 ${selectedVersion}` : `当前 ${selectedVersion}`}
            </Pill>
          ) : undefined
        }
      />

      <section className="version-strip" aria-label="本体版本">
        {versions.map((version) => (
          <button
            type="button"
            key={version.version}
            className={classNames('version-button', selectedVersion === version.version && 'selected')}
            onClick={() => void selectVersion(version.version)}
            aria-pressed={selectedVersion === version.version}
          >
            <span className="version-button-mark" aria-hidden="true" />
            <span className="version-button-main">
              <strong>{version.version}</strong>
              {version.isActive ? <span className="version-live">当前</span> : null}
            </span>
            <span className="version-button-date">{formatDate(version.createdAt)}</span>
          </button>
        ))}
      </section>

      {error ? <InlineError message={error} onRetry={() => setError(null)} /> : null}

      {isHistorical ? (
        <div className="history-banner">
          <span className="history-icon" aria-hidden="true">
            <Icon name="clock" size={19} />
          </span>
          <div>
            <strong>正在查看 {selectedVersion}</strong>
            <p>它是历史版本。当前生效的是 {activeVersion}。恢复只会切换当前指针，不删除任何版本。</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => void restoreVersion()}
            disabled={rollingBack}
          >
            {rollingBack ? <Spinner label="恢复中" /> : '恢复为当前版本'}
          </button>
        </div>
      ) : null}

      {viewOntology ? (
        <>
          <div className="segmented" role="tablist" aria-label="本体视图">
            {(
              [
                ['metrics', '指标', Object.keys(viewOntology.metrics).length],
                ['entities', '实体', Object.keys(viewOntology.entities).length],
                ['relations', '关系', Object.keys(viewOntology.relations).length],
              ] as Array<[Tab, string, number]>
            ).map(([id, label, count]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={classNames('segmented-button', tab === id && 'active')}
                onClick={() => setTab(id)}
              >
                {label}
                <span>{count}</span>
              </button>
            ))}
          </div>

          {loadingVersion ? (
            <div className="card block-center">
              <Spinner label={`读取 ${selectedVersion ?? ''} 的本体`} />
            </div>
          ) : tab === 'metrics' ? (
            <MetricsPanel ontology={viewOntology} />
          ) : tab === 'entities' ? (
            <EntitiesPanel ontology={viewOntology} />
          ) : (
            <RelationsPanel ontology={viewOntology} />
          )}

          <div className="version-footnote">
            <span>
              <Icon name="info" size={15} />
              {selectedVersion}：{state.versions.find((item) => item.version === selectedVersion)?.reason ?? '已发布'} ·{' '}
              {formatDate(state.versions.find((item) => item.version === selectedVersion)?.createdAt)}
            </span>
            {isHistorical ? (
              <span>正在查看历史版本。提问使用当前版本 {activeVersion}。</span>
            ) : (
              <button type="button" className="text-button" onClick={() => onNavigate('ask')}>
                用当前版本提问 <Icon name="arrowRight" size={14} />
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="card empty-simple">还没有可查看的本体版本。</div>
      )}
    </>
  )
}
