import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const showcasePath = '/tab-scope-storage-showcase/'
const libraryPath = '/tab-scope-storage/src/index.js'
const chromePath = process.env.CHROME_PATH
  ?? (process.platform === 'linux' ? '/usr/bin/google-chrome' : undefined)

const readValues = async (page) => {
  const results = await page.$$eval('tbody output[data-storage]', (outputs) => outputs.map((output) => [
    output.dataset.storage,
    output.dataset.state,
    output.textContent,
  ]))
  assert.deepEqual(results.filter(([, state]) => state === 'error'), [])
  return Object.fromEntries(results.map(([storage, state, value]) => [storage, state === 'empty' ? null : value]))
}

const shared = (value = null) => ({
  local: value,
  indexedDB: value,
  cache: value,
  opfs: value,
  sessionCookie: value,
  persistentCookie: value,
})

const empty = {
  memory: null,
  history: null,
  url: null,
  window: null,
  tabScope: null,
  session: null,
  ...shared(),
}

async function openExperiment(context, url) {
  const page = await context.newPage()
  await page.goto(url)
  await page.waitForSelector('body[data-ready]')
  return page
}

async function clickButton(page, id) {
  await page.bringToFront()
  await page.locator(`#${id}`).click()
  await page.waitForSelector(`#${id}:enabled`)
}

async function writeSample(page, value) {
  await page.locator('#sample').fill(value)
  await clickButton(page, 'save')
}

async function serveFiles(t, files) {
  const server = createServer((request, response) => {
    const file = files.get(request.url)
    if (file === undefined) {
      response.writeHead(404).end()
      return
    }
    const mime = request.url.endsWith('.js') ? 'text/javascript' : 'text/html'
    response.setHeader('Content-Type', `${mime}; charset=utf-8`)
    response.end(file)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function startServer(t) {
  const [html, library] = await Promise.all([
    readFile(join(root, 'index.html'), 'utf8'),
    readFile(join(root, '..', libraryPath)),
  ])
  assert.doesNotMatch(html, /<script[^>]+\bsrc=|<link[^>]+\brel="stylesheet"/i)
  const origin = await serveFiles(t, new Map([
    [showcasePath, html],
    [`${showcasePath}index.html`, html],
    [libraryPath, library],
  ]))
  return origin + showcasePath
}

async function openDriver(browser, extension) {
  await mkdir(extension)
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Tab Scope 测试',
    version: '1.0.0',
    permissions: ['tabs', 'sessions'],
  }))
  await writeFile(join(extension, 'driver.html'), '<title>Tab Scope 测试</title>')

  const { id: extensionId } = await browser.installExtension(extension)
  const driver = await browser.newPage()
  await driver.goto(`chrome-extension://${extensionId}/driver.html`)
  return driver
}

async function duplicateTab(browser, driver, original) {
  const url = original.url()
  const target = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  await driver.evaluate(async (sourceUrl) => {
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === sourceUrl)
    await chrome.tabs.duplicate(tab.id)
  }, url)
  const copy = await (await target).page()
  await copy.waitForSelector('body[data-ready]')
  return copy
}

