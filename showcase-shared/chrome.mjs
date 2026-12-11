import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'

const chromePath = process.env.CHROME_PATH
  ?? (process.platform === 'linux' ? '/usr/bin/google-chrome' : undefined)

export function launchChrome(options) {
  return puppeteer.launch({
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    ...options,
  })
}

/** 读取对比表。任何存储项报错都会让测试失败。 */
export async function readValues(page) {
  const results = await page.$$eval('tbody output[data-storage]', (outputs) => outputs.map((output) => [
    output.dataset.storage,
    output.dataset.state,
    output.textContent,
  ]))
  assert.deepEqual(results.filter(([, state]) => state === 'error'), [])
  return Object.fromEntries(results.map(([storage, state, value]) => [storage, state === 'empty' ? null : value]))
}

export const shared = (value = null) => ({
  local: value,
  indexedDB: value,
  cache: value,
  opfs: value,
  sessionCookie: value,
  persistentCookie: value,
})

export const empty = {
  memory: null,
  history: null,
  url: null,
  window: null,
  tabScope: null,
  session: null,
  ...shared(),
}

export function waitForReady(page) {
  return page.waitForSelector('body[data-ready], main[data-ready]')
}

export async function openExperiment(context, url) {
  const page = await context.newPage()
  await page.goto(url)
  await waitForReady(page)
  return page
}

export async function clickButton(page, id) {
  await page.bringToFront()
  await page.locator(`#${id}`).click()
  await page.waitForSelector(`#${id}:enabled`)
}

export async function writeSample(page, value) {
  await page.bringToFront()
  await page.locator('#sample').fill(value)
  await clickButton(page, 'save')
}

/** 在临时 HTTP 服务中提供静态页面和构建产物。 */
export async function serveFiles(t, files, onRequest) {
  const server = createServer((request, response) => {
    onRequest?.(request.url)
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

/** 安装控制 Chrome 标签页的测试扩展。 */
export async function openDriver(browser, extension, permissions = ['tabs']) {
  await mkdir(extension)
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Tab Scope 测试',
    version: '1.0.0',
    permissions,
  }))
  await writeFile(join(extension, 'driver.html'), '<title>Tab Scope 测试</title>')

  const { id: extensionId } = await browser.installExtension(extension)
  const driver = await browser.newPage()
  await driver.goto(`chrome-extension://${extensionId}/driver.html`)
  return driver
}

export async function duplicateTab(browser, driver, original, closeSource = false) {
  const url = original.url()
  const target = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  await driver.evaluate(async (sourceUrl, closeSource) => {
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === sourceUrl)
    await chrome.tabs.duplicate(tab.id)
    if (closeSource) await chrome.tabs.remove(tab.id)
  }, url, closeSource)
  return (await target).page()
}
