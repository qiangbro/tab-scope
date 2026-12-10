import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const showcasePath = '/tab-scope-storage-showcase/'
const libraryPath = '/tab-scope-storage/src/index.js'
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
  await page.waitForSelector('body[data-ready]')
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
  await page.bringToFront()
  await page.locator('#sample').fill(value)
  await clickButton(page, 'save')
}

/** 启动临时 HTTP 服务，提供本次测试使用的页面和脚本。 */
async function serveFiles(t, files, onRequest) {
  // 按请求路径返回对应的测试资源。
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
  // 在测试结束时等待临时 HTTP 服务关闭。
  // 在服务器关闭完成后通知测试框架。
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

/** 读取原生演示 HTML 和核心模块，作为静态文件启动测试。 */
async function startServer(t) {
  const [html, library] = await Promise.all([
    readFile(join(root, 'index.html'), 'utf8'),
    readFile(join(root, '..', libraryPath)),
  ])
  assert.doesNotMatch(html, /<script[^>]+\bsrc=|<link[^>]+\brel="stylesheet"/i)
  const origin = await serveFiles(t, new Map([
    [showcasePath, html],
    [`${showcasePath}index.html`, html],
    ['/frame-test.html', '<title>Tab Scope iframe 测试</title>'],
    ['/history-test.html', '<title>Tab Scope 历史记录测试</title>'],
    [libraryPath, library],
  ]))
  return origin + showcasePath
}

/** 安装用于控制 Chrome 标签页的测试扩展，并打开扩展页面。 */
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

/** 用 Chrome 的复制标签页功能创建副本。 */
async function duplicateTab(browser, driver, original, closeSource = false) {
  const url = original.url()
  // 在浏览器中定位刚复制的实验标签页。
  const target = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === url && target !== original.target())
  // 在扩展页面按 URL 查找原标签页并执行复制。
  await driver.evaluate(async (sourceUrl, closeSource) => {
    // 从标签页列表找出用于复制的原页。
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === sourceUrl)
    await chrome.tabs.duplicate(tab.id)
    if (closeSource) await chrome.tabs.remove(tab.id)
  }, url, closeSource)
  return (await target).page()
}

