import assert from 'node:assert/strict'
import { test } from 'node:test'

const recordKey = 'tab-scope-storage:v1'
const handoffKey = 'tab-scope-storage:handoff:v1'
let moduleVersion = 0
let documentTime = 1000

/** 用独立的查询串加载库模块，让每个用例拥有全新的初始化缓存。 */
function load() {
  return import(`../src/index.js?case=${moduleVersion++}`)
}

/** 创建内存 sessionStorage，并记录写入过的记录键。 */
function createStorage(records = []) {
  const values = new Map(records)
  return {
    values,
    /** 当前存储的记录数量。 */
    get length() { return values.size },
    /** 按索引读取记录键名，超出范围时返回 null。 */
    key: (index) => [...values.keys()][index] ?? null,
    /** 读取记录文本，键不存在时返回 null。 */
    getItem: (key) => values.get(key) ?? null,
    /** 写入记录文本。 */
    setItem: (key, value) => values.set(key, String(value)),
    /** 删除指定记录。 */
    removeItem: (key) => values.delete(key),
  }
}

/** 模拟 Web Locks：held 中的锁名视为已被其他文档占用。 */
function createLocks(held = new Set()) {
  return {
    /** 申请独占锁；被占用时按选项返回 null 或视为等待超时。 */
    request(name, options, callback) {
      if (held.has(name)) {
        return options?.ifAvailable
          ? Promise.resolve(callback(null))
          : Promise.reject(options?.signal?.reason ?? new Error('锁已被占用'))
      }
      held.add(name)
      return Promise.resolve(callback({ name }))
    },
  }
}

/** 安装伪造的浏览器环境，返回其中的会话存储后端。 */
function install(storage = createStorage(), locks = createLocks(), type = 'navigate') {
  const events = new EventTarget()
  const timeOrigin = documentTime++
  globalThis.window = {
    document: {},
    location: new URL('https://example.test/'),
    sessionStorage: storage,
    navigator: { locks },
    crypto: globalThis.crypto,
    performance: { timeOrigin, now: () => 10, getEntriesByType: () => [{ type, redirectCount: 0 }] },
    addEventListener: events.addEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  }
  return storage
}

/** 读取指定记录键的解析结果。 */
function readRecord(storage, key) {
  return JSON.parse(storage.getItem(key))
}

// 验证默认命名空间仍使用 v1 数据键，交接状态单独保存。
test('默认命名空间沿用 tab-scope-storage:v1 记录', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()

  const tabScopeStorage = await openTabScopeStorage()
  tabScopeStorage.setItem('name', '新玩家')

  assert.deepEqual([...storage.values.keys()], [recordKey, handoffKey])
  assert.deepEqual(readRecord(storage, recordKey).entries, [['name', '新玩家']])
})

// 验证不同命名空间写入各自的记录，互不影响。
test('命名空间写入独立记录并隔离数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()

  const plain = await openTabScopeStorage()
  plain.setItem('shared', '默认')
  const defaultRaw = storage.getItem(recordKey)

  const game = await openTabScopeStorage({ namespace: 'game' })
  game.setItem('shared', '游戏')

  // 写入命名空间不会重写默认分区的记录。
  assert.equal(storage.getItem(recordKey), defaultRaw)
  assert.deepEqual(readRecord(storage, `${recordKey}:game`).entries, [['shared', '游戏']])
  assert.equal(game.getItem('shared'), '游戏')
  assert.equal(plain.getItem('shared'), '默认')
  // 各分区共享同一个作用域 ID。
  assert.equal(readRecord(storage, `${recordKey}:game`).id, readRecord(storage, recordKey).id)

  const encoded = await openTabScopeStorage({ namespace: '对局 1' })
  encoded.setItem('round', '3')
  assert.ok(storage.values.has(`${recordKey}:${encodeURIComponent('对局 1')}`))
})

