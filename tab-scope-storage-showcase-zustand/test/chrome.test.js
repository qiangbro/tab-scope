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

/** 读取页面表格中的 12 项存储值，并在有存储报错时让测试失败。 */
const readValues = async (page) => {
  // 在浏览器上下文中读取各输出元素的值和状态。
  // 提取单项存储的标识、状态和显示文本。
  const results = await page.$$eval('tbody output[data-storage]', (outputs) => outputs.map((output) => [
    output.dataset.storage,
    output.dataset.state,
    output.textContent,
  ]))
  // 找出报告错误的存储项。
  assert.deepEqual(results.filter(([, state]) => state === 'error'), [])
  // 把显示为空的行转换为 null，方便与期望值比较。
  return Object.fromEntries(results.map(([storage, state, value]) => [storage, state === 'empty' ? null : value]))
}

/** 生成一组同源共享存储和 Cookie 的期望值。 */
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

/** 打开实验页面，并等待各存储项初始化完成。 */
async function openExperiment(context, url) {
  const page = await context.newPage()
  await page.goto(url)
  await page.waitForSelector('main[data-ready]')
  return page
}

/** 将目标标签页切到前台，点击按钮并等待操作完成。 */
async function clickButton(page, id) {
  await page.bringToFront()
  await page.locator(`#${id}`).click()
  await page.waitForSelector(`#${id}:enabled`)
}

/** 填写样本，再点击按钮将样本写入各项存储。 */
async function writeSample(page, value) {
  await page.locator('#sample').fill(value)
  await clickButton(page, 'save')
}

/** 启动临时 HTTP 服务，提供本次测试使用的页面和脚本。 */
async function serveFiles(t, files) {
  // 按请求路径返回对应的测试资源。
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
  // 在测试结束时等待临时 HTTP 服务关闭。
  // 在服务器关闭完成后通知测试框架。
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

/** 安装用于控制 Chrome 标签页的测试扩展，并打开扩展页面。 */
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

/** 用 Chrome 的复制标签页功能创建副本，并等待副本初始化。 */
async function duplicateTab(browser, driver, original) {
  const url = original.url()
  // 在浏览器中定位刚复制的实验标签页。
  const target = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  // 在扩展页面按 URL 查找原标签页并执行复制。
  await driver.evaluate(async (sourceUrl) => {
    // 从标签页列表找出用于复制的原页。
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === sourceUrl)
    await chrome.tabs.duplicate(tab.id)
  }, url)
  const copy = await (await target).page()
  await copy.waitForSelector('main[data-ready]')
  return copy
}

