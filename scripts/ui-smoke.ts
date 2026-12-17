import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

function argument(name: string): string | undefined {
  const prefix = `--${name}=`
  const index = process.argv.findIndex((value) => value === `--${name}` || value.startsWith(prefix))
  if (index < 0) return undefined
  const value = process.argv[index]
  if (value === undefined) return undefined
  if (value === `--${name}`) return process.argv[index + 1]
  return value.slice(prefix.length)
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const baseUrl = argument('base') ?? 'http://127.0.0.1:4320'
const outDir = resolve(argument('out') ?? join(repoRoot, '.ontoagent', 'screenshots'))
const chromePath =
  argument('chrome') ??
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

if (!existsSync(chromePath)) {
  throw new Error(`Chrome was not found at ${chromePath}. Set CHROME_PATH.`)
}
mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch({
  executablePath: chromePath,
  headless: true,
  args: ['--disable-gpu'],
})
const context = await browser.newContext({
  viewport: { width: 1440, height: 1100 },
  deviceScaleFactor: 1,
  locale: 'zh-CN',
})
const page = await context.newPage()
const consoleErrors: string[] = []
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text())
})
page.on('pageerror', (error) => consoleErrors.push(error.message))

async function visit(route: string, fileName: string, heading: string): Promise<void> {
  await page.goto(`${baseUrl}/#/${route}`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: heading, level: 1 }).waitFor({ timeout: 20_000 })
  await page.screenshot({ path: join(outDir, fileName), fullPage: true })
  console.log(`captured ${route}: ${fileName}`)
}

const report: {
  baseUrl: string
  outDir: string
  steps: string[]
  consoleErrors: string[]
  askAnswer?: string
} = { baseUrl, outDir, steps: [], consoleErrors }
try {
  await visit('overview', 'overview.png', '把问题变成可信的答案')
  report.steps.push('overview')

  await visit('onboarding', 'onboarding.png', '连接自己的 SQLite')
  report.steps.push('onboarding')

  await visit('ask', 'ask.png', '今天想了解什么？')
  if (!argument('skip-ask')) {
    await page.locator('textarea[aria-label="输入业务问题"]').fill('2024年各区域的订单金额')
    await page.locator('.composer-submit').click()
    await page.locator('.chat-entry .answer-status-row').first().waitFor({ timeout: 90_000 })
    const statusText = await page.locator('.chat-entry .answer-status-row').first().innerText()
    if (!statusText.includes('已回答')) {
      throw new Error(`The smoke question did not get an answered result: ${statusText}`)
    }
    await page.locator('.trace-details summary').first().click()
    await page.screenshot({ path: join(outDir, 'ask-answer.png'), fullPage: true })
    report.askAnswer = (await page.locator('.chat-entry').first().innerText()).slice(0, 600)
    report.steps.push('ask-answer')
  }

  await visit('ontology', 'ontology-metrics.png', '已发布的知识，有据可查')
  await page.getByRole('tab', { name: /实体/ }).click()
  await page.screenshot({ path: join(outDir, 'ontology-entities.png'), fullPage: true })
  report.steps.push('ontology')

  await visit('evolve', 'evolve.png', '把一次失败，变成一个可验证的改进')
  report.steps.push('evolve')

  await visit('evals', 'evals.png', '先看住退化，再谈准确率')
  report.steps.push('evals')

  await visit('audit', 'audit.png', '每一次变更，都能追溯到证据')
  report.steps.push('audit')

  await visit('settings', 'settings.png', '数据源、模型和边界')
  report.steps.push('settings')

  if (consoleErrors.length > 0) {
    process.exitCode = 1
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
}
