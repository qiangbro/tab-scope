import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'vite'
import {
  clickButton, duplicateTab, empty, launchChrome, openDriver, openExperiment,
  readValues, serveFiles, shared, waitForReady, writeSample,
} from './chrome.mjs'

/** 对两个框架演示执行同一组行为测试，并检查各自的持久化格式。 */
export function testAdapterShowcase({
  root, name, snapshot, extraModules = [], submit = (page) => clickButton(page, 'save'),
}) {
  const adapter = name.toLowerCase()
  const namespace = `tab-scope-storage-showcase-${adapter}`

  test(`Chrome ${name} 演示：适配器持久化、刷新、复制与清空`, { timeout: 45000 }, async (t) => {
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
    const adapterModule = `/tab-scope-storage/src/${adapter}.js`
    for (const suffix of [adapterModule, ...extraModules]) {
      assert.ok(moduleIds.some((id) => id.endsWith(suffix)), `构建应该包含 ${suffix}`)
    }
    assert.deepEqual(moduleIds.filter((id) =>
      /\/tab-scope-storage\/src\/(pinia|zustand)\.js$/.test(id) && !id.endsWith(adapterModule)), [])
    assert.deepEqual(moduleIds.filter((id) =>
      /\/tab-scope-storage-showcase(?:-(?:pinia|zustand))?\//.test(id) && !id.includes(`/${namespace}/`)), [])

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
    browser = await launchChrome({
      pipe: true,
      enableExtensions: true,
    })
    const driver = await openDriver(browser, join(fixture, 'extension'))
    const original = await openExperiment(browser, `${origin}/index.html`)
    assert.match(await original.title(), new RegExp(name))
    assert.deepEqual(await readValues(original), empty)

    const first = `${name} 原页`
    const second = `${name} 复制页`
    await original.locator('#sample').fill(first)
    await clickButton(original, 'read')
    // 读取输入框当前内容，以检查重新读取操作是否保留草稿。
    assert.equal(await original.$eval('#sample', (input) => input.value), first)
    assert.deepEqual(await readValues(original), empty)
    await submit(original)
    // 为所有存储项生成写入样本后的期望值。
    assert.deepEqual(await readValues(original), Object.fromEntries(Object.keys(empty).map((key) => [key, first])))
    // 检查适配器写入的原始记录及其结构。
    const stored = await original.evaluate((key) => {
      const record = JSON.parse(sessionStorage.getItem('tab-scope-storage:partition:v1:""'))
      return new Map(record.entries).get(key)
    }, `${adapter}:showcase-sample`)
    assert.ok(stored, '样本由对应的 Tab Scope 适配器写入')
    assert.deepEqual(JSON.parse(stored), snapshot(first))

    const copy = await duplicateTab(browser, driver, original)
    await waitForReady(copy)
    assert.deepEqual(await readValues(copy), { ...empty, ...shared(first), history: first, url: first, session: first })
    await writeSample(copy, second)
    await original.reload()
    await waitForReady(original)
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
    await waitForReady(original)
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
    await waitForReady(frame)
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
      }, namespace)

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
}
