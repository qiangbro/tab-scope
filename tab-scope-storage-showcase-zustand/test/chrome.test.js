import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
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
  await page.waitForSelector('main[data-ready]')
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

async function openDriver(browser, extension) {
  await mkdir(extension)
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Tab Scope 测试',
    version: '1.0.0',
    permissions: ['tabs'],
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
  await copy.waitForSelector('main[data-ready]')
  return copy
}

test('Chrome Zustand 演示：适配器持久化、刷新、复制与清空', { timeout: 45000 }, async (t) => {
  const result = await build({
    root,
    logLevel: 'silent',
    base: './',
    build: { write: false },
  })
  const outputs = [result].flat().flatMap(({ output }) => output)
  const moduleIds = outputs.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
  assert.ok(moduleIds.some((id) => id.endsWith('/react-dom/client.js')))
  assert.ok(moduleIds.some((id) => id.endsWith('/zustand/esm/react.mjs')))
  assert.ok(moduleIds.some((id) => id.endsWith('/tab-scope-storage/src/zustand.js')))
  assert.deepEqual(moduleIds.filter((id) =>
    id.includes('/tab-scope-storage-showcase/') ||
    id.includes('/tab-scope-storage-showcase-pinia/') ||
    id.endsWith('/tab-scope-storage/src/pinia.js')), [])

  const files = new Map(outputs.map((file) => [`/${file.fileName}`, file.code ?? file.source]))
  const origin = await serveFiles(t, files)
  const fixture = await mkdtemp(join(tmpdir(), 'tab-scope-adapter-'))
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
  })
  const driver = await openDriver(browser, join(fixture, 'extension'))
  const original = await openExperiment(browser, `${origin}/index.html`)
  assert.match(await original.title(), /Zustand/)
  assert.deepEqual(await readValues(original), empty)

  const first = 'Zustand 原页'
  const second = 'Zustand 复制页'
  await original.locator('#sample').fill(first)
  await clickButton(original, 'read')
  assert.equal(await original.$eval('#sample', (input) => input.value), first)
  assert.deepEqual(await readValues(original), empty)
  await original.focus('#sample')
  await original.keyboard.press('Enter')
  await original.waitForSelector('#save:enabled')
  assert.deepEqual(await readValues(original), Object.fromEntries(Object.keys(empty).map((key) => [key, first])))
  const stored = await original.evaluate((key) => {
    const record = JSON.parse(sessionStorage.getItem('tab-scope-storage:v1'))
    return new Map(record.entries).get(key)
  }, 'zustand:showcase-sample')
  assert.ok(stored, '样本由对应的 Tab Scope 适配器写入')
  assert.deepEqual(JSON.parse(stored), { state: { sample: first }, version: 0 })

  const copy = await duplicateTab(browser, driver, original)
  assert.deepEqual(await readValues(copy), { ...empty, ...shared(first), history: first, url: first, session: first })
  await writeSample(copy, second)
  await original.reload()
  await original.waitForSelector('main[data-ready]')
  assert.deepEqual(await readValues(original), {
    ...empty, ...shared(second), history: first, url: first, window: first, tabScope: first, session: first,
  })
  await original.bringToFront()
  await original.locator('#sample').fill('未提交的草稿')
  await clickButton(original, 'clear')
  assert.equal(await original.$eval('#sample', (input) => input.value), '')
  assert.deepEqual(await readValues(original), empty)
  await original.reload()
  await original.waitForSelector('main[data-ready]')
  assert.deepEqual(await readValues(original), empty)
  await clickButton(copy, 'read')
  assert.deepEqual(await readValues(copy), {
    ...empty, memory: second, history: second, url: second, window: second, tabScope: second, session: second,
  })
})
