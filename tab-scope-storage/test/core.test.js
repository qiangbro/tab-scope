import assert from 'node:assert/strict'
import { test } from 'node:test'

const recordKey = 'tab-scope-storage:v1'
let moduleVersion = 0

/** 用独立的查询串加载库模块，让每个用例拥有全新的初始化缓存。 */
function load() {
  return import(`../src/index.js?case=${moduleVersion++}`)
}

/** 创建内存 sessionStorage，并记录写入过的记录键。 */
function createStorage() {
  const values = new Map()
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
  globalThis.window = {
    sessionStorage: storage,
    navigator: { locks },
    crypto: globalThis.crypto,
    performance: { getEntriesByType: () => [{ type }] },
  }
  return storage
}

/** 读取指定记录键的解析结果。 */
function readRecord(storage, key) {
  return JSON.parse(storage.getItem(key))
}

// 验证默认命名空间仍使用唯一的 v1 记录键。
test('默认命名空间沿用 tab-scope-storage:v1 记录', async (t) => {
  t.after(() => { delete globalThis.window })
  const storage = install()
  const { openTabScopeStorage } = await load()

  const tabScopeStorage = await openTabScopeStorage()
  tabScopeStorage.setItem('name', '新玩家')

  assert.deepEqual([...storage.values.keys()], [recordKey])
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
  install(storage, createLocks(), 'reload')
  const secondModule = await load()
  const second = await secondModule.openTabScopeStorage({ namespace: 'game' })
  const secondLeft = await secondModule.openTabScopeStorage({ namespace: 'left' })

  assert.equal(second.getItem('level'), '3')
  // 同一作用域的其他分区不会被启动清理误删。
  assert.equal(secondLeft.getItem('note'), '保留')
  assert.equal(readRecord(storage, `${recordKey}:game`).id, id)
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
  install(storage, createLocks(new Set([`${recordKey}:${id}`])))
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  const record = readRecord(storage, `${recordKey}:game`)
  assert.notEqual(record.id, id)
  assert.deepEqual(record.entries, [])
  // 原页内存中的数据不受副本覆盖记录的影响。
  assert.equal(original.getItem('seat'), '1')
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
  install(storage, createLocks(new Set([`${recordKey}:${id}`])))
  const copyModule = await load()
  const copy = await copyModule.openTabScopeStorage({ namespace: 'game' })

  assert.equal(copy.length, 0)
  // 其他作用域的遗留分区和损坏记录会被删掉，应用自己的键保留。
  assert.equal(storage.getItem(`${recordKey}:left`), null)
  assert.equal(storage.getItem(`${recordKey}:broken`), null)
  assert.equal(storage.getItem('native-test'), '保留')
})

// 验证参数必须是对象，namespace 必须是字符串。
test('非法参数同步抛出 TypeError', async (t) => {
  t.after(() => { delete globalThis.window })
  install()
  const { openTabScopeStorage } = await load()

  assert.throws(() => openTabScopeStorage('legacy'), TypeError)
  assert.throws(() => openTabScopeStorage({ namespace: 1 }), TypeError)
})
