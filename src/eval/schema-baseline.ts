import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import {
  deepSeekApiConfigFromEnv,
  normalizeDeepSeekUsage,
  type DeepSeekUsage,
} from '../adapters/deepseek-planner.ts'
import type { JsonScalar } from '../domain/ontology.ts'
import type { SourceSnapshot } from '../domain/source.ts'

export const BASELINE_PROMPT_VERSION = 'phase4-schema-sql-v1'
export const BASELINE_MAX_TOKENS = 1200
export const BASELINE_TIMEOUT_MS = 60_000
export const BASELINE_MAX_ATTEMPTS = 2
export const BASELINE_RESULT_ROW_LIMIT = 10_000

const MAX_SAMPLE_ROWS = 3

export type SchemaResultRow = Record<string, JsonScalar>
export type SchemaSampleRows = Record<string, SchemaResultRow[]>

export interface SchemaBaselineSqlAnswer {
  kind: 'sql'
  sql: string
}

export interface SchemaBaselineClarificationAnswer {
  kind: 'clarification'
  reason: string
}

export type SchemaBaselineAnswer = SchemaBaselineSqlAnswer | SchemaBaselineClarificationAnswer

export interface SchemaPromptColumn {
  name: string
  declared_type: string
  nullable: boolean
  primary_key?: true
  unique?: true
  references?: { table: string; column: string }
}

export interface SchemaPromptTable {
  name: string
  columns: SchemaPromptColumn[]
  primary_key?: string[]
  foreign_keys?: Array<{ from: string; table: string; to: string }>
  row_count?: number
  sample_rows: SchemaResultRow[]
}

/**
 * The structural schema view shared by the schema-only baselines. It includes
 * declared types, keys, row counts and bounded sample rows, but deliberately
 * omits profiled value lists and every reviewed business label or definition.
 */
export function buildSchemaPromptTables(
  snapshot: SourceSnapshot,
  sampleRows: SchemaSampleRows,
): SchemaPromptTable[] {
  return snapshot.tables.map((table) => {
    const primaryKey =
      table.primaryKeyColumns && table.primaryKeyColumns.length > 0
        ? table.primaryKeyColumns
        : table.columns.filter((column) => column.primaryKey).map((column) => column.name)
    const foreignKeys = table.columns
      .filter((column) => column.references !== undefined)
      .map((column) => ({
        from: column.name,
        table: column.references!.table,
        to: column.references!.column,
      }))
    return {
      name: table.name,
      columns: table.columns.map((column) => ({
        name: column.name,
        declared_type: column.declaredType,
        nullable: column.nullable,
        ...(column.primaryKey ? { primary_key: true } : {}),
        ...(column.unique ? { unique: true } : {}),
        ...(column.references
          ? { references: { table: column.references.table, column: column.references.column } }
          : {}),
      })),
      ...(primaryKey.length > 0 ? { primary_key: primaryKey } : {}),
      ...(foreignKeys.length > 0 ? { foreign_keys: foreignKeys } : {}),
      ...(table.rowCount !== undefined ? { row_count: table.rowCount } : {}),
      sample_rows: (sampleRows[table.name] ?? []).slice(0, MAX_SAMPLE_ROWS),
    }
  })
}

/**
 * Build the schema-only prompt. The snapshot contributes names, SQLite
 * declared types, key constraints and references; sample rows are the only
 * data values. Ontology labels, descriptions, synonyms, metric definitions,
 * evidence and profiled value lists are deliberately never included.
 */
