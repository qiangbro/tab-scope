import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build, createServer } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const chromePath = process.env.CHROME_PATH
  ?? (process.platform === 'linux' ? '/usr/bin/google-chrome' : undefined)

const readValues = (page) => page.evaluate(() => ({
  tabScope: document.querySelector('#tab-value').dataset.value,
  session: document.querySelector('#session-value').dataset.value,
}))

test('Chrome 复制时隔离，刷新时保留，关闭后新开时清空', { timeout: 45000 }, async (t) => {
  const server = await createServer({ root, server: { host: '127.0.0.1', port: 0 } })
  t.after(() => server.close())
  await server.listen()
  const url = server.resolvedUrls.local[0]

  const extension = await mkdtemp(join(tmpdir(), 'tab-scope-chrome-'))
  t.after(() => rm(extension, { recursive: true, force: true }))
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Tab Scope 测试',
    version: '1.0.0',
    permissions: ['tabs', 'sessions'],
  }))
  await writeFile(join(extension, 'driver.html'), '<title>Tab Scope 测试</title>')

  const browser = await puppeteer.launch({
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    pipe: true,
    enableExtensions: true,
  })
  t.after(() => browser.close())
  const { id: extensionId } = await browser.installExtension(extension)
  const driver = await browser.newPage()
  await driver.goto(`chrome-extension://${extensionId}/driver.html`)

  const original = await browser.newPage()
  await original.goto(url)
  await original.waitForSelector('body[data-ready]')
  const source = fileURLToPath(new URL('../../tab-scope-storage/src/index.js', import.meta.url))
  const operations = await original.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const storage = await openTabScopeStorage()
    sessionStorage.setItem('native-test', '保留')
    storage.setItem('__proto__', '普通键')
    storage.setItem('remove-me', '')
    const before = [storage.length, storage.key(0), storage.getItem('__proto__')]
    storage.removeItem('remove-me')
    const afterRemove = [storage.length, storage.getItem('remove-me')]
    storage.clear()
    return [before, afterRemove, storage.length, storage.key(0), sessionStorage.getItem('native-test')]
  }, `/@fs${source}`)
  assert.deepEqual(operations, [[2, '__proto__', '普通键'], [1, null], 0, null, '保留'])

  await original.locator('#sample').fill('原始标签')
  await original.click('#save')
  assert.deepEqual(await readValues(original), { tabScope: '原始标签', session: '原始标签' })

  const childTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  await original.evaluate(() => { window.open(location.href) })
  const child = await (await childTarget).page()
  await child.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(child), { tabScope: '', session: '原始标签' })
  await child.close()

  const copyTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  await driver.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url })
    await chrome.tabs.duplicate(tab.id)
  }, url)
  const copy = await (await copyTarget).page()
  await copy.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(copy), { tabScope: '', session: '原始标签' })

  await copy.locator('#sample').fill('独立数据')
  await copy.click('#save')
  await Promise.all([original.reload(), copy.reload()])
  await Promise.all([original, copy].map((page) => page.waitForSelector('body[data-ready]')))
  assert.deepEqual(await readValues(original), { tabScope: '原始标签', session: '原始标签' })
  assert.deepEqual(await readValues(copy), { tabScope: '独立数据', session: '独立数据' })
  assert.equal(original.url(), url)
  assert.equal(copy.url(), url)

  await copy.close()
  const restoredTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  await driver.evaluate(() => chrome.sessions.restore())
  const restored = await (await restoredTarget).page()
  await restored.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(restored), { tabScope: '', session: '独立数据' })
  await restored.close()

  const reopened = await browser.newPage()
  await reopened.goto(url)
  await reopened.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(reopened), { tabScope: '', session: '' })
  assert.deepEqual(await readValues(original), { tabScope: '原始标签', session: '原始标签' })
})

test('演示的生产构建只包含库的核心入口', async () => {
  const result = await build({ root, logLevel: 'silent', build: { write: false } })
  const outputs = [result].flat().flatMap(({ output }) => output)
  const moduleIds = outputs.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
  assert.ok(moduleIds.some((id) => id.endsWith('/tab-scope-storage/src/index.js')))
  assert.ok(moduleIds.every((id) => !/\/tab-scope-storage\/src\/(pinia|zustand)\.js$/.test(id)))
})
