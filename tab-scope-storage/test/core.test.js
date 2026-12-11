import assert from 'node:assert/strict'
import { test } from 'node:test'

const recordKey = 'tab-scope-storage:partition:v1:""'
const gameRecordKey = 'tab-scope-storage:partition:v1:"game"'
const leftRecordKey = 'tab-scope-storage:partition:v1:"left"'
const scopeIdKey = 'tab-scope-storage:scope-id:v1'
let moduleVersion = 0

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
    /** 清除所有原生存储记录。 */
    clear: () => values.clear(),
  }
}

/** 模拟 Web Locks：held 中的锁名视为已被其他文档占用。 */
function createLocks() {
  const held = new Set()
  return {
    /** 尝试取独占锁，被占用时返回 null。 */
    request(name, options, callback) {
      assert.equal(options.ifAvailable, true)
      if (held.has(name)) return Promise.resolve(callback(null))
      held.add(name)
      return Promise.resolve().then(() => callback({ name })).finally(() => held.delete(name))
    },
  }
}

/** 安装伪造的浏览器环境，返回其中的会话存储后端。 */
function install(storage = createStorage(), locks = createLocks()) {
  globalThis.window = { document: {}, sessionStorage: storage, navigator: { locks }, crypto: globalThis.crypto, Function, Promise }
  return storage
}

/** 读取指定记录键的解析结果。 */
function readRecord(storage, key) {
  return JSON.parse(storage.getItem(key))
}

test('默认分区与作用域 ID 分别使用 v1 存储键', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()

  const tabScopeStorage = await openTabScopeStorage()
  tabScopeStorage.setItem('name', '新玩家')

  const record = readRecord(storage, recordKey)
  assert.ok(record)
  assert.equal(storage.getItem(scopeIdKey), record.id)
  assert.deepEqual(record.entries, [['name', '新玩家']])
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
  assert.deepEqual(readRecord(storage, gameRecordKey).entries, [['shared', '游戏']])
  assert.equal(game.getItem('shared'), '游戏')
  assert.equal(plain.getItem('shared'), '默认')
  // 各分区共享同一个作用域 ID。
  assert.equal(readRecord(storage, gameRecordKey).id, readRecord(storage, recordKey).id)

  const encoded = await openTabScopeStorage({ namespace: '对局 1' })
  encoded.setItem('round', '3')
  assert.deepEqual(readRecord(storage, 'tab-scope-storage:partition:v1:"对局 1"').entries, [['round', '3']])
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

  const defaultOpening = openTabScopeStorage()
  assert.equal(openTabScopeStorage({}), defaultOpening)
  assert.equal(openTabScopeStorage({ namespace: '' }), defaultOpening)
  assert.notEqual(await defaultOpening, first)
})

test('清空原生存储后，已有分区同步恢复写入', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const first = await openTabScopeStorage()
  const game = await openTabScopeStorage({ namespace: 'game' })
  first.setItem('draft', '旧草稿')
  game.setItem('seat', '1')
  const id = storage.getItem(scopeIdKey)

  storage.clear()
  assert.equal(first.getItem('draft'), null)
  assert.equal(first.key(0), null)
  assert.equal(first.length, 0)
  first.removeItem('missing')
  assert.equal((await openTabScopeStorage({ namespace: 'new' })).length, 0)
  assert.equal(storage.length, 0)

  first.setItem('draft', '新草稿')
  assert.equal(game.getItem('seat'), null)
  game.setItem('seat', '2')
  assert.equal(await openTabScopeStorage(), first)
  assert.equal(await openTabScopeStorage({ namespace: 'game' }), game)
  assert.equal(storage.getItem(scopeIdKey), id)
  assert.deepEqual(readRecord(storage, recordKey), { id, entries: [['draft', '新草稿']] })
  assert.deepEqual(readRecord(storage, gameRecordKey), { id, entries: [['seat', '2']] })

  first.setItem('written-after-clear', {
    toString() {
      storage.clear()
      return '再次保存'
    },
  })
  assert.equal(first.getItem('draft'), null)
  assert.equal(game.getItem('seat'), null)
  assert.deepEqual(readRecord(storage, recordKey), { id, entries: [['written-after-clear', '再次保存']] })
})

test('清空原生存储后显式调用 clear 只补回原作用域 ID', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const first = await openTabScopeStorage()
  const game = await openTabScopeStorage({ namespace: 'game' })
  first.setItem('draft', '旧草稿')
  game.setItem('seat', '1')
  const id = storage.getItem(scopeIdKey)

  storage.clear()
  first.clear()

  assert.deepEqual([...storage.values], [[scopeIdKey, id]])
  assert.equal(first.getItem('draft'), null)
  assert.equal(game.getItem('seat'), null)
})