export function buildSchemaPrompt(
  snapshot: SourceSnapshot,
  sampleRows: SchemaSampleRows,
  question = '',
): { system: string; user: string } {
  const tables = buildSchemaPromptTables(snapshot, sampleRows)

  const system = `You answer analytics questions about a SQLite database using only the schema and sample rows below. Reply with exactly one JSON object and nothing else.

Response format
Answerable question:
{"kind":"sql","sql":"<one SQLite SELECT or WITH ... SELECT statement>"}
Cannot answer safely:
{"kind":"clarification","reason":"<short reason>"}

Rules
- Write exactly one SQLite statement. It must be a SELECT or a WITH ... SELECT whose top-level statement is SELECT.
- Do not write or change anything. Never use INSERT, UPDATE, DELETE, REPLACE, CREATE, DROP, ALTER, ATTACH, DETACH, PRAGMA, VACUUM, REINDEX, ANALYZE, transaction control, or load_extension. Do not use PRAGMA table-valued functions.
- Do not include SQL comments, and do not put more than one statement in the SQL. A single trailing semicolon is allowed.
- Use only tables and columns listed below. Quote identifiers when needed. SQLite declared types are shown; dates and timestamps are stored as text.
- The question tells you the required output columns and their order. Return exactly those columns in that order. Column aliases are allowed and ignored by the checker; values and column order are not.
- If the question requires an ordering (ranking, top, bottom, latest, earliest, sorted, and so on), use ORDER BY so the result rows come out in that order. Otherwise row order is ignored and rows are compared as a multiset.
- Return all rows the question asks for. Use LIMIT only when the question asks for a bounded number of rows.
- Use literal values supported by the question or sample rows. Do not invent a business definition, a value, or an unsafe join that changes the meaning of a count.
- If the question is ambiguous, asks for a concept the schema does not define, or cannot be answered exactly from this schema, return "clarification" instead of guessing.
- Return only the JSON object: no markdown fences and no extra text.

The schema is the complete list of tables and columns. Sample rows are illustrative only, not exhaustive.

## SQLite schema (${tables.length} tables)
${JSON.stringify({ dialect: 'sqlite', tables }, null, 2)}

Prompt version: ${BASELINE_PROMPT_VERSION}`

  const user = `Question: ${question}
Return only the JSON object.`
  return { system, user }
}

// ---------------------------------------------------------------------------
// Read-only SQL validation
// ---------------------------------------------------------------------------

export type ReadOnlySqlValidation =
  | { ok: true; sql: string }
  | { ok: false; reason: string }

type SqlTokenKind = 'word' | 'quoted' | 'string' | 'number' | 'punct'

interface SqlToken {
  kind: SqlTokenKind
  value: string
}

const FORBIDDEN_SQL_WORDS = new Set([
  'insert',
  'update',
  'delete',
  'create',
  'drop',
  'alter',
  'attach',
  'detach',
  'pragma',
  'vacuum',
  'reindex',
  'analyze',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'release',
  'transaction',
])

function invalidSql(reason: string): ReadOnlySqlValidation {
  return { ok: false, reason }
}

function isWord(token: SqlToken | undefined, word: string): boolean {
  return token?.kind === 'word' && token.value.toUpperCase() === word
}

function isPunct(token: SqlToken | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value
}

function isIdentifierStart(char: string): boolean {
  return /[A-Za-z_]/.test(char) || char.charCodeAt(0) > 127
}

function isIdentifierPart(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char) || char.charCodeAt(0) > 127
}

function readQuotedIdentifier(
  sql: string,
  start: number,
  quote: string,
): { ok: true; value: string; next: number } | { ok: false; reason: string } {
  let value = ''
  let index = start + 1
  while (index < sql.length) {
    const char = sql[index]!
    if (char === quote) {
      if (sql[index + 1] === quote) {
        value += quote
        index += 2
        continue
      }
      return { ok: true, value, next: index + 1 }
    }
    value += char
    index++
  }
  return { ok: false, reason: 'Unterminated quoted identifier in SQL.' }
}

function skipStringLiteral(sql: string, start: number): number | undefined {
  let index = start + 1
  while (index < sql.length) {
    if (sql[index] === "'") {
      if (sql[index + 1] === "'") {
        index += 2
        continue
      }
      return index + 1
    }
    index++
  }
  return undefined
}

