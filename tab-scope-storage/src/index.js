const recordKey = 'tab-scope-storage:v1'
let opening

/**
 * 获取当前文档的标签页存储，同一文档内的调用共享一次初始化。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 已认领的标签页存储。
 */
export function openTabScopeStorage() {
  return opening ??= open()
}

/**
 * 根据导航类型尝试认领旧记录，或生成新的 ID 并写入空记录。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 当前文档可用的存储实例。
 */
async function open() {
  const browser = globalThis.window
  const locks = browser?.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const type = browser.performance.getEntriesByType('navigation')[0]?.type
  // Chrome 复制和恢复已关闭的标签页时会重建历史，却没有同源的上一条导航。
  const restoredHistory = type === 'back_forward' && !browser.navigation?.activation?.from
  const record = restoredHistory ? null : readRecord(storage.getItem(recordKey))
  if (record && await claim(locks, record.id, type === 'reload')) {
    return createStorage(storage, record.id, record.entries)
  }

  const id = browser.crypto.randomUUID()
  if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
  storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
  return createStorage(storage, id, new Map())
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
    if (typeof record.id === 'string' && Array.isArray(record.entries)) {
      return { id: record.id, entries: new Map(record.entries) }
    }
  } catch {
    // 无法读取的记录按空作用域处理。
  }
  return null
}

/**
 * 申请作用域对应的独占锁。刷新时允许等旧文档释放锁，最多等待 350 毫秒。
 * @param {LockManager} locks 当前页面的 Web Locks 管理器。
 * @param {string} id 准备认领的作用域 ID。
 * @param {boolean} [reloading=false] 当前导航是否为刷新。
 * @returns {Promise<boolean>} 取得锁时为 true。锁不可用或等待超时时为 false。
 */
function claim(locks, id, reloading = false) {
  const options = reloading ? { signal: AbortSignal.timeout(350) } : { ifAvailable: true }
  // 启动锁请求，并将认领结果交给初始化流程。
  return new Promise((resolve, reject) => {
    // 通知调用方是否取锁，并在成功后继续持锁。
    locks.request(`${recordKey}:${id}`, options, (lock) => {
      resolve(lock !== null)
      // 保持 Promise 挂起，锁由浏览器在文档卸载时释放。
      if (lock) return new Promise(() => {})
    }).catch((error) => {
      // 将刷新超时视为认领失败，其余错误传给调用方。
      if (reloading && error === options.signal.reason) resolve(false)
      else reject(error)
    })
  })
}

/**
 * 为已认领的作用域创建同步读写接口。
 * @param {Storage} storage 保存作用域记录的 sessionStorage。
 * @param {string} id 已认领的作用域 ID。
 * @param {Map<string, string>} entries 当前作用域的键值数据。
 * @returns {import('./index.js').TabScopeStorage} 只操作当前作用域的存储对象。
 */
function createStorage(storage, id, entries) {
  /**
   * 先保存整条记录，写入成功后再替换内存里的键值数据。
   * @param {Map<string, string>} next 本次修改后的完整数据。
   */
  function commit(next) {
    storage.setItem(recordKey, JSON.stringify({ id, entries: [...next] }))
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
      const next = new Map(entries)
      next.set(String(key), String(value))
      commit(next)
    },
    /** 删除当前作用域内指定的键。 */
    removeItem(key) {
      const next = new Map(entries)
      if (next.delete(String(key))) commit(next)
    },
    /** 清空当前作用域的键值，保留作用域 ID。 */
    clear() {
      if (entries.size) commit(new Map())
    },
  }
}
