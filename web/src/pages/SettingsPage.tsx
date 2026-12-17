import type { ReactNode } from 'react'
import type { PlatformState } from '../types.ts'
import { PageHeading, Pill } from '../components.tsx'
import { Icon } from '../icons.tsx'

function SettingRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="setting-row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

export function SettingsPage({ state }: { state: PlatformState }) {
  const planner = state.planner
  return (
    <>
      <PageHeading
        eyebrow="设置"
        title="数据源、模型和边界"
        lede="这一页显示工作区正在使用什么。模型密钥不会发送到浏览器，也不会被写进日志。"
      />

      <div className="settings-grid">
        <section className="card settings-card">
          <div className="settings-card-head">
            <span className="settings-icon" aria-hidden="true">
              <Icon name="database" size={20} />
            </span>
            <div>
              <p className="section-label">数据源</p>
              <h2>{state.workspace.name}</h2>
            </div>
            <Pill tone="green" dot>
              只读
            </Pill>
          </div>
          <div className="settings-rows">
            <SettingRow label="来源文件" value={state.workspace.sourceLabel} />
            <SettingRow label="当前本体" value={state.ontology?.version ?? '尚未发布'} />
            <SettingRow label="本体版本数" value={state.versions.length} />
            <SettingRow label="实体 / 关系 / 指标" value={`${state.ontology?.counts.entities ?? 0} / ${state.ontology?.counts.relations ?? 0} / ${state.ontology?.counts.metrics ?? 0}`} />
          </div>
          <p className="settings-note">
            数据库连接是只读的。模型只能提出计划，SQL 由语义编译器生成，过滤值全部作为参数绑定。
          </p>
        </section>

        <section className="card settings-card">
          <div className="settings-card-head">
            <span className="settings-icon" aria-hidden="true">
              <Icon name="spark" size={20} />
            </span>
            <div>
              <p className="section-label">模型与规划</p>
              <h2>{planner.label}</h2>
            </div>
            <Pill tone={planner.label === 'DeepSeek' ? 'blue' : 'neutral'}>
              {planner.label === 'DeepSeek' ? '在线模型' : '本地词法'}
            </Pill>
          </div>
          <div className="settings-rows">
            <SettingRow label="规划器" value={planner.label} />
            {planner.model ? <SettingRow label="模型" value={planner.model} /> : null}
            {planner.grounding ? (
              <SettingRow label="指标 grounding" value={planner.grounding === 'strict' ? '严格' : '语义'} />
            ) : null}
            {planner.thinking ? (
              <SettingRow label="思考模式" value={planner.thinking === 'enabled' ? '开启' : '关闭'} />
            ) : null}
          </div>
          <p className="settings-note">
            {planner.label === 'DeepSeek'
              ? 'API key 只从服务器进程的本地环境读取。它不会进入页面、trace、错误文本或仓库。'
              : '当前使用离线词法 planner。要在工作台里使用 DeepSeek，在服务器环境配置 DEEPSEEK_API_KEY 后重启服务。'}
          </p>
        </section>

        <section className="card settings-card settings-card-wide">
          <div className="settings-card-head">
            <span className="settings-icon" aria-hidden="true">
              <Icon name="shield" size={20} />
            </span>
            <div>
              <p className="section-label">当前边界</p>
              <h2>哪些事系统不会自作主张</h2>
            </div>
          </div>
          <ul className="settings-boundaries">
            <li>
              <Icon name="check" size={17} />
              <span>
                <strong>不生成任意 SQL</strong>
                模型只返回 QueryPlan 或澄清；编译器使用本体里的标识符。
              </span>
            </li>
            <li>
              <Icon name="check" size={17} />
              <span>
                <strong>不越过行放大边界</strong>
                沿“多对一”的反方向连接会被拒绝，不会返回看似合理的错数。
              </span>
            </li>
            <li>
              <Icon name="check" size={17} />
              <span>
                <strong>不在没有评测时改口径</strong>
                候选变更必须通过开发集前后评测并由人确认发布，发布后仍可回滚。
              </span>
            </li>
            <li>
              <Icon name="check" size={17} />
              <span>
                <strong>不把开发集当留出集</strong>
                同一批题用来调参和门禁，只能证明没有退化，不能证明泛化。
              </span>
            </li>
          </ul>
        </section>

        <section className="card settings-card settings-card-wide evidence-export-card">
          <div className="settings-card-head">
            <span className="settings-icon" aria-hidden="true">
              <Icon name="shield" size={20} />
            </span>
            <div>
              <p className="section-label">证据与移交</p>
              <h2>导出可独立校验的知识证据包</h2>
            </div>
            <Pill tone={state.schemaHealth.status === 'certified' ? 'green' : 'red'}>
              {state.schemaHealth.status === 'certified' ? '源结构已认证' : '源结构漂移'}
            </Pill>
          </div>
          <p className="settings-note">
            证据包包含本体版本、源结构认证、开发题与预期、评测历史、候选、失败记录和整体摘要。盲留出集只包含名称、版本、哈希与聚合结果，不包含题面、预期或逐题结果。
          </p>
          <div className="evidence-export-actions">
            <a
              className="btn btn-secondary btn-small"
              href="/api/evidence"
              download={`ontoagent-evidence-${state.workspace.id}.json`}
            >
              导出当前工作区证据包
            </a>
            <span>
              用 <code>pnpm evidence:verify --file=&lt;文件&gt;</code> 重算摘要并检查内容一致性。
            </span>
          </div>
          <p className="settings-note">
            当前：{state.versions.length} 个本体版本 · {state.dev.cases.length} 条开发题 · {state.evalHistory.length} 条评测历史 · {state.candidates.length} 个候选。校验只能证明包内一致，不等于签名或来源鉴权。
          </p>
        </section>
      </div>
    </>
  )
}