function tokenizeSql(sql: string): { ok: true; tokens: SqlToken[] } | { ok: false; reason: string } {
  const tokens: SqlToken[] = []
  let index = 0
  while (index < sql.length) {
    const char = sql[index]!
    if (/\s/.test(char)) {
      index++
      continue
    }
    if (char === '-' && sql[index + 1] === '-') return { ok: false, reason: 'SQL comments are not allowed.' }
    if (char === '/' && sql[index + 1] === '*') return { ok: false, reason: 'SQL comments are not allowed.' }
    if (char === "'") {
      const next = skipStringLiteral(sql, index)
      if (next === undefined) return { ok: false, reason: 'Unterminated string literal in SQL.' }
      tokens.push({ kind: 'string', value: sql.slice(index, next) })
      index = next
      continue
    }
    if (char === '"' || char === '`') {
      const quoted = readQuotedIdentifier(sql, index, char)
      if (!quoted.ok) return quoted
      tokens.push({ kind: 'quoted', value: quoted.value })
      index = quoted.next
      continue
    }
    if (char === '[') {
      const close = sql.indexOf(']', index + 1)
      if (close < 0) return { ok: false, reason: 'Unterminated bracketed identifier in SQL.' }
      tokens.push({ kind: 'quoted', value: sql.slice(index + 1, close) })
      index = close + 1
      continue
    }
    if (/[0-9]/.test(char)) {
      const match = /^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/.exec(sql.slice(index))
      if (match) {
        tokens.push({ kind: 'number', value: match[0] })
        index += match[0].length
        continue
      }
    }
    if (isIdentifierStart(char)) {
      let end = index + 1
      while (end < sql.length && isIdentifierPart(sql[end]!)) end++
      tokens.push({ kind: 'word', value: sql.slice(index, end) })
      index = end
      continue
    }
    tokens.push({ kind: 'punct', value: char })
    index++
  }
  return { ok: true, tokens }
}

function skipBalanced(tokens: SqlToken[], start: number): number | string {
  let depth = 0
  for (let index = start; index < tokens.length; index++) {
    if (isPunct(tokens[index], '(')) depth++
    else if (isPunct(tokens[index], ')')) {
      depth--
      if (depth === 0) return index + 1
      if (depth < 0) return 'Unbalanced parentheses in SQL.'
    }
  }
  return 'Unbalanced parentheses in SQL.'
}

function validateWithStatement(tokens: SqlToken[]): string | null {
  let index = 1
  if (isWord(tokens[index], 'RECURSIVE')) index++
  for (;;) {
    const name = tokens[index]
    if (!name || (name.kind !== 'word' && name.kind !== 'quoted')) {
      return 'WITH needs a common table expression name.'
    }
    index++
    if (isPunct(tokens[index], '(')) {
      const next = skipBalanced(tokens, index)
      if (typeof next === 'string') return next
      index = next
    }
    if (!isWord(tokens[index], 'AS')) return 'WITH needs AS ( ... ) for each common table expression.'
    index++
    if (isWord(tokens[index], 'NOT')) {
      index++
      if (!isWord(tokens[index], 'MATERIALIZED')) return 'WITH only allows NOT MATERIALIZED after AS.'
      index++
    } else if (isWord(tokens[index], 'MATERIALIZED')) {
      index++
    }
    if (!isPunct(tokens[index], '(')) return 'WITH needs a parenthesized common table expression body.'
    const next = skipBalanced(tokens, index)
    if (typeof next === 'string') return next
    index = next
    if (isPunct(tokens[index], ',')) {
      index++
      continue
    }
    break
  }
  return isWord(tokens[index], 'SELECT') ? null : 'WITH must finish with a top-level SELECT.'
}

