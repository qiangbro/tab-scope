const formatVersion = 'v1'
const scopeIdKey = `tab-scope-storage:scope-id:${formatVersion}`
const partitionPrefix = `tab-scope-storage:partition:${formatVersion}:`
const contextKey = Symbol.for(`tab-scope-storage:context:${formatVersion}`)

/** @typedef {{ storage: Storage, id: string, partitions: Map<string, Map<string, string>> }} ClaimedScope */

/**
 * 获取指定命名空间的标签页存储，顶层文档和同源 iframe 共享初始化结果。
 * 每个命名空间保存在独立的 sessionStorage 记录里，写入只重写当前分区的记录。
 * @param {{ namespace?: string }} [options] 可选的对象选项。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 已认领的标签页存储。
 */
export function openTabScopeStorage(options) {
  const namespace = options?.namespace ?? ''
  let browser
  try {
    browser = getHostWindow()
  } catch (error) {
    return Promise.reject(error)
  }

  // 同源 iframe 和同页的多份模块共享锁和各分区的存储实例。
  const context = browser[contextKey] ??= {
    openings: new Map(),
    scopeOpening: claimScope(browser),
  }
  let opening = context.openings.get(namespace)
  if (!opening) {
    opening = context.scopeOpening.then(hostCallback(browser, (scope) => createStorage(scope, namespace)))
    context.openings.set(namespace, opening)
  }
  return opening
}

/** 取得可共享存储的顶层窗口。跨源嵌入页在操作存储前返回错误。 */
function getHostWindow() {
  const browser = globalThis.window
  if (!browser) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')
  const host = browser.top ?? browser
  try {
    // 使用文档继承的 origin，兼容同源 about:blank 和 srcdoc。
    if (host === browser || browser.origin === host.origin) return host
  } catch {
    // 浏览器可能直接拒绝读取跨源窗口的 origin。
  }
  throw new Error('Tab Scope 需要与顶层窗口同源。')
}

/** 让异步回调从顶层窗口的 JavaScript 环境调用，发起初始化的 iframe 移除后仍可执行。 */
function hostCallback(browser, callback) {
  return browser.Function.prototype.call.bind(callback, undefined)
}

/** 预渲染时等浏览器切换回标签页的实际存储。 */
function whenActive(browser) {
  const { document, Promise } = browser
  if (!document.prerendering) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const subscribe = document.addEventListener.bind(document, 'prerenderingchange', resolve, { once: true })
    Promise.resolve().then(subscribe).catch(reject)
  })
}

/**
 * 按保存的 ID 尝试取锁，锁仍被占用时以新 ID 开始。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @returns {Promise<ClaimedScope>} 当前文档认领到的作用域。
 */
function claimScope(browser) {
  return whenActive(browser).then(hostCallback(browser, () => {
    const locks = browser.navigator.locks
    if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

    return claimStoredScope(browser, locks, browser.sessionStorage)
  }))
}

/** 按当前作用域 ID 取锁，并在修改分区前确认 ID 没有变化。 */
function claimStoredScope(browser, locks, storage) {
  const savedId = storage.getItem(scopeIdKey)
  const { Promise } = browser

  function tryClaim(id) {
    return new Promise((resolve, reject) => {
      const onLock = hostCallback(browser, (lock) => {
        if (storage.getItem(scopeIdKey) !== savedId) return 'changed'
        if (!lock) return
        cleanRecords(storage, id)
        if (id !== savedId) storage.setItem(scopeIdKey, id)
        resolve({ storage, id, partitions: new Map() })
        return new Promise(() => {}) // 持锁直到浏览器卸载文档。
      })
      // 锁请求结束后，浏览器已经释放临时取得的锁。
      const retry = hostCallback(browser, (result) => {
        if (result === 'changed') return resolve(claimStoredScope(browser, locks, storage))
        if (id === savedId) return resolve(tryClaim(browser.crypto.randomUUID()))
        throw new Error('无法认领新的 Tab Scope。')
      })
      // 从顶层窗口发起原生请求，避免锁随发起调用的 iframe 移除而释放。
      const name = `tab-scope-storage:scope:${formatVersion}:${id}`
      const request = locks.request.bind(locks, name, { ifAvailable: true }, onLock)
      Promise.resolve().then(request).then(retry).catch(reject)
    })
  }

  return tryClaim(savedId || browser.crypto.randomUUID())
}