// 验证同一命名空间重复调用返回同一个存储对象。
test('同一命名空间重复调用共享初始化结果', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const { openTabScopeStorage } = await load()

  const [first, second] = await Promise.all([
    openTabScopeStorage({ namespace: 'game' }),
    openTabScopeStorage({ namespace: 'game' }),
  ])
  assert.equal(first, second)
})

// 验证刷新后命名空间沿用原作用域 ID 和数据。
test('刷新后命名空间恢复原有数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const firstModule = await load()
  const first = await firstModule.openTabScopeStorage({ namespace: 'game' })
  first.setItem('level', '3')
  const left = await firstModule.openTabScopeStorage({ namespace: 'left' })
  left.setItem('note', '保留')
  const { id } = readRecord(storage, `${recordKey}:game`)

  // 刷新：旧文档随卸载释放锁，新文档看到 reload 导航类型。
  window.dispatchEvent(new Event('pagehide'))
  install(storage, createLocks(), 'reload')
  const secondModule = await load()
  const second = await secondModule.openTabScopeStorage({ namespace: 'game' })
  const secondLeft = await secondModule.openTabScopeStorage({ namespace: 'left' })

  assert.equal(second.getItem('level'), '3')
  // 同一作用域的其他分区不会被启动清理误删。
  assert.equal(secondLeft.getItem('note'), '保留')
  assert.equal(readRecord(storage, `${recordKey}:game`).id, id)
})

// 接收页正在排队取锁时刷新，下一份文档仍应接到原作用域。
test('等候旧锁的页面再次刷新仍可恢复原数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const sourceEntry = { id: '来源' }
  const receiverEntry = { id: '接收方' }
  window.navigation = { currentEntry: sourceEntry }
  const first = await load()
  const saved = await first.openTabScopeStorage()
  saved.setItem('draft', '保留')
  window.dispatchEvent(new Event('pagehide'))

  install(storage, { request: () => new Promise(() => {}) })
  window.navigation = { currentEntry: receiverEntry, activation: { entry: receiverEntry, from: sourceEntry } }
  const waiting = await load()
  waiting.openTabScopeStorage()
  window.dispatchEvent(new Event('pagehide'))

  install(storage, createLocks(), 'reload')
  window.navigation = { currentEntry: receiverEntry, activation: { entry: receiverEntry, from: receiverEntry } }
  const reloaded = await load()
  assert.equal((await reloaded.openTabScopeStorage()).getItem('draft'), '保留')
})

// 默认分区的内容损坏时，其他有效分区仍保留。
test('默认分区损坏后仍可恢复其他命名空间', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const source = await load()
  const game = await source.openTabScopeStorage({ namespace: 'game' })
  game.setItem('round', '3')
  const { id } = readRecord(storage, `${recordKey}:game`)
  storage.setItem(recordKey, '{损坏')
  window.dispatchEvent(new Event('pagehide'))

  install(storage, createLocks(), 'reload')
  const restored = await load()
  assert.equal((await restored.openTabScopeStorage({ namespace: 'game' })).getItem('round'), '3')
  assert.equal((await restored.openTabScopeStorage()).length, 0)
  assert.equal(readRecord(storage, recordKey).id, id)
})

// 没有 Navigation API 时，带有 opener 的旧标签页也能完成同源交接。
test('缺少 Navigation API 时允许带 opener 的同源后续导航', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  window.location = new URL('https://example.test/edit')
  window.history = { length: 1 }
  const source = await load()
  const scope = await source.openTabScopeStorage()
  scope.setItem('note', '保留')
  window.dispatchEvent(new Event('pagehide'))

  install(storage)
  window.opener = {}
  window.history = { length: 2 }
  window.location = new URL('https://example.test/view')
  const next = await load()
  assert.equal((await next.openTabScopeStorage()).getItem('note'), '保留')
})

