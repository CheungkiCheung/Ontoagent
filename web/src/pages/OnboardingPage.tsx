import { useRef, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api.ts'
import { InlineError, PageHeading, Pill, Spinner } from '../components.tsx'
import { Icon } from '../icons.tsx'
import type { PlatformState } from '../types.ts'
import { DraftEditor } from './DraftEditor.tsx'

const MAX_BYTES = 8 * 1024 * 1024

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

export function OnboardingPage({
  state,
  onRefresh,
  onNavigate,
}: {
  state: PlatformState
  onRefresh: () => Promise<void>
  onNavigate: (route: 'overview' | 'ontology' | 'ask') => void
}) {
  const [name, setName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [switching, setSwitching] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [publishing, setPublishing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [switchError, setSwitchError] = useState<string | null>(null)
  const [publishError, setPublishError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const draft = state.onboarding

  const chooseFile = (next: File | null) => {
    setFile(next)
    if (next && !name.trim()) {
      setName(next.name.replace(/\.(sqlite3?|db)$/i, ''))
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setNotice(null)
    const trimmed = name.trim()
    if (!trimmed) {
      setError('给新工作区起个名字。')
      return
    }
    if (!file) {
      setError('先选择一个 SQLite 文件。')
      return
    }
    if (file.size === 0) {
      setError('这个文件是空的。')
      return
    }
    if (file.size > MAX_BYTES) {
      setError('当前上限是 8 MB。')
      return
    }
    setBusy(true)
    try {
      const dataBase64 = await readFileAsBase64(file)
      const created = await api.createWorkspace({ name: trimmed, fileName: file.name, dataBase64 })
      setNotice(`已为「${created.workspace.name}」生成本体草稿。请审核后发布。`)
      setFile(null)
      setName('')
      if (fileInput.current) fileInput.current.value = ''
      await onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const publish = async () => {
    setPublishError(null)
    setPublishing(true)
    try {
      await api.publishOnboarding()
      await onRefresh()
      setNotice('本体草稿已发布，可以开始提问了。')
      onNavigate('ontology')
    } catch (cause) {
      setPublishError(errorMessage(cause))
    } finally {
      setPublishing(false)
    }
  }

  const switchWorkspace = async (workspaceId: string, workspaceName: string) => {
    setError(null)
    setSwitchError(null)
    setSwitching(workspaceId)
    try {
      await api.activateWorkspace(workspaceId)
      await onRefresh()
      setNotice(`已切换到「${workspaceName}」。`)
    } catch (cause) {
      setSwitchError(errorMessage(cause))
    } finally {
      setSwitching(null)
    }
  }

  const deleteWorkspace = async (workspaceId: string, workspaceName: string) => {
    if (
      !window.confirm(
        `删除工作区「${workspaceName}」？\n\n它的 SQLite 副本、本体版本、候选、账本和本机问答记录都会一起删除，不能恢复。`,
      )
    ) {
      return
    }
    setError(null)
    setSwitchError(null)
    setNotice(null)
    setDeleting(workspaceId)
    try {
      const remaining = await api.deleteWorkspace(workspaceId)
      await onRefresh()
      setNotice(`已删除「${workspaceName}」。当前工作区：${remaining.workspace.name}。`)
    } catch (cause) {
      setSwitchError(errorMessage(cause))
    } finally {
      setDeleting(null)
    }
  }

  const draftEntities = draft ? Object.values(draft.body.entities) : []
  const draftMetrics = draft ? Object.values(draft.body.metrics) : []
  const draftRelations = draft ? Object.values(draft.body.relations) : []
  const draftProperties = draftEntities.reduce((total, entity) => total + Object.keys(entity.properties).length, 0)

  return (
    <>
      <PageHeading
        eyebrow="数据源"
        title="连接自己的 SQLite"
        lede="上传一个数据库文件，系统会读取结构、外键和样本值，生成一份带证据的本体草稿。草稿不会自动生效，发布前你可以先审核。"
      />

      {notice ? (
        <div className="notice" role="status">
          <Icon name="checkCircle" size={17} /> {notice}
        </div>
      ) : null}
      {error ? <InlineError message={error} /> : null}
      {switchError ? <InlineError message={switchError} /> : null}

      {draft ? (
        <section className="card onboarding-review">
          <div className="card-head">
            <div>
              <p className="section-label">审核草稿 · 尚未发布</p>
              <h2>「{state.workspace.name}」的本体草稿</h2>
            </div>
            <Pill tone="amber" dot>
              待你确认
            </Pill>
          </div>
          <p className="card-copy">
            这些内容来自数据源的结构和采样值。发布前它不会进入问答，也不会替换任何已发布版本。
          </p>
          <div className="draft-stat-grid">
            <div>
              <strong>{draftEntities.length}</strong>
              <span>实体</span>
            </div>
            <div>
              <strong>{draftProperties}</strong>
              <span>属性</span>
            </div>
            <div>
              <strong>{draftRelations.length}</strong>
              <span>关系</span>
            </div>
            <div>
              <strong>{draftMetrics.length}</strong>
              <span>候选指标</span>
            </div>
            <div>
              <strong>{draft.notes.length}</strong>
              <span>提示</span>
            </div>
          </div>

          {draft.notes.length > 0 ? (
            <div className="draft-notes">
              <h3>自动推断的提示</h3>
              <ul>
                {draft.notes.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="draft-preview-grid">
            <div>
              <h3>实体与属性</h3>
              <div className="draft-entity-list">
                {draftEntities.map((entity) => (
                  <details key={entity.name} className="draft-entity">
                    <summary>
                      <span>
                        <strong>{entity.label}</strong>
                        <code>{entity.name}</code>
                      </span>
                      <small>
                        {Object.keys(entity.properties).length} 个字段 · {entity.evidence.length} 条证据
                      </small>
                    </summary>
                    <ul className="draft-property-list">
                      {Object.values(entity.properties).map((property) => (
                        <li key={property.name}>
                          <div>
                            <strong>{property.label}</strong>
                            <code>{property.name}</code>
                            <span>
                              {property.type} · {property.role}
                            </span>
                          </div>
                          <small>
                            {property.evidence.map((item) => item.detail).join('；') || property.column}
                          </small>
                        </li>
                      ))}
                    </ul>
                  </details>
                ))}
              </div>
            </div>
            <div>
              <h3>指标口径</h3>
              {draftMetrics.length > 0 ? (
                <ul className="draft-preview-list">
                  {draftMetrics.map((metric) => (
                    <li key={metric.name}>
                      <strong>{metric.label}</strong>
                      <span>{metric.name}</span>
                      <small>
                        {metric.agg}
                        {metric.property ? ` · ${metric.entity}.${metric.property}` : ` · ${metric.entity}`}
                        {' · '}证据 {metric.evidence.length} 条
                      </small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="card-copy">
                  这次没有自动推断出指标。你仍然可以发布本体，之后再补充指标口径。
                </p>
              )}
              <h3 className="draft-section-heading">关系</h3>
              {draftRelations.length > 0 ? (
                <ul className="draft-preview-list">
                  {draftRelations.map((relation) => (
                    <li key={relation.name}>
                      <strong>{relation.label}</strong>
                      <span>
                        {relation.from} → {relation.to}
                      </span>
                      <small>
                        {relation.cardinality} · {relation.evidence.map((item) => item.detail).join('；')}
                      </small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="card-copy">没有自动推断出可安全连接的关系。</p>
              )}
            </div>
          </div>

          <DraftEditor draft={draft} onRefresh={onRefresh} />

          <div className="onboarding-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void publish()}
              disabled={publishing}
            >
              {publishing ? <Spinner label="正在发布" /> : '确认并发布本体'}
              {!publishing ? <Icon name="check" size={15} /> : null}
            </button>
            <span className="muted">发布后生成 v1，并切换到当前工作区。</span>
          </div>
          {publishError ? <InlineError message={publishError} onRetry={() => void publish()} /> : null}
        </section>
      ) : null}

      <div className="onboarding-grid">
        <section className="card onboarding-upload-card">
          <div className="card-head">
            <div>
              <p className="section-label">新建工作区</p>
              <h2>上传 SQLite 文件</h2>
            </div>
            <Pill tone="blue">仅本机</Pill>
          </div>
          <form className="onboarding-form" onSubmit={(event) => void submit(event)}>
            <div className="field">
              <label htmlFor="onboarding-name">工作区名称</label>
              <input
                id="onboarding-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：销售分析"
                maxLength={60}
                disabled={busy}
              />
            </div>
            <div className="field">
              <label htmlFor="onboarding-file">SQLite 文件</label>
              <input
                ref={fileInput}
                id="onboarding-file"
                className="file-hidden"
                type="file"
                accept=".sqlite,.sqlite3,.db,application/vnd.sqlite3"
                onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}
                disabled={busy}
              />
              <div className="upload-file">
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => fileInput.current?.click()}
                  disabled={busy}
                >
                  选择文件
                </button>
                <span>{file ? `${file.name} · ${(file.size / 1024).toFixed(1)} KB` : '尚未选择 · 最大 8 MB'}</span>
              </div>
            </div>
            <div className="onboarding-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? <Spinner label="正在读取结构" /> : '上传并生成草稿'}
                {!busy ? <Icon name="plus" size={16} /> : null}
              </button>
              <span className="muted">上传和草稿都只保存在本机。</span>
            </div>
          </form>
        </section>

        <section className="card onboarding-side">
          <p className="section-label">可预期</p>
          <h2>这一步会发生什么</h2>
          <ol className="onboarding-steps">
            <li>
              <strong>读取结构</strong>
              <span>表、字段、主键、外键、基数和低基数样本值。</span>
            </li>
            <li>
              <strong>生成草稿</strong>
              <span>实体、属性、关系和指标都附来源证据；推断有异常时会显示提示。</span>
            </li>
            <li>
              <strong>由你发布</strong>
              <span>草稿在确认前不参与问答，也不会覆盖已有本体。</span>
            </li>
          </ol>
          <p className="card-copy">
            这一版可以查看结构、关系、指标和证据，也可以修改业务名、同义词、指标聚合和指标字段；
            表列结构、where 过滤、scale 与关系仍未开放编辑。
          </p>
        </section>
      </div>

      <section className="card onboarding-workspaces">
        <div className="card-head">
          <div>
            <p className="section-label">本地工作区</p>
            <h2>数据源与本体版本</h2>
          </div>
          <Pill tone="neutral">{state.workspaces.length} 个</Pill>
        </div>
        <ul className="workspace-option-list">
          {state.workspaces.map((workspace) => (
            <li key={workspace.id} className={workspace.isActive ? 'workspace-option active' : 'workspace-option'}>
              <span className="workspace-option-avatar" aria-hidden="true">
                {workspace.name.trim().slice(0, 1).toUpperCase() || 'W'}
              </span>
              <div className="workspace-option-main">
                <strong>{workspace.name}</strong>
                <span>
                  <Icon name="database" size={12} /> {workspace.sourceLabel}
                  {workspace.ontologyVersion ? ` · 已发布 ${workspace.ontologyVersion}` : ' · 尚无发布版本'}
                  {workspace.hasDraft ? ' · 草稿待审' : ''}
                </span>
              </div>
              <span className="workspace-option-actions">
                {workspace.isActive ? (
                  <Pill tone="green" dot>
                    当前
                  </Pill>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => void switchWorkspace(workspace.id, workspace.name)}
                    disabled={switching !== null || deleting !== null || busy || publishing}
                  >
                    {switching === workspace.id ? <Spinner label="切换中" /> : '切换'}
                  </button>
                )}
                {workspace.id !== 'commerce-demo' ? (
                  <button
                    type="button"
                    className="text-button workspace-delete"
                    onClick={() => void deleteWorkspace(workspace.id, workspace.name)}
                    disabled={deleting !== null || switching !== null || busy || publishing}
                  >
                    {deleting === workspace.id ? <Spinner label="删除中" /> : '删除'}
                  </button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
        <p className="eval-set-hint">
          删除会移除这个工作区在本机的 SQLite 副本、本体版本、候选、账本和问答记录，不能恢复。Commerce demo 被保留为示例。
        </p>
      </section>
    </>
  )
}