/**
 * 删除当前标签页里其他作用域遗留的分区记录。
 * sessionStorage 只属于当前标签页，ID 不匹配或无法解析的记录来自复制标签页、旧作用域或损坏数据。
 * @param {Storage} storage 当前标签页的 sessionStorage。
 * @param {string} id 当前作用域 ID。
 */
function cleanRecords(storage, id) {
  const stale = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (!key?.startsWith(partitionPrefix)) continue
    if (readRecord(storage.getItem(key))?.id !== id) stale.push(key)
  }
  // 删除操作放在遍历之后，避免边遍历边修改集合。
  for (const key of stale) storage.removeItem(key)
}

/**
 * 解析并校验 sessionStorage 中的分区记录。
 * @param {string|null} raw 底层存储读出的 JSON 文本。
 * @returns {{ id: string, entries: [string, string][] }|null} 有效记录，缺失或解析失败时返回 null。
 */
function readRecord(raw) {
  if (raw === null) return null
  try {
    const record = JSON.parse(raw)
    if (typeof record?.id !== 'string' || !Array.isArray(record.entries)) return null
    // 底层键值格式与公开接口一致，损坏的条目作废整条记录。
    const validEntries = record.entries.every((entry) => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === 'string' && typeof entry[1] === 'string')
    if (validEntries) return record
  } catch {
    // 无法读取的记录按空作用域处理。
  }
  return null
}

/**
 * 为已认领的分区创建同步读写接口。
 * @param {ClaimedScope} scope 当前文档认领到的作用域。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {import('./index.js').TabScopeStorage} 只操作当前分区的存储对象。
 */
function createStorage({ storage, id, partitions }, namespace) {
  const key = `${partitionPrefix}${JSON.stringify(namespace)}`
  const entries = readPartition()
  if (entries) partitions.set(key, entries)
  else if (storage.getItem(scopeIdKey) === id) commit(new Map())

  function readPartition() {
    const record = readRecord(storage.getItem(key))
    return record?.id === id ? new Map(record.entries) : null
  }

  /** ID 缺失或被替换时，从实际分区读取，避免使用清空前的缓存。 */
  function currentEntries() {
    if (storage.getItem(scopeIdKey) !== id) {
      partitions.clear()
      return readPartition() ?? new Map()
    }
    const cached = partitions.get(key)
    if (cached) return cached

    const entries = readPartition() ?? new Map()
    partitions.set(key, entries)
    return entries
  }

  /**
   * 必要时补回作用域 ID。写入分区成功后再更新缓存。
   * @param {Map<string, string>} [next] 更新后的分区数据，省略时只处理 ID。
   */
  function commit(next) {
    if (storage.getItem(scopeIdKey) !== id) {
      storage.setItem(scopeIdKey, id)
      partitions.clear()
    }
    if (next === undefined) return
    storage.setItem(key, JSON.stringify({ id, entries: [...next] }))
    partitions.set(key, next)
  }

  return {
    /** 返回当前作用域的键数量。 */
    get length() { return currentEntries().size },
    /** 按从零开始的索引读取键名，超出范围时返回 null。 */
    key(index) {
      const position = String(index)
      return [...currentEntries().keys()][position] ?? null
    },
    /** 读取指定键的字符串值，键不存在时返回 null。 */
    getItem(key) {
      const name = String(key)
      return currentEntries().get(name) ?? null
    },
    /** 将键和值转为字符串，保存到当前作用域。 */
    setItem(key, value) {
      const name = String(key)
      const text = String(value)
      const next = new Map(currentEntries())
      next.set(name, text)
      commit(next)
    },
    /** 删除当前作用域内指定的键。 */
    removeItem(key) {
      const name = String(key)
      const next = new Map(currentEntries())
      if (next.delete(name)) commit(next)
    },
    /** 清空当前分区的键值，并保留或补回作用域 ID。 */
    clear() {
      commit(currentEntries().size ? new Map() : undefined)
    },
  }
}
