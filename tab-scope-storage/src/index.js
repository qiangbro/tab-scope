const formatVersion = 'v1'
const scopeIdKey = `tab-scope-storage:scope-id:${formatVersion}`
const partitionPrefix = `tab-scope-storage:partition:${formatVersion}:`
const contextKey = Symbol.for(`tab-scope-storage:context:${formatVersion}`)

/**
 * 获取指定命名空间的标签页存储，顶层文档和同源 iframe 共享初始化结果。
 * 每个命名空间保存在独立的 sessionStorage 记录里，写入只重写当前分区的记录。
 * @param {{ namespace?: string }} [options] 可选的对象选项。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 已认领的标签页存储。
 */
export function openTabScopeStorage(options) {
  const namespace = readNamespace(options)
  let browser
  try {
    browser = getHostWindow()
  } catch (error) {
    return Promise.reject(error)
  }

  // 同源 iframe 和同页的多份模块共享顶层文档的认领结果及数据缓存。
  const context = browser[contextKey] ??= {
    openings: new Map(),
    scopeOpening: claimScope(browser),
  }
  let opening = context.openings.get(namespace)
  if (!opening) {
    opening = open(browser, context.scopeOpening, namespace)
    context.openings.set(namespace, opening)
  }
  return opening
}

/**
 * 从对象参数中读取命名空间名称。
 * @param {{ namespace?: string }} [options] 调用方传入的选项。
 * @returns {string} 命名空间名称，未指定时为空字符串（默认分区）。
 */
function readNamespace(options) {
  if (options === undefined) return ''
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('openTabScopeStorage 的参数必须是 { namespace?: string } 形式的对象。')
  }
  const { namespace = '' } = options
  if (typeof namespace !== 'string') throw new TypeError('namespace 必须是字符串。')
  return namespace
}

/** 取得可共享存储的顶层窗口。跨源嵌入页在操作存储前返回错误。 */
function getHostWindow() {
  const browser = globalThis.window
  if (!browser) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')
  const host = browser.top ?? browser
  if (host === browser) return browser
  try {
    // 使用文档继承的 origin，兼容同源 about:blank 和 srcdoc。
    if (browser.origin === host.origin) return host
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
 * @returns {Promise<string>} 当前文档认领到的作用域 ID。
 */
function claimScope(browser) {
  return whenActive(browser).then(hostCallback(browser, () => {
    const locks = browser.navigator.locks
    if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

    const storage = browser.sessionStorage
    const savedId = storage.getItem(scopeIdKey)
    const previous = savedId ? claim(browser, locks, savedId) : browser.Promise.resolve(false)

    return previous.then(hostCallback(browser, (held) => {
      if (held) {
        cleanRecords(storage, savedId)
        return savedId
      }

      const id = browser.crypto.randomUUID()
      return claim(browser, locks, id).then(hostCallback(browser, (claimed) => {
        if (!claimed) throw new Error('无法认领新的 Tab Scope。')
        cleanRecords(storage, id)
        storage.setItem(scopeIdKey, id)
        return id
      }))
    }))
  }))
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
    const record = readRecord(storage.getItem(key))
    if (!record || record.id !== id) stale.push(key)
  }
  // 删除操作放在遍历之后，避免边遍历边修改集合。
  for (const key of stale) storage.removeItem(key)
}

/**
 * 打开当前作用域下指定命名空间的分区记录。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @param {Promise<string>} scopeOpening 共享的作用域认领结果。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 只操作当前分区的存储对象。
 */
function open(browser, scopeOpening, namespace) {
  return scopeOpening.then(hostCallback(browser, (id) => {
    const storage = browser.sessionStorage
    const key = `${partitionPrefix}${JSON.stringify(namespace)}`
    const record = readRecord(storage.getItem(key))
    if (record && record.id === id) return createStorage(storage, id, key, record.entries)

    // 分区记录缺失或来自复制标签页的旧作用域，按空分区处理并覆盖原记录。
    storage.setItem(key, JSON.stringify({ id, entries: [] }))
    return createStorage(storage, id, key, new Map())
  }))
}

/**
 * 解析 sessionStorage 中的记录，并将键值条目转换为 Map。
 * @param {string|null} raw 底层存储读出的 JSON 文本。
 * @returns {{ id: string, entries: Map<string, string> }|null} 有效记录，缺失或解析失败时返回 null。
 */
function readRecord(raw) {
  if (raw === null) return null
  try {
    const record = JSON.parse(raw)
    if (typeof record?.id !== 'string' || !Array.isArray(record.entries)) return null
    // 底层键值格式与公开接口一致，损坏的条目作废整条记录。
    const validEntries = record.entries.every((entry) => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === 'string' && typeof entry[1] === 'string')
    if (validEntries) return { id: record.id, entries: new Map(record.entries) }
  } catch {
    // 无法读取的记录按空作用域处理。
  }
  return null
}

/**
 * 尝试申请作用域对应的独占锁。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @param {LockManager} locks 当前页面的 Web Locks 管理器。
 * @param {string} id 准备认领的作用域 ID。
 * @returns {Promise<boolean>} 取得锁时为 true，已被占用时为 false。
 */
function claim(browser, locks, id) {
  const { Promise } = browser
  return new Promise((resolve, reject) => {
    const onLock = hostCallback(browser, (lock) => {
      resolve(lock !== null)
      // 保持 Promise 挂起，锁由浏览器在文档卸载时释放。
      if (lock) return new Promise(() => {})
    })
    const name = `tab-scope-storage:scope:${formatVersion}:${id}`
    // 由顶层窗口的 Promise 发起原生请求，让浏览器记录顶层文档作为发起环境。
    const request = locks.request.bind(locks, name, { ifAvailable: true }, onLock)
    Promise.resolve().then(request).catch(reject)
  })
}

/**
 * 为已认领的分区创建同步读写接口。
 * @param {Storage} storage 保存分区记录的 sessionStorage。
 * @param {string} id 已认领的作用域 ID。
 * @param {string} key 当前分区的记录键。
 * @param {Map<string, string>} entries 当前分区的键值数据。
 * @returns {import('./index.js').TabScopeStorage} 只操作当前分区的存储对象。
 */
function createStorage(storage, id, key, entries) {
  /**
   * 只重写当前分区的记录，写入成功后再替换内存里的键值数据。
   * @param {Map<string, string>} next 本次修改后的完整数据。
   */
  function commit(next) {
    storage.setItem(key, JSON.stringify({ id, entries: [...next] }))
    entries = next
  }

  return {
    /** 返回当前作用域的键数量。 */
    get length() { return entries.size },
    /** 按从零开始的索引读取键名，超出范围时返回 null。 */
    key(index) { return [...entries.keys()][index] ?? null },
    /** 读取指定键的字符串值，键不存在时返回 null。 */
    getItem(key) { return entries.get(String(key)) ?? null },
    /** 将键和值转为字符串，保存到当前作用域。 */
    setItem(key, value) {
      const name = String(key)
      const text = String(value)
      const next = new Map(entries)
      next.set(name, text)
      commit(next)
    },
    /** 删除当前作用域内指定的键。 */
    removeItem(key) {
      const name = String(key)
      const next = new Map(entries)
      if (next.delete(name)) commit(next)
    },
    /** 清空当前作用域的键值，保留作用域 ID。 */
    clear() {
      if (entries.size) commit(new Map())
    },
  }
}