// 旧版浏览器可用增加的历史项识别只发送来源域名的同源链接。
test('缺少 Navigation API 时允许仅发送源的同源链接跳转', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  window.location = new URL('https://example.test/edit')
  window.history = { length: 2 }
  const source = await load()
  const scope = await source.openTabScopeStorage()
  scope.setItem('draft', '同源草稿')
  window.dispatchEvent(new Event('pagehide'))

  install(storage)
  window.location = new URL('https://example.test/view')
  window.document.referrer = 'https://example.test/'
  window.history = { length: 3 }
  const next = await load()
  assert.equal((await next.openTabScopeStorage()).getItem('draft'), '同源草稿')
})

// 浏览器报告同一次刷新经过同源重定向时，URL 变化不应清空草稿。
test('缺少 Navigation API 时刷新经同源重定向仍恢复数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  window.location = new URL('https://example.test/edit')
  window.history = { length: 2 }
  const source = await load()
  const scope = await source.openTabScopeStorage()
  scope.setItem('draft', '保留')
  window.dispatchEvent(new Event('pagehide'))

  install(storage, createLocks(), 'reload')
  window.location = new URL('https://example.test/edit-v2')
  window.history = { length: 2 }
  window.performance.getEntriesByType = () => [{ type: 'reload', redirectCount: 1 }]
  const next = await load()
  assert.equal((await next.openTabScopeStorage()).getItem('draft'), '保留')
})

// 过长的 URL 仍需要验证来源，既能直接导航，也不能让副本凭空匹配。
test('缺少 Navigation API 时长地址仍能确认直接导航的来源', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const longUrl = new URL('https://example.test/search?q=' + 'x'.repeat(800))
  window.location = longUrl
  window.history = { length: 1 }
  const source = await load()
  const scope = await source.openTabScopeStorage()
  scope.setItem('draft', '保留')
  window.dispatchEvent(new Event('pagehide'))

  const copy = createStorage(storage.values)
  install(storage)
  window.location = new URL('https://example.test/view')
  window.document.referrer = longUrl.href
  window.history = { length: 2 }
  const next = await load()
  assert.equal((await next.openTabScopeStorage()).getItem('draft'), '保留')

  install(copy, createLocks(), 'reload')
  window.location = new URL('https://example.test/view')
  window.history = { length: 2 }
  const clone = await load()
  assert.equal((await clone.openTabScopeStorage()).getItem('draft'), null)
})

// 所有剩余配额被应用占用时，交接仍应保存，不应在刷新时清理已提交记录。
test('配额已满且地址很长时仍可交接并刷新读回数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const source = await load()
  const scope = await source.openTabScopeStorage({ namespace: 'draft' })
  scope.setItem('text', '保存成功')

  const setItem = storage.setItem
  const quota = [...storage.values.values()].reduce((size, value) => size + value.length, 0)
  storage.setItem = (key, value) => {
    const used = [...storage.values.values()].reduce((size, value) => size + value.length, 0)
    const previousLength = storage.getItem(key)?.length ?? 0
    if (used - previousLength + String(value).length > quota) throw new DOMException('配额已满', 'QuotaExceededError')
    setItem(key, value)
  }
  const entry = { id: '来源历史 ID' }
  const location = new URL('https://example.test/' + '长'.repeat(1024))
  window.location = location
  window.navigation = { currentEntry: entry }
  window.dispatchEvent(new Event('pagehide'))

  install(storage, createLocks(), 'reload')
  window.location = location
  window.navigation = { currentEntry: entry, activation: { navigationType: 'reload', entry, from: entry } }
  const next = await load()
  assert.equal((await next.openTabScopeStorage({ namespace: 'draft' })).getItem('text'), '保存成功')
})

// 截断的 Unicode 字符串也可用作独立命名空间。
test('含单独代理项的命名空间可独立写入和恢复', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const source = await load()
  const namespace = '😀'.slice(0, 1)
  const isolated = await source.openTabScopeStorage({ namespace })
  isolated.setItem('note', '保留')
  const replacement = await source.openTabScopeStorage({ namespace: '\ufffd' })
  replacement.setItem('note', '独立值')
  window.dispatchEvent(new Event('pagehide'))

  install(storage, createLocks(), 'reload')
  const restored = await load()
  assert.equal((await restored.openTabScopeStorage({ namespace })).getItem('note'), '保留')
  assert.equal((await restored.openTabScopeStorage({ namespace: '\ufffd' })).getItem('note'), '独立值')
})