// 验证 React 草稿绑定和 Zustand 适配器的持久化、复制与清空。
test('Chrome Zustand 演示：适配器持久化、刷新、复制与清空', { timeout: 45000 }, async (t) => {
  const result = await build({
    root,
    logLevel: 'silent',
    base: './',
    build: { write: false },
  })
  // 汇总所有构建产物。
  const outputs = [result].flat().flatMap(({ output }) => output)
  // 从构建块中收集实际包含的模块路径。
  const moduleIds = outputs.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
  // 确认构建产物包含 React DOM 客户端。
  assert.ok(moduleIds.some((id) => id.endsWith('/react-dom/client.js')))
  // 确认构建产物包含 Zustand 的 React 绑定。
  assert.ok(moduleIds.some((id) => id.endsWith('/zustand/esm/react.mjs')))
  // 确认构建产物包含 Zustand 存储适配器。
  assert.ok(moduleIds.some((id) => id.endsWith('/tab-scope-storage/src/zustand.js')))
  // 找出误被打包的其他 Showcase 或 Pinia 适配器。
  assert.deepEqual(moduleIds.filter((id) =>
    id.includes('/tab-scope-storage-showcase/') ||
    id.includes('/tab-scope-storage-showcase-pinia/') ||
    id.endsWith('/tab-scope-storage/src/pinia.js')), [])

  // 建立用于 HTTP 测试服务的文件路径和内容映射。
  const files = new Map(outputs.map((file) => [`/${file.fileName}`, file.code ?? file.source]))
  const origin = await serveFiles(t, files)
  const fixture = await mkdtemp(join(tmpdir(), 'tab-scope-adapter-'))
  let browser
  // 清理测试浏览器和临时扩展目录。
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
  // 读取输入框当前内容，以检查重新读取操作是否保留草稿。
  assert.equal(await original.$eval('#sample', (input) => input.value), first)
  assert.deepEqual(await readValues(original), empty)
  await original.focus('#sample')
  await original.keyboard.press('Enter')
  await original.waitForSelector('#save:enabled')
  // 为所有存储项生成写入样本后的期望值。
  assert.deepEqual(await readValues(original), Object.fromEntries(Object.keys(empty).map((key) => [key, first])))
  // 从底层作用域记录中取出 Zustand 适配器的原始数据。
  const stored = await original.evaluate((key) => {
    const record = JSON.parse(sessionStorage.getItem('tab-scope-storage:partition:v1:""'))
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
  // 读取输入框当前内容，以检查清空操作是否重置草稿。
  assert.equal(await original.$eval('#sample', (input) => input.value), '')
  assert.deepEqual(await readValues(original), empty)
  await original.reload()
  await original.waitForSelector('main[data-ready]')
  assert.deepEqual(await readValues(original), empty)
  await clickButton(copy, 'read')
  assert.deepEqual(await readValues(copy), {
    ...empty, memory: second, history: second, url: second, window: second, tabScope: second, session: second,
  })

  const tabScopeOutput = 'output[data-storage="tabScope"]'
  const emptyText = await original.$eval(tabScopeOutput, (output) => output.textContent)
  await original.bringToFront()
  await original.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.src = location.pathname
    document.body.append(frame)
  })
  const frame = await (await original.waitForSelector('iframe')).contentFrame()
  await frame.waitForSelector('main[data-ready]')
  await frame.locator('#sample').fill('空')
  await frame.locator('#save').click()
  await frame.waitForSelector('#save:enabled')

  await t.test('区分样本文字「空」与未写入', async () => {
    assert.notEqual(emptyText, '空')
    assert.equal((await readValues(frame)).tabScope, '空')
  })
  await t.test('重新读取能看到同源 iframe 写入的样本', async () => {
    await clickButton(original, 'read')
    assert.equal((await readValues(original)).tabScope, '空')
  })

  await t.test('重新读取不会显示配额超限导致保存失败的草稿', async () => {
    // 用独立测试键填满当前标签页的会话存储，触发真实的配额错误。
    await original.evaluate(() => {
      let accepted = 0
      let rejected = 8 * 1024 * 1024
      while (rejected - accepted > 1) {
        const size = Math.floor((accepted + rejected) / 2)
        try {
          sessionStorage.setItem('quota-test', 'x'.repeat(size))
          accepted = size
        } catch (error) {
          if (error.name !== 'QuotaExceededError') throw error
          rejected = size
        }
      }
    })

    try {
      await writeSample(original, '未保存的新样本')
      assert.equal(await original.$eval(tabScopeOutput, (output) => output.dataset.state), 'error')
      await clickButton(original, 'read')
      assert.equal((await readValues(original)).tabScope, '空')
    } finally {
      await original.evaluate(() => sessionStorage.removeItem('quota-test'))
    }
  })

  await t.test('浏览器清除 IndexedDB 后无需刷新即可继续读写', async () => {
    await writeSample(original, '清除前')
    assert.equal((await readValues(original)).indexedDB, '清除前')
    const session = await original.createCDPSession()
    try {
      await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb' })
    } finally {
      await session.detach()
    }

    await clickButton(original, 'read')
    assert.equal((await readValues(original)).indexedDB, null)
    await writeSample(original, '清除后')
    assert.equal((await readValues(original)).indexedDB, '清除后')
  })

  await t.test('IndexedDB 打开超时后仍可操作，且不会补写超时样本', async () => {
    const blocked = await original.evaluateHandle(async (name) => {
      const connection = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const deletion = indexedDB.deleteDatabase(name)
      const deleted = new Promise((resolve) => { deletion.onsuccess = () => resolve() })
      await new Promise((resolve) => { deletion.onblocked = () => resolve() })
      return { connection, deleted }
    }, 'tab-scope-storage-showcase-zustand')

    try {
      await original.locator('#sample').fill('超时样本')
      await original.locator('#save').click()
      await original.waitForSelector('#save:enabled', { timeout: 3000 })
      assert.equal(await original.$eval('output[data-storage="indexedDB"]', (row) => row.dataset.state), 'error')
      assert.equal(await original.$eval('output[data-storage="local"]', (row) => row.textContent), '超时样本')
    } finally {
      await blocked.evaluate(({ connection, deleted }) => {
        connection.close()
        return deleted
      })
      await blocked.dispose()
    }

    await clickButton(original, 'read')
    assert.equal((await readValues(original)).indexedDB, null)
    await writeSample(original, '重试成功')
    assert.equal((await readValues(original)).indexedDB, '重试成功')
  })
})