test('Chrome 存储作用域对比：复制、刷新、恢复、新开、换源、隔离上下文和浏览器重启', { timeout: 60000 }, async (t) => {
  const url = await startServer(t)
  const fixture = await mkdtemp(join(tmpdir(), 'tab-scope-chrome-'))
  const profile = join(fixture, 'profile')
  let browser
  t.after(async () => {
    try {
      if (browser?.connected) await browser.close()
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  })
  browser = await puppeteer.launch({
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    pipe: true,
    enableExtensions: true,
    userDataDir: profile,
  })
  const driver = await openDriver(browser, join(fixture, 'extension'))

  const original = await openExperiment(browser, url)
  assert.deepEqual(await readValues(original), empty)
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
  }, libraryPath)
  assert.deepEqual(operations, [[2, '__proto__', '普通键'], [1, null], 0, null, '保留'])

  const first = '原始标签 🍪 &=%'
  const second = '独立数据'
  await writeSample(original, first)
  assert.deepEqual(await readValues(original), Object.fromEntries(Object.keys(empty).map((key) => [key, first])))
  const firstUrl = original.url()
  assert.equal(new URL(firstUrl).search, '')
  assert.ok(new URL(firstUrl).hash)

  const childTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === firstUrl && target !== original.target())
  await original.evaluate(() => { window.open(location.href) })
  const child = await (await childTarget).page()
  await child.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(child), { ...empty, ...shared(first), url: first, session: first })
  await child.close()

  const copy = await duplicateTab(browser, driver, original)
  assert.deepEqual(await readValues(copy), { ...empty, ...shared(first), history: first, url: first, session: first })

  await writeSample(copy, second)
  await clickButton(original, 'read')
  assert.deepEqual(await readValues(original), {
    ...shared(second), memory: first, history: first, url: first, window: first, tabScope: first, session: first,
  })
  await Promise.all([original.reload(), copy.reload()])
  await Promise.all([original, copy].map((page) => page.waitForSelector('body[data-ready]')))
  assert.deepEqual(await readValues(original), {
    ...empty, ...shared(second), history: first, url: first, window: first, tabScope: first, session: first,
  })
  assert.deepEqual(await readValues(copy), {
    ...empty, ...shared(second), history: second, url: second, window: second, tabScope: second, session: second,
  })

  const copyUrl = copy.url()
  await copy.close()
  const restoredTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === copyUrl)
  await driver.evaluate(() => chrome.sessions.restore())
  const restored = await (await restoredTarget).page()
  await restored.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(restored), {
    ...empty, ...shared(second), history: second, url: second, session: second,
  })
  await restored.close()

  const reopened = await openExperiment(browser, url)
  assert.deepEqual(await readValues(reopened), { ...empty, ...shared(second) })

  const otherUrl = await startServer(t)
  const otherOrigin = await openExperiment(browser, otherUrl)
  assert.deepEqual(await readValues(otherOrigin), { ...empty, sessionCookie: second, persistentCookie: second })

  const isolated = await browser.createBrowserContext()
  const isolatedPage = await openExperiment(isolated, url)
  assert.deepEqual(await readValues(isolatedPage), empty)
  const linkedPage = await openExperiment(isolated, firstUrl)
  assert.deepEqual(await readValues(linkedPage), { ...empty, url: first })
  await isolated.close()

  await clickButton(reopened, 'clear')
  assert.deepEqual(await readValues(reopened), empty)
  await clickButton(original, 'read')
  assert.deepEqual(await readValues(original), {
    ...empty, history: first, url: first, window: first, tabScope: first, session: first,
  })
  await clickButton(original, 'clear')
  assert.deepEqual(await readValues(original), empty)
  assert.equal(original.url(), url)
  assert.equal(await original.evaluate(() => sessionStorage.getItem('native-test')), '保留')

  await writeSample(original, second)
  await browser.close()
  const restarted = await puppeteer.launch({
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    userDataDir: profile,
  })
  try {
    const freshPage = await openExperiment(restarted, url)
    assert.deepEqual(await readValues(freshPage), { ...empty, ...shared(second), sessionCookie: null })
  } finally {
    await restarted.close()
  }
})

test('演示的生产构建只包含库的核心入口', async () => {
  const result = await build({ root, logLevel: 'silent', build: { write: false } })
  const outputs = [result].flat().flatMap(({ output }) => output)
  const moduleIds = outputs.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
  assert.ok(moduleIds.some((id) => id.endsWith('/tab-scope-storage/src/index.js')))
  assert.ok(moduleIds.every((id) => !/\/tab-scope-storage\/src\/(pinia|zustand)\.js$/.test(id)))
  assert.deepEqual(moduleIds.filter((id) => /\/tab-scope-storage-showcase-(pinia|zustand)\//.test(id)), [])
})