// 验证独立模块实例能共享当前文档的认领结果和命名空间。
test('同一文档加载两份模块仍共享存储', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const firstModule = await load()
  const first = await firstModule.openTabScopeStorage({ namespace: 'game' })
  first.setItem('note', '保留')
  const secondModule = await load()
  const second = await secondModule.openTabScopeStorage({ namespace: 'game' })
  assert.equal(second.getItem('note'), '保留')
  assert.equal(first, second)
})

// 验证形状合法但键值类型错误的记录也会被丢弃。
test('底层记录的键和值必须都是字符串', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install(createStorage(), createLocks(), 'reload')
  storage.setItem(recordKey, JSON.stringify({ id: 'legacy', entries: [['name', 123], [77, 'value']] }))
  const { openTabScopeStorage } = await load()
  const scope = await openTabScopeStorage()
  assert.equal(scope.getItem('name'), null)
  assert.equal(scope.key(0), null)
  assert.deepEqual(readRecord(storage, recordKey).entries, [])
})

// 验证原有记录没有交接标记时仍可在普通刷新时迁移。
test('刷新时兼容没有交接标记的旧版记录', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install(createStorage(), createLocks(), 'reload')
  storage.setItem(recordKey, JSON.stringify({ id: 'legacy', entries: [['name', '保留']] }))
  const { openTabScopeStorage } = await load()
  assert.equal((await openTabScopeStorage()).getItem('name'), '保留')
  assert.equal(storage.getItem(handoffKey).trimEnd(), 'legacy:0')
})

// 验证跨源嵌入页在接触存储前被拒绝。
test('与顶层窗口不同源时拒绝初始化', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  window.origin = 'https://iframe.example.test'
  window.top = {
    /** 模拟浏览器拒绝跨源访问顶层窗口的 origin。 */
    get origin() { throw new DOMException('Blocked', 'SecurityError') },
  }
  const { openTabScopeStorage } = await load()
  await assert.rejects(openTabScopeStorage(), /与顶层窗口同源/)
  window.top = { origin: 'https://parent.example.test' }
  await assert.rejects(openTabScopeStorage(), /与顶层窗口同源/)
  assert.equal(storage.length, 0)
})

// 验证复制标签页取不到旧锁时，命名空间从空作用域开始。
test('复制标签页的命名空间从空作用域开始', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const original = await openTabScopeStorage({ namespace: 'game' })
  original.setItem('seat', '1')
  const { id } = readRecord(storage, `${recordKey}:game`)

  // 副本复制了同一份 sessionStorage，但原页仍持有作用域锁。
  const duplicate = install(createStorage(storage.values), createLocks(new Set([`${recordKey}:${id}`])))
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  const record = readRecord(duplicate, `${recordKey}:game`)
  assert.notEqual(record.id, id)
  assert.deepEqual(record.entries, [])
  // 原页内存中的数据不受副本覆盖记录的影响。
  assert.equal(original.getItem('seat'), '1')
})

// 浏览器无法区分恢复页和副本时，两者各自打开空作用域。
test('直接恢复原页和恢复后再复制都不会取得旧作用域', async (t) => {
  t.after(() => { delete globalThis.window })
  const original = install()
  const entry = { id: '原页历史条目' }
  window.onpageswap = null
  window.navigation = { currentEntry: entry }
  const sourceModule = await load()
  const source = await sourceModule.openTabScopeStorage({ namespace: 'game' })
  source.setItem('note', '原页数据')
  window.dispatchEvent(new Event('pagehide'))
  const duplicate = createStorage(original.values)

  install(duplicate, createLocks(), 'back_forward')
  window.navigation = { currentEntry: entry, activation: { navigationType: 'traverse', entry, from: null } }
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })
  assert.equal(copy.getItem('note'), null)

  install(original, createLocks(), 'back_forward')
  window.navigation = { currentEntry: entry, activation: { navigationType: 'traverse', entry, from: null } }
  const restoredModule = await load()
  const restored = await restoredModule.openTabScopeStorage({ namespace: 'game' })
  assert.equal(restored.getItem('note'), null)
})