/**
 * Static gate in front of a read-only connection. It accepts exactly one
 * SELECT or WITH ... SELECT statement, rejects comments outright (so comment
 * splitting cannot hide syntax), and refuses write/DDL/transaction keywords,
 * PRAGMA table-valued functions, ATTACH/DETACH and load_extension anywhere in
 * the token stream. The connection opened by the baseline is read-only too.
 */
export function validateReadOnlySql(sql: string): ReadOnlySqlValidation {
  if (typeof sql !== 'string') return invalidSql('SQL must be a string.')
  const text = sql.trim()
  if (text === '') return invalidSql('SQL is empty.')
  if (text.includes('\u0000')) return invalidSql('SQL contains a NUL character.')

  const tokenized = tokenizeSql(text)
  if (!tokenized.ok) return invalidSql(tokenized.reason)
  const tokens = tokenized.tokens
  if (tokens.length === 0) return invalidSql('SQL is empty.')

  let end = tokens.length
  if (isPunct(tokens[end - 1], ';')) end--
  if (end === 0) return invalidSql('SQL is empty.')
  for (let index = 0; index < end; index++) {
    if (isPunct(tokens[index], ';')) return invalidSql('Only one SQL statement is allowed.')
  }
  const statement = tokens.slice(0, end)

  for (let index = 0; index < statement.length; index++) {
    const token = statement[index]!
    const lower = token.value.toLowerCase()
    if (token.kind === 'word' && FORBIDDEN_SQL_WORDS.has(lower)) {
      return invalidSql(`Forbidden SQL keyword: ${token.value.toUpperCase()}.`)
    }
    if (token.kind === 'word' && lower === 'replace' && !isPunct(statement[index + 1], '(')) {
      return invalidSql('Forbidden SQL keyword: REPLACE.')
    }
    if (token.kind === 'word' || token.kind === 'quoted') {
      if (lower === 'load_extension') return invalidSql('load_extension is not allowed.')
      if (lower.startsWith('pragma_')) return invalidSql('PRAGMA table-valued functions are not allowed.')
    }
  }

  const first = statement[0]!
  if (isWord(first, 'SELECT')) return { ok: true, sql: text }
  if (!isWord(first, 'WITH')) return invalidSql('Only a single SELECT or WITH ... SELECT statement is allowed.')
  const withFailure = validateWithStatement(statement)
  return withFailure === null ? { ok: true, sql: text } : invalidSql(withFailure)
}

// ---------------------------------------------------------------------------
// Deterministic judging helpers
// ---------------------------------------------------------------------------