// 验证 Chrome 不同导航和浏览器上下文下的存储作用域。
test('Chrome 存储作用域对比：复制、刷新、恢复、新开、换源、隔离上下文和浏览器重启', { timeout: 60000 }, async (t) => {
  const url = await startServer(t)
  const fixture = await mkdtemp(join(tmpdir(), 'tab-scope-chrome-'))
  const profile = join(fixture, 'profile')
  let browser
  // 关闭测试浏览器并删除扩展与专用用户资料。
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
  // 在原页验证核心 API，同时检查原生 sessionStorage 中的其他键。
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

  // 在主页面写入一个命名空间，再由同源 iframe 打开另一个命名空间。
  await original.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const game = await openTabScopeStorage({ namespace: 'game' })
    game.setItem('note', '主页面的数据')
    const frame = document.createElement('iframe')
    document.body.append(frame)
  }, libraryPath)
  const frame = original.frames().find((frame) => frame.parentFrame() === original.mainFrame())
  await frame.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const other = await openTabScopeStorage({ namespace: 'iframe' })
    other.setItem('note', 'iframe 的数据')
  }, libraryPath)
  // 验证 iframe 初始化后，主页面数据仍可在刷新时读回。
  await original.evaluate(() => document.querySelector('iframe').remove())
  await original.reload()
  await original.waitForSelector('body[data-ready]')
  assert.equal(await original.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'game' })
    return scope.getItem('note')
  }, libraryPath), '主页面的数据')

  // iframe 先初始化并被移除后，顶层文档仍持有作用域。
  const frameFirst = await browser.newPage()
  await frameFirst.goto(new URL('/frame-test.html', url).href)
  await frameFirst.evaluate(() => document.body.append(document.createElement('iframe')))
  const firstFrame = frameFirst.frames().find((frame) => frame.parentFrame() === frameFirst.mainFrame())
  await firstFrame.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'game' })
    scope.setItem('note', 'iframe 先写入')
  }, libraryPath)
  await frameFirst.evaluate(() => document.querySelector('iframe').remove())
  // 以顶层文档身份读取同一分区，然后刷新再读取。
  const readFrameNote = (page) => page.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'game' })
    return scope.getItem('note')
  }, libraryPath)
  assert.equal(await readFrameNote(frameFirst), 'iframe 先写入')
  const frameCopy = await duplicateTab(browser, driver, frameFirst)
  assert.equal(await readFrameNote(frameCopy), null)
  await frameCopy.close()
  await frameFirst.reload()
  assert.equal(await readFrameNote(frameFirst), 'iframe 先写入')
  await frameFirst.close()

  await t.test('首先发起初始化的 iframe 被移除后，顶层页面仍能打开存储', async () => {
    const page = await browser.newPage()
    try {
      await page.goto(new URL('/frame-test.html', url).href)
      await page.evaluate(async (source) => {
        const host = await import(source)
        const frame = document.createElement('iframe')
        document.body.append(frame)
        const child = await frame.contentWindow.eval(`import(${JSON.stringify(source)})`)
        const first = child.openTabScopeStorage({ namespace: 'frame' })
        const second = host.openTabScopeStorage({ namespace: 'host' })
        frame.remove()
        await Promise.race([
          Promise.all([first, second]).then(([frameStorage, hostStorage]) => {
            frameStorage.setItem('note', 'iframe 的数据')
            hostStorage.setItem('note', '顶层页面的数据')
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('存储初始化超时')), 2000)),
        ])
      }, libraryPath)
      await page.reload()
      const values = await page.evaluate(async (source) => {
        const { openTabScopeStorage } = await import(source)
        const frames = await openTabScopeStorage({ namespace: 'frame' })
        const host = await openTabScopeStorage({ namespace: 'host' })
        return [frames.getItem('note'), host.getItem('note')]
      }, libraryPath)
      assert.deepEqual(values, ['iframe 的数据', '顶层页面的数据'])
    } finally {
      await page.close()
    }
  })

  await t.test('激活预渲染页面时保留原页随后写入的草稿', async (subtest) => {
    const library = await readFile(join(root, '..', libraryPath))
    const { promise: openedInPrerender, resolve } = Promise.withResolvers()
    const origin = await serveFiles(subtest, new Map([
      ['/source', '<a href="/destination">打开下一页</a><script type="speculationrules">{"prerender":[{"source":"list","urls":["/destination"],"eagerness":"immediate"}]}</script>'],
      ['/destination', `<script type="module">
        import { openTabScopeStorage } from '${libraryPath}'
        const opening = openTabScopeStorage()
        if (document.prerendering) void fetch('/prerender-opened')
        const scope = await opening
        document.body.dataset.draft = scope.getItem('draft') ?? ''
      </script>`],
      ['/prerender-opened', ''],
      [libraryPath, library],
    ]), (path) => {
      if (path === '/prerender-opened') resolve(true)
    })

    const page = await browser.newPage()
    try {
      await page.goto(`${origin}/source`)
      assert.equal(await Promise.race([openedInPrerender, delay(5000, false, { ref: false })]), true)
      await page.evaluate(async (source) => {
        const { openTabScopeStorage } = await import(source)
        const scope = await openTabScopeStorage()
        scope.setItem('draft', '预渲染期间保存的草稿')
      }, libraryPath)
      await Promise.all([page.waitForNavigation(), page.locator('a').click()])
      await page.waitForSelector('body[data-draft]', { timeout: 5000 })
      const result = await page.evaluate(() => ({
        draft: document.body.dataset.draft,
        activationStart: performance.getEntriesByType('navigation')[0].activationStart,
      }))
      assert.ok(result.activationStart > 0)
      assert.equal(result.draft, '预渲染期间保存的草稿')
    } finally {
      await page.close()
    }
  })

  const writeFrameNote = (page, note) => page.evaluate(async (source, note) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'game' })
    scope.setItem('note', note)
  }, libraryPath, note)

  const first = '原始标签 🍪 &=%'
  const second = '独立数据'
  await writeSample(original, first)
  // 为所有存储项生成写入样本后的期望值。
  assert.deepEqual(await readValues(original), Object.fromEntries(Object.keys(empty).map((key) => [key, first])))
  const firstUrl = original.url()
  assert.equal(new URL(firstUrl).search, '')
  assert.ok(new URL(firstUrl).hash)

  // 等待原页通过 opener 打开的同地址页面。
  const childTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === firstUrl && target !== original.target())
  // 通过原页打开保留 opener 的新标签页。
  await original.evaluate(() => { window.open(location.href) })
  const child = await (await childTarget).page()
  await child.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(child), { ...empty, ...shared(first), url: first, session: first })
  // 模拟缺少 Navigation API 的浏览器：仍能在带 opener 的原标签页里继续导航。
  await child.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'opener' })
    scope.setItem('note', '在同一标签页里')
  }, libraryPath)
  await child.evaluateOnNewDocument(() => Object.defineProperty(window, 'navigation', { value: undefined }))
  await child.goto(new URL('/frame-test.html', url).href)
  assert.equal(await child.evaluate(async (source) => {
    const { openTabScopeStorage } = await import(source)
    const scope = await openTabScopeStorage({ namespace: 'opener' })
    return scope.getItem('note')
  }, libraryPath), '在同一标签页里')
  await child.close()

  const copy = await duplicateTab(browser, driver, original)
  await copy.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(copy), { ...empty, ...shared(first), history: first, url: first, session: first })

  await writeSample(copy, second)
  await clickButton(original, 'read')
  assert.deepEqual(await readValues(original), {
    ...shared(second), memory: first, history: first, url: first, window: first, tabScope: first, session: first,
  })
  await Promise.all([original.reload(), copy.reload()])
  // 等待原页和复制页都完成刷新后的初始化。
  await Promise.all([original, copy].map((page) => page.waitForSelector('body[data-ready]')))
  assert.deepEqual(await readValues(original), {
    ...empty, ...shared(second), history: first, url: first, window: first, tabScope: first, session: first,
  })
  assert.deepEqual(await readValues(copy), {
    ...empty, ...shared(second), history: second, url: second, window: second, tabScope: second, session: second,
  })

  const copyUrl = copy.url()
  await copy.close()
  // 定位 Chrome 恢复后的实验标签页。
  const restoredTarget = browser.waitForTarget((target) =>
    target.type() === 'page' && target.url() === copyUrl)
  // 恢复最近一次关闭的标签页。
  await driver.evaluate(() => chrome.sessions.restore())
  const restored = await (await restoredTarget).page()
  await restored.waitForSelector('body[data-ready]')
  assert.deepEqual(await readValues(restored), {
    ...empty, ...shared(second), history: second, url: second, tabScope: second, session: second,
  })
  await restored.close()

  await t.test('恢复页与初始化前的副本竞争同一份快照', async () => {
    const lazyUrl = new URL('/frame-test.html', url).href
    const lazy = await browser.newPage()
    await lazy.goto(lazyUrl)
    // 此页只在测试显式调用时打开存储，便于复制尚未初始化的恢复页。
    await lazy.evaluate(async (source) => {
      const { openTabScopeStorage } = await import(source)
      const scope = await openTabScopeStorage({ namespace: 'game' })
      scope.setItem('note', '恢复前的草稿')
      sessionStorage.setItem('native-restore-check', '浏览器保留的样本')
    }, libraryPath)
    await lazy.close()
    const lazyTarget = browser.waitForTarget((target) => target.type() === 'page' && target.url() === lazyUrl)
    await driver.evaluate(() => chrome.sessions.restore())
    const lazyRestored = await (await lazyTarget).page()
    await lazyRestored.waitForSelector('title')
    const lazyCopy = await duplicateTab(browser, driver, lazyRestored)
    await lazyCopy.waitForSelector('title')
    assert.equal(await lazyCopy.evaluate(() => sessionStorage.getItem('native-restore-check')), '浏览器保留的样本')
    const notes = await Promise.all([readFrameNote(lazyCopy), readFrameNote(lazyRestored)])
    assert.equal(notes.filter((note) => note === '恢复前的草稿').length, 1)
    assert.equal(notes.filter((note) => note === null).length, 1)
    await Promise.all([lazyCopy.close(), lazyRestored.close()])
  })

  await t.test('关闭原页后首次取锁的副本保留数据', async () => {
    const source = await browser.newPage()
    await source.goto(new URL('/frame-test.html#duplicate', url).href)
    await writeFrameNote(source, '复制前的草稿')
    const copy = await duplicateTab(browser, driver, source, true)
    try {
      assert.equal(await readFrameNote(copy), '复制前的草稿')
    } finally {
      await copy.close()
    }
  })

  await t.test('同时恢复不同作用域的标签页时各自保留数据', async () => {
    const tabs = ['第一份草稿', '第二份草稿'].map((note, index) => ({
      note,
      url: new URL(`/frame-test.html#restore-${index}`, url).href,
    }))
    for (const { url: tabUrl, note } of tabs) {
      const page = await browser.newPage()
      await page.goto(tabUrl)
      await writeFrameNote(page, note)
      await page.close()
    }
    const targets = tabs.map(({ url: tabUrl }) => browser.waitForTarget((target) =>
      target.type() === 'page' && target.url() === tabUrl))
    await driver.evaluate(async (urls) => {
      const sessions = await chrome.sessions.getRecentlyClosed()
      await Promise.all(urls.map((url) => {
        const closed = sessions.find((session) => session.tab?.url === url)
        return chrome.sessions.restore(closed.tab.sessionId)
      }))
    }, tabs.map((tab) => tab.url))
    const pages = await Promise.all((await Promise.all(targets)).map((target) => target.page()))
    try {
      assert.deepEqual(await Promise.all(pages.map(readFrameNote)), tabs.map((tab) => tab.note))
    } finally {
      await Promise.all(pages.map((page) => page.close()))
    }
  })

  await t.test('写满 sessionStorage 后刷新仍保留已保存的数据', async () => {
    const filled = await browser.newPage()
    await filled.goto(new URL('/frame-test.html', url).href)
    try {
      // 只通过公开 API 写入，找到当前标签页能保存的最大样本。
      const savedLength = await filled.evaluate(async (source) => {
        const { openTabScopeStorage } = await import(source)
        const scope = await openTabScopeStorage({ namespace: 'quota' })
        scope.setItem('note', '先写入的数据')
        let low = 0
        let high = 8 * 1024 * 1024
        while (high - low > 1) {
          const next = Math.floor((low + high) / 2)
          try {
            scope.setItem('payload', 'x'.repeat(next))
            low = next
          } catch (error) {
            if (error.name !== 'QuotaExceededError') throw error
            high = next
          }
        }
        return scope.getItem('payload').length
      }, libraryPath)
      await filled.reload()
      assert.deepEqual(await filled.evaluate(async (source) => {
        const { openTabScopeStorage } = await import(source)
        const scope = await openTabScopeStorage({ namespace: 'quota' })
        return [scope.getItem('note'), scope.getItem('payload')?.length]
      }, libraryPath), ['先写入的数据', savedLength])
    } finally {
      await filled.close()
    }
  })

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
  // 读取原生 sessionStorage 中用于验证的独立键。
  assert.equal(await original.evaluate(() => sessionStorage.getItem('native-test')), '保留')

  await writeSample(original, second)

  // 从未持锁的中间页回到历史页时，先取得旧锁的副本保留数据。
  await original.goto(new URL('/frame-test.html', url).href)
  const intermediateCopy = await duplicateTab(browser, driver, original)
  await intermediateCopy.waitForSelector('title')
  await intermediateCopy.goBack()
  await intermediateCopy.waitForSelector('body[data-ready]')
  assert.equal((await readValues(intermediateCopy)).tabScope, second)
  await original.goBack()
  await original.waitForSelector('body[data-ready]')
  assert.equal((await readValues(original)).tabScope, null)
  await intermediateCopy.close()

  await t.test('副本先后退再前进时首次取锁仍可沿用旧数据', async () => {
    const source = await browser.newPage()
    await source.goto(new URL('/frame-test.html', url).href)
    await writeFrameNote(source, '原标签页草稿')
    await source.goto(new URL('/history-test.html', url).href)
    const copy = await duplicateTab(browser, driver, source)
    await copy.waitForSelector('title')
    await copy.goBack()
    await copy.goForward()
    assert.equal(await readFrameNote(copy), '原标签页草稿')
    await source.goBack()
    assert.equal(await readFrameNote(source), null)
    await Promise.all([source.close(), copy.close()])
  })

  // 从跨源中间页返回时，同样由旧锁是否可用决定。
  await writeSample(original, second)
  await original.goto(new URL('/frame-test.html', otherUrl).href)
  const crossOriginCopy = await duplicateTab(browser, driver, original)
  await crossOriginCopy.waitForSelector('title')
  await crossOriginCopy.goBack()
  await crossOriginCopy.waitForSelector('body[data-ready]')
  assert.equal((await readValues(crossOriginCopy)).tabScope, second)
  await original.goBack()
  await original.waitForSelector('body[data-ready]')
  assert.equal((await readValues(original)).tabScope, null)
  await crossOriginCopy.close()

  await t.test('清除站点数据后可以重新读写 IndexedDB', async () => {
    const session = await original.createCDPSession()
    try {
      await session.send('Storage.clearDataForOrigin', { origin: new URL(url).origin, storageTypes: 'indexeddb' })
    } finally {
      await session.detach()
    }
    await clickButton(original, 'read')
    assert.equal((await readValues(original)).indexedDB, null)
    await writeSample(original, second)
    assert.equal((await readValues(original)).indexedDB, second)
  })

  await t.test('IndexedDB 打开超时后仍可操作，且不会补写超时样本', async () => {
    // 保留一个数据库连接，让删除请求停在 blocked 状态。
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
    }, 'tab-scope-storage-showcase')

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
    await writeSample(original, second)
    assert.equal((await readValues(original)).indexedDB, second)
  })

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