test('作用域 ID 缺失或被更换后，只使用当前持锁的分区记录', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const first = await openTabScopeStorage()
  const game = await openTabScopeStorage({ namespace: 'game' })
  first.setItem('draft', '已有草稿')
  game.setItem('seat', '1')
  const id = storage.getItem(scopeIdKey)

  storage.removeItem(scopeIdKey)
  assert.equal(first.getItem('draft'), '已有草稿')
  assert.equal(storage.getItem(scopeIdKey), null)

  const otherId = crypto.randomUUID()
  storage.setItem(scopeIdKey, otherId)
  storage.setItem(gameRecordKey, JSON.stringify({ id: otherId, entries: [['seat', '3']] }))
  assert.equal(game.getItem('seat'), null)
  game.setItem('seat', '2')
  assert.equal(storage.getItem(scopeIdKey), id)
  assert.equal(first.getItem('draft'), '已有草稿')
  assert.deepEqual(readRecord(storage, gameRecordKey), { id, entries: [['seat', '2']] })
})

test('补回作用域 ID 后写入失败仍会抛错，并可继续使用原实例重试', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()
  const scope = await openTabScopeStorage()
  scope.setItem('draft', '旧草稿')
  storage.clear()

  const setItem = storage.setItem
  storage.setItem = (key, value) => {
    if (key === recordKey) throw new DOMException('配额已满', 'QuotaExceededError')
    setItem(key, value)
  }
  assert.throws(() => scope.setItem('draft', '保存失败'), { name: 'QuotaExceededError' })
  assert.equal(scope.getItem('draft'), null)

  storage.setItem = setItem
  scope.setItem('draft', '重试成功')
  assert.deepEqual(readRecord(storage, recordKey).entries, [['draft', '重试成功']])
})

test('取锁期间作用域 ID 被替换时使用最新的分区', async (t) => {
  t.after(() => { delete globalThis.window })
  const oldId = crypto.randomUUID()
  const newId = crypto.randomUUID()
  const storage = createStorage([[scopeIdKey, oldId]])
  const locks = createLocks()
  const request = locks.request.bind(locks)
  locks.request = (name, options, callback) => {
    if (name.endsWith(oldId)) {
      storage.setItem(scopeIdKey, newId)
      storage.setItem(gameRecordKey, JSON.stringify({ id: newId, entries: [['seat', '2']] }))
    }
    return request(name, options, callback)
  }
  install(storage, locks)

  const { openTabScopeStorage } = await load()
  const game = await openTabScopeStorage({ namespace: 'game' })
  assert.equal(game.getItem('seat'), '2')
  assert.equal(storage.getItem(scopeIdKey), newId)
})

test('作用域初始化写入失败后释放暂取的锁', async (t) => {
  t.after(() => { delete globalThis.window })
  const locks = createLocks()
  const storage = install(createStorage(), locks)
  const id = crypto.randomUUID()
  window.crypto = { randomUUID: () => id }
  storage.setItem = () => { throw new DOMException('配额已满', 'QuotaExceededError') }

  const { openTabScopeStorage } = await load()
  await assert.rejects(openTabScopeStorage(), { name: 'QuotaExceededError' })
  const acquired = await locks.request(`tab-scope-storage:scope:v1:${id}`, { ifAvailable: true }, Boolean)
  assert.equal(acquired, true)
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
  const { id } = readRecord(storage, gameRecordKey)

  // 旧文档随卸载释放锁。
  install(storage)
  const secondModule = await load()
  const second = await secondModule.openTabScopeStorage({ namespace: 'game' })
  const secondLeft = await secondModule.openTabScopeStorage({ namespace: 'left' })

  assert.equal(second.getItem('level'), '3')
  // 同一作用域的其他分区不会被启动清理误删。
  assert.equal(secondLeft.getItem('note'), '保留')
  assert.equal(readRecord(storage, gameRecordKey).id, id)
})

// 默认分区的内容损坏时，其他有效分区仍保留。
test('默认分区损坏后仍可恢复其他命名空间', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const source = await load()
  const game = await source.openTabScopeStorage({ namespace: 'game' })
  game.setItem('round', '3')
  const { id } = readRecord(storage, gameRecordKey)
  storage.setItem(recordKey, '{损坏')

  install(storage)
  const restored = await load()
  assert.equal((await restored.openTabScopeStorage({ namespace: 'game' })).getItem('round'), '3')
  assert.equal((await restored.openTabScopeStorage()).length, 0)
  assert.equal(readRecord(storage, recordKey).id, id)
})

// 配额用尽后，已保存的数据仍可读回。
test('配额已满时仍可重新打开已保存的数据', async (t) => {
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
  install(storage)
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

  install(storage)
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
  const storage = install()
  const id = crypto.randomUUID()
  storage.setItem(scopeIdKey, id)
  storage.setItem(recordKey, JSON.stringify({ id, entries: [['name', 123], [77, 'value']] }))
  const { openTabScopeStorage } = await load()
  const scope = await openTabScopeStorage()
  assert.equal(scope.getItem('name'), null)
  assert.equal(scope.key(0), null)
  assert.deepEqual(readRecord(storage, recordKey).entries, [])
})