function roundNumber(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

export function roundSqlNumber(value: number): number {
  return roundNumber(value)
}

function valueRowKey(row: Record<string, JsonScalar>): string {
  return JSON.stringify(
    Object.values(row).map((value) => (typeof value === 'number' ? roundNumber(value) : value)),
  )
}

/**
 * Compare result values. Column aliases are ignored because only values are
 * compared, but column count and column order are enforced. With
 * `orderSensitive` false (the default), rows are compared as a multiset.
 */
export function compareExpectedRows(
  actual: Array<Record<string, JsonScalar>>,
  expected: Array<Record<string, JsonScalar>>,
  orderSensitive = false,
): boolean {
  if (actual.length === 0 || expected.length === 0) return actual.length === expected.length
  const actualColumns = Object.keys(actual[0]!).length
  const expectedColumns = Object.keys(expected[0]!).length
  if (actualColumns !== expectedColumns) return false
  if (actual.some((row) => Object.keys(row).length !== actualColumns)) return false
  if (expected.some((row) => Object.keys(row).length !== expectedColumns)) return false

  const left = actual.map(valueRowKey)
  const right = expected.map(valueRowKey)
  if (orderSensitive) return left.every((row, index) => row === right[index])
  left.sort()
  right.sort()
  return left.every((row, index) => row === right[index])
}

export interface JudgeableCase {
  expected?: Array<Record<string, JsonScalar>>
  expectClarification?: boolean
  orderSensitive?: boolean
}

export type Phase4Observation =
  | { kind: 'sql'; executed: true; rows: Array<Record<string, JsonScalar>> }
  | { kind: 'sql'; executed: false }
  | { kind: 'clarification' }
  | { kind: 'error' }

export interface CaseJudgement {
  outcome: 'correct' | 'wrong' | 'error'
  detail?: string
}

/**
 * Pure, deterministic per-call scoring. Clarification cases accept only a
 * clarification: any SQL answer is wrong even when that SQL failed. For
 * answerable cases a clarification is a wrong answer, while a protocol error,
 * timeout or failed SQL execution is an error.
 */
export function judgeCase(testCase: JudgeableCase, observation: Phase4Observation): CaseJudgement {
  if (testCase.expectClarification === true) {
    if (observation.kind === 'clarification') return { outcome: 'correct' }
    if (observation.kind === 'sql') return { outcome: 'wrong', detail: 'sql-on-clarification' }
    return { outcome: 'error', detail: 'protocol-error' }
  }
  if (observation.kind === 'error') return { outcome: 'error', detail: 'protocol-error' }
  if (observation.kind === 'clarification') return { outcome: 'wrong', detail: 'unexpected-clarification' }
  if (!observation.executed) return { outcome: 'error', detail: 'sql-not-executed' }
  if (testCase.expected === undefined) throw new Error('An answerable case needs expected rows.')
  return compareExpectedRows(observation.rows, testCase.expected, testCase.orderSensitive === true)
    ? { outcome: 'correct' }
    : { outcome: 'wrong', detail: 'rows-differ' }
}

// ---------------------------------------------------------------------------
// Schema-only DeepSeek caller
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class SchemaBaselineProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SchemaBaselineProtocolError'
  }
}

function readJsonObject(content: string): unknown {
  const trimmed = content.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        // fall through to the protocol error below
      }
    }
    throw new SchemaBaselineProtocolError('DeepSeek returned content that is not a JSON object')
  }
}

/** Parse the model reply as untrusted data; never accept an untyped shape. */
export function parseSchemaBaselineAnswer(content: string): SchemaBaselineAnswer {
  const raw = readJsonObject(content)
  if (!isRecord(raw)) throw new SchemaBaselineProtocolError('Baseline reply must be a JSON object')
  if (raw.kind === 'sql') {
    if (typeof raw.sql !== 'string' || raw.sql.trim() === '') {
      throw new SchemaBaselineProtocolError('sql must be a non-empty string')
    }
    return { kind: 'sql', sql: raw.sql.trim() }
  }
  if (raw.kind === 'clarification') {
    if (raw.reason !== undefined && typeof raw.reason !== 'string') {
      throw new SchemaBaselineProtocolError('clarification.reason must be a string')
    }
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
    return { kind: 'clarification', reason: reason === '' ? 'No reason provided.' : reason }
  }
  throw new SchemaBaselineProtocolError('Baseline reply needs kind "sql" or "clarification"')
}

export interface SchemaBaselineUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens: number
}

export type SchemaBaselineErrorCode = 'transport' | 'timeout' | 'http' | 'protocol'

export interface SchemaBaselineTrace {
  attempt: number
  model: string
  latencyMs: number
  ok: boolean
  outcome?: 'sql' | 'clarification'
  httpStatus?: number
  finishReason?: string
  usage?: DeepSeekUsage
  error?: string
  failure?: SchemaBaselineErrorCode
}

export interface SchemaBaselineExecution {
  validated: boolean
  executed: boolean
  rows?: SchemaResultRow[]
  /** Actual result size when the caller asked for a bounded preview. */
  totalRowCount?: number
  error?: string
  errorCode?: 'validation' | 'execution' | 'result-limit'
}