test('演示的生产构建可从子路径加载核心入口', async () => {
  const result = await build({ root, logLevel: 'silent', build: { write: false } })
  // 汇总所有构建产物。
  const outputs = [result].flat().flatMap(({ output }) => output)
  const html = outputs.find((file) => file.fileName === 'index.html')
  const entry = outputs.find((file) => file.type === 'chunk' && file.isEntry)
  assert.ok(html)
  assert.ok(entry)
  const script = /<script\b[^>]*\bsrc="([^"]+)"/.exec(html.source)?.[1]
  assert.ok(script)
  const page = new URL('https://example.test/showcase/')
  assert.equal(new URL(script, page).href, new URL(entry.fileName, page).href)

  // 从构建块中收集实际包含的模块路径。
  const moduleIds = outputs.flatMap((chunk) => Object.keys(chunk.modules ?? {}))
  // 确认构建产物包含核心入口。
  assert.ok(moduleIds.some((id) => id.endsWith('/tab-scope-storage/src/index.js')))
  // 确认构建产物不包含 Pinia 或 Zustand 适配器。
  assert.ok(moduleIds.every((id) => !/\/tab-scope-storage\/src\/(pinia|zustand)\.js$/.test(id)))
  // 找出误被打包的其他 Showcase 模块。
  assert.deepEqual(moduleIds.filter((id) => /\/tab-scope-storage-showcase-(pinia|zustand)\//.test(id)), [])
})