test('仅有旧版默认分区时从空状态开始', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  storage.setItem('tab-scope-storage:v1', JSON.stringify({ id: 'legacy', entries: [['name', '旧数据']] }))
  const { openTabScopeStorage } = await load()
  assert.equal((await openTabScopeStorage()).getItem('name'), null)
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
  const locks = createLocks()
  const storage = install(createStorage(), locks)
  const { openTabScopeStorage } = await load()
  const original = await openTabScopeStorage({ namespace: 'game' })
  original.setItem('seat', '1')
  const { id } = readRecord(storage, gameRecordKey)

  // 副本复制了同一份 sessionStorage，但原页仍持有作用域锁。
  const duplicate = install(createStorage(storage.values), locks)
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  const record = readRecord(duplicate, gameRecordKey)
  assert.notEqual(record.id, id)
  assert.deepEqual(record.entries, [])
  // 原页内存中的数据不受副本覆盖记录的影响。
  assert.equal(original.getItem('seat'), '1')
})

test('多个恢复页持有同一份快照时，只有拿到旧锁的页面保留数据', async (t) => {
  t.after(() => { delete globalThis.window })
  const original = install()
  const source = await (await load()).openTabScopeStorage({ namespace: 'game' })
  source.setItem('note', '原页数据')
  const { id } = readRecord(original, gameRecordKey)
  const locks = createLocks()
  const { openTabScopeStorage } = await load()

  const snapshots = [createStorage(original.values), createStorage(original.values)]
  const openings = snapshots.map((snapshot) => {
    install(snapshot, locks)
    return openTabScopeStorage({ namespace: 'game' })
  })
  const scopes = await Promise.all(openings)

  assert.deepEqual(scopes.map((scope) => scope.getItem('note')), ['原页数据', null])
  assert.equal(readRecord(snapshots[0], gameRecordKey).id, id)
  assert.notEqual(readRecord(snapshots[1], gameRecordKey).id, id)
})

test('旧版交接标记和对应分区从空状态开始', async (t) => {
  t.after(() => { delete globalThis.window })
  const { openTabScopeStorage } = await load()
  for (const marker of ['legacy', 'legacy:0', 'legacy:1', JSON.stringify({ id: 'legacy', navigated: false })]) {
    install(createStorage([
      ['tab-scope-storage:handoff:v1', marker],
      ['tab-scope-storage:v1:game', JSON.stringify({ id: 'legacy', entries: [['note', '旧数据']] })],
    ]))
    const scope = await openTabScopeStorage({ namespace: 'game' })
    assert.equal(scope.getItem('note'), null, marker)
  }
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
  assert.deepEqual(readRecord(storage, gameRecordKey).entries, [])
})

// 验证启动时清理其他作用域遗留的分区和损坏记录。
test('启动时清理其他作用域遗留的分区', async (t) => {
  t.after(() => { delete globalThis.window })
  const locks = createLocks()
  const storage = install(createStorage(), locks)
  const { openTabScopeStorage } = await load()
  const original = await openTabScopeStorage({ namespace: 'game' })
  original.setItem('seat', '1')
  const stale = await openTabScopeStorage({ namespace: 'left' })
  stale.setItem('note', '旧数据')
  const { id } = readRecord(storage, gameRecordKey)
  const brokenRecordKey = 'tab-scope-storage:partition:v1:"broken"'
  storage.values.set(brokenRecordKey, '{损坏')
  storage.values.set('native-test', '保留')

  // 副本复制了同一份 sessionStorage，但原页仍持有作用域锁。
  const duplicate = install(createStorage(storage.values), locks)
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  // 其他作用域的遗留分区和损坏记录会被删掉，应用自己的键保留。
  assert.equal(duplicate.getItem(leftRecordKey), null)
  assert.equal(duplicate.getItem(brokenRecordKey), null)
  assert.equal(duplicate.getItem('native-test'), '保留')
  assert.equal(readRecord(storage, leftRecordKey).id, id)
})

test('转换写入参数时发生的写入会保留', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const scope = await (await load()).openTabScopeStorage()

  scope.setItem('outer', {
    toString() {
      scope.setItem('inner', '保留')
      return '外层'
    },
  })

  assert.equal(scope.getItem('outer'), '外层')
  assert.equal(scope.getItem('inner'), '保留')
})

test('转换删除参数时发生的写入会保留', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const scope = await (await load()).openTabScopeStorage()
  scope.setItem('old', '删除')

  scope.removeItem({
    toString() {
      scope.setItem('new', '保留')
      return 'old'
    },
  })

  assert.equal(scope.getItem('old'), null)
  assert.equal(scope.getItem('new'), '保留')
})