export interface SchemaBaselineCallDiagnostics {
  parsedAnswer: SchemaBaselineAnswer | null
  /** Whole per-call latency: API round trips, validation and SQL execution. */
  latencyMs: number
  /** Sum of the per-attempt API latencies. */
  apiLatencyMs: number
  attempts: number
  usage: SchemaBaselineUsage
  error: string | null
  errorCode: SchemaBaselineErrorCode | null
  execution: SchemaBaselineExecution | null
}

export interface SchemaBaselineOptions {
  apiKey: string
  databasePath: string
  baseUrl?: string
  model?: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxTokens?: number
  onTrace?: (trace: SchemaBaselineTrace) => void
}

function emptyUsage(): SchemaBaselineUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 }
}

function addUsage(target: SchemaBaselineUsage, usage: DeepSeekUsage | undefined): void {
  if (!usage) return
  target.promptTokens += usage.promptTokens
  target.completionTokens += usage.completionTokens
  target.totalTokens += usage.totalTokens
  target.cachedPromptTokens += usage.cachedPromptTokens ?? 0
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join('[REDACTED]')
}

function extractApiError(text: string): string {
  try {
    const parsed = JSON.parse(text) as unknown
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === 'string') return parsed.error.message
      if (typeof parsed.message === 'string') return parsed.message
    }
  } catch {
    // fall through to a bounded plain-text message
  }
  return text.slice(0, 300) || 'empty error body'
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

function roundLatency(value: number): number {
  return Math.round(value * 100) / 100
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function toJsonScalar(value: unknown): JsonScalar {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') {
    const number = Number(value)
    return Number.isSafeInteger(number) ? number : value.toString()
  }
  if (value instanceof Uint8Array) return `[blob ${value.byteLength} bytes]`
  return value === undefined ? null : String(value)
}

function normalizeRow(row: Record<string, unknown>): SchemaResultRow {
  const output: SchemaResultRow = {}
  for (const [column, value] of Object.entries(row)) output[column] = toJsonScalar(value)
  return output
}

export interface ExecuteReadOnlySqlOptions {
  maxRows?: number
  previewRows?: number
}

/**
 * Validate and execute one read-only statement. With `previewRows` set, only
 * that many rows are retained while all rows are counted up to the same hard
 * result limit as the schema-only baseline. The connection itself is opened
 * read-only by the caller and the static gate runs before SQLite sees the SQL.
 */
export function executeReadOnlySql(
  db: DatabaseSync,
  sql: string,
  options: ExecuteReadOnlySqlOptions = {},
): SchemaBaselineExecution {
  const validation = validateReadOnlySql(sql)
  if (!validation.ok) {
    return { validated: false, executed: false, error: validation.reason, errorCode: 'validation' }
  }
  const maxRows = Math.max(1, Math.floor(options.maxRows ?? BASELINE_RESULT_ROW_LIMIT))
  const previewRows =
    options.previewRows === undefined ? undefined : Math.max(0, Math.floor(options.previewRows))
  try {
    const statement = db.prepare(validation.sql)
    const rows: SchemaResultRow[] = []
    let totalRowCount = 0
    for (const row of statement.iterate()) {
      if (totalRowCount >= maxRows) {
        return {
          validated: true,
          executed: false,
          error: `Result exceeded ${maxRows} rows.`,
          errorCode: 'result-limit',
        }
      }
      totalRowCount++
      if (previewRows === undefined || rows.length < previewRows) {
        rows.push(normalizeRow(row as Record<string, unknown>))
      }
    }
    return {
      validated: true,
      executed: true,
      rows,
      ...(previewRows !== undefined ? { totalRowCount } : {}),
    }
  } catch (error) {
    return { validated: true, executed: false, error: errorMessage(error), errorCode: 'execution' }
  }
}

/**
 * The schema-only control arm. It shares the DeepSeek endpoint conventions
 * with DeepSeekPlanner but receives only a SQLite schema and sample rows. It
 * owns a separate read-only connection for sampling and SQL execution.
 */