// 0.1.3 的旧交接记录已标明直接关闭，刷新刚恢复的副本也不应接手它。
test('恢复了旧版直接关闭快照后刷新仍从空作用域开始', async (t) => {
  t.after(() => { delete globalThis.window })
  const entry = { id: '原页历史条目' }
  const storage = install(createStorage(), createLocks(), 'reload')
  window.onpageswap = null
  window.navigation = { currentEntry: entry, activation: { navigationType: 'reload', entry, from: entry } }
  storage.setItem(handoffKey, JSON.stringify({ id: 'legacy', entryId: entry.id, url: 'https://example.test/', navigated: false, historyLength: 1 }))
  storage.setItem(recordKey, JSON.stringify({ id: 'legacy', entries: [['note', '原页数据']] }))
  const { openTabScopeStorage } = await load()
  assert.equal((await openTabScopeStorage()).getItem('note'), null)
})

// 旧版本在缺少 pageswap 时也用 false 标记普通刷新。
test('缺少 pageswap 的浏览器普通刷新可迁移旧版交接记录', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install(createStorage(), createLocks(), 'reload')
  const entry = { id: '刷新前后的历史条目' }
  const url = 'https://example.test/edit'
  window.location = new URL(url)
  window.navigation = { currentEntry: entry, activation: { navigationType: 'reload', entry, from: entry } }
  storage.setItem(handoffKey, JSON.stringify({ id: 'legacy', entryId: entry.id, url, navigated: false, historyLength: 1 }))
  storage.setItem(recordKey, JSON.stringify({ id: 'legacy', entries: [['note', '刷新前保存']] }))
  const { openTabScopeStorage } = await load()
  assert.equal((await openTabScopeStorage()).getItem('note'), '刷新前保存')
})

// 验证清空命名空间只影响当前分区。
test('clear 只清空当前命名空间', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()

  const plain = await openTabScopeStorage()
  plain.setItem('name', '默认')
  const game = await openTabScopeStorage({ namespace: 'game' })
  game.setItem('level', '3')
  game.clear()

  assert.equal(game.length, 0)
  assert.equal(plain.getItem('name'), '默认')
  assert.deepEqual(readRecord(storage, `${recordKey}:game`).entries, [])
})

// 验证启动时清理其他作用域遗留的分区和损坏记录。
test('启动时清理其他作用域遗留的分区', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const original = await openTabScopeStorage({ namespace: 'game' })
  original.setItem('seat', '1')
  const stale = await openTabScopeStorage({ namespace: 'left' })
  stale.setItem('note', '旧数据')
  const { id } = readRecord(storage, `${recordKey}:game`)
  storage.values.set(`${recordKey}:broken`, '{损坏')
  storage.values.set('native-test', '保留')

  // 副本复制了同一份 sessionStorage，但原页仍持有作用域锁。
  const duplicate = install(createStorage(storage.values), createLocks(new Set([`${recordKey}:${id}`])))
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  // 其他作用域的遗留分区和损坏记录会被删掉，应用自己的键保留。
  assert.equal(duplicate.getItem(`${recordKey}:left`), null)
  assert.equal(duplicate.getItem(`${recordKey}:broken`), null)
  assert.equal(duplicate.getItem('native-test'), '保留')
  assert.equal(readRecord(storage, `${recordKey}:left`).id, id)
})

// 验证参数必须是对象，namespace 必须是字符串。
test('非法参数同步抛出 TypeError', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const { openTabScopeStorage } = await load()

  assert.throws(() => openTabScopeStorage('legacy'), TypeError)
  assert.throws(() => openTabScopeStorage({ namespace: 1 }), TypeError)
  assert.throws(() => openTabScopeStorage({ namespace: null }), TypeError)
})