export class SchemaBaseline {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly model: string
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly maxTokens: number
  private readonly fetchImpl: typeof fetch
  private readonly onTrace: ((trace: SchemaBaselineTrace) => void) | undefined
  private readonly db: DatabaseSync

  constructor(options: SchemaBaselineOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new Error('A DeepSeek API key is required.')
    }
    this.apiKey = options.apiKey.trim()
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '')
    this.model = options.model ?? 'deepseek-v4-pro'
    this.timeoutMs = options.timeoutMs ?? BASELINE_TIMEOUT_MS
    this.maxAttempts = options.maxAttempts ?? BASELINE_MAX_ATTEMPTS
    this.retryDelayMs = options.retryDelayMs ?? 400
    this.maxTokens = options.maxTokens ?? BASELINE_MAX_TOKENS
    this.fetchImpl = options.fetch ?? fetch
    this.onTrace = options.onTrace
    this.db = new DatabaseSync(options.databasePath, { readOnly: true })
  }

  /** Read a bounded number (1-3) of rows per table for the prompt. */
  sampleRows(snapshot: SourceSnapshot, limit = MAX_SAMPLE_ROWS): SchemaSampleRows {
    const bounded = Math.max(1, Math.min(MAX_SAMPLE_ROWS, Math.floor(limit)))
    const samples: SchemaSampleRows = {}
    for (const table of snapshot.tables) {
      const rows = this.db
        .prepare(`SELECT * FROM ${quoteIdentifier(table.name)} LIMIT ${bounded}`)
        .all() as Array<Record<string, unknown>>
      samples[table.name] = rows.map(normalizeRow)
    }
    return samples
  }

  private trace(trace: SchemaBaselineTrace): void {
    this.onTrace?.(trace)
  }

  private executeSql(sql: string): SchemaBaselineExecution {
    return executeReadOnlySql(this.db, sql)
  }

  /**
   * Ask the model once (with up to `maxAttempts` API attempts for transport or
   * JSON-protocol failures), validate its SQL, and execute it read-only.
   * Results that are merely wrong are never retried.
   */
  async call(input: {
    question: string
    snapshot: SourceSnapshot
    sampleRows: SchemaSampleRows
  }): Promise<SchemaBaselineCallDiagnostics> {
    const startedAt = performance.now()
    const prompt = buildSchemaPrompt(input.snapshot, input.sampleRows, input.question)
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      response_format: { type: 'json_object' },
      stream: false,
      thinking: { type: 'disabled' },
      temperature: 0,
      max_tokens: this.maxTokens,
    }
    const url = `${this.baseUrl}/chat/completions`
    const usage = emptyUsage()
    let apiLatencyMs = 0
    let attempts = 0
    let parsedAnswer: SchemaBaselineAnswer | null = null
    let lastError: string | null = null
    let errorCode: SchemaBaselineErrorCode | null = null

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      attempts = attempt
      const attemptStarted = performance.now()
      let response: Response
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (error) {
        const latencyMs = roundLatency(performance.now() - attemptStarted)
        apiLatencyMs += latencyMs
        const message = redactSecret(errorMessage(error), this.apiKey)
        const failure: SchemaBaselineErrorCode = isTimeoutError(error) ? 'timeout' : 'transport'
        this.trace({ attempt, model: this.model, latencyMs, ok: false, failure, error: message })
        lastError = `DeepSeek request failed: ${message}`
        errorCode = failure
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }

      let text: string
      try {
        text = await response.text()
      } catch (error) {
        const latencyMs = roundLatency(performance.now() - attemptStarted)
        apiLatencyMs += latencyMs
        const message = redactSecret(errorMessage(error), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          httpStatus: response.status,
          failure: 'transport',
          error: message,
        })
        lastError = `DeepSeek response body failed: ${message}`
        errorCode = 'transport'
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }
      const latencyMs = roundLatency(performance.now() - attemptStarted)
      apiLatencyMs += latencyMs

      if (!response.ok) {
        const detail = redactSecret(extractApiError(text), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          httpStatus: response.status,
          failure: 'http',
          error: detail,
        })
        lastError = `DeepSeek API HTTP ${response.status}: ${detail}`
        errorCode = 'http'
        if (attempt < this.maxAttempts && isRetryableStatus(response.status)) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }

      let completion: Record<string, unknown>
      try {
        const envelope: unknown = JSON.parse(text)
        if (!isRecord(envelope)) throw new Error('response is not an object')
        completion = envelope
      } catch {
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          failure: 'protocol',
          error: 'response is not JSON',
        })
        lastError = 'DeepSeek returned a non-JSON completion'
        errorCode = 'protocol'
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }

      const choices = Array.isArray(completion.choices) ? completion.choices : []
      const choice = isRecord(choices[0]) ? choices[0] : undefined
      const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
      const message = isRecord(choice?.message) ? choice.message : undefined
      const content = typeof message?.content === 'string' ? message.content : undefined
      const attemptUsage = normalizeDeepSeekUsage(completion.usage)
      addUsage(usage, attemptUsage)

      if (content === undefined || content.trim() === '') {
        const detail =
          finishReason === 'length'
            ? 'DeepSeek hit the output token limit before producing content'
            : 'DeepSeek returned empty content'
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          ...(finishReason ? { finishReason } : {}),
          ...(attemptUsage ? { usage: attemptUsage } : {}),
          failure: 'protocol',
          error: detail,
        })
        lastError = detail
        errorCode = 'protocol'
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }

      try {
        parsedAnswer = parseSchemaBaselineAnswer(content)
      } catch (error) {
        const detail = redactSecret(errorMessage(error), this.apiKey)
        this.trace({
          attempt,
          model: this.model,
          latencyMs,
          ok: false,
          ...(finishReason ? { finishReason } : {}),
          ...(attemptUsage ? { usage: attemptUsage } : {}),
          failure: 'protocol',
          error: detail,
        })
        lastError = detail
        errorCode = 'protocol'
        parsedAnswer = null
        if (attempt < this.maxAttempts) {
          await delay(this.retryDelayMs * attempt)
          continue
        }
        break
      }

      this.trace({
        attempt,
        model: this.model,
        latencyMs,
        ok: true,
        outcome: parsedAnswer.kind,
        ...(finishReason ? { finishReason } : {}),
        ...(attemptUsage ? { usage: attemptUsage } : {}),
      })
      lastError = null
      errorCode = null
      break
    }

    if (parsedAnswer === null) {
      return {
        parsedAnswer: null,
        latencyMs: roundLatency(performance.now() - startedAt),
        apiLatencyMs: roundLatency(apiLatencyMs),
        attempts,
        usage,
        error: lastError ?? 'DeepSeek returned no answer',
        errorCode: errorCode ?? 'protocol',
        execution: null,
      }
    }

    const execution = parsedAnswer.kind === 'sql' ? this.executeSql(parsedAnswer.sql) : null
    return {
      parsedAnswer,
      latencyMs: roundLatency(performance.now() - startedAt),
      apiLatencyMs: roundLatency(apiLatencyMs),
      attempts,
      usage,
      error: null,
      errorCode: null,
      execution,
    }
  }

  close(): void {
    this.db.close()
  }
}

/**
 * Build the schema-only baseline from the same DEEPSEEK_* environment
 * variables the planner uses. The model, endpoint and key therefore match.
 */
export function schemaBaselineFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: { databasePath: string } & Partial<
    Omit<SchemaBaselineOptions, 'apiKey' | 'databasePath' | 'baseUrl' | 'model'>
  >,
): SchemaBaseline {
  const { apiKey, baseUrl, model } = deepSeekApiConfigFromEnv(env)
  return new SchemaBaseline({ ...options, apiKey, baseUrl, model })
}
