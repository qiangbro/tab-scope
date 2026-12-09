const recordKey = 'tab-scope-storage:v1'
/** 同一文档内按命名空间缓存初始化结果。 */
const openings = new Map()
let scopeOpening

/**
 * 获取当前文档指定命名空间的标签页存储，同一文档内的调用共享一次初始化。
 * 每个命名空间保存在独立的 sessionStorage 记录里，写入只重写当前分区的记录。
 * @param {{ namespace?: string }} [options] 可选的对象选项。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 已认领的标签页存储。
 */
export function openTabScopeStorage(options) {
  const namespace = readNamespace(options)
  let opening = openings.get(namespace)
  if (!opening) {
    opening = open(namespace)
    openings.set(namespace, opening)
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
  const namespace = options.namespace ?? ''
  if (typeof namespace !== 'string') throw new TypeError('namespace 必须是字符串。')
  return namespace
}

/**
 * 取得当前文档已认领的作用域 ID，所有命名空间共享这次认领。
 * @returns {Promise<string>} 当前文档可用的作用域 ID。
 */
function openScope() {
  return scopeOpening ??= claimScope()
}

/**
 * 尝试认领旧作用域，取锁失败时生成新的 ID 并写入空的默认记录。
 * 默认记录同时是默认分区的数据记录，也是各分区用来发现作用域 ID 的锚点。
 * @returns {Promise<string>} 当前文档认领到的作用域 ID。
 */
async function claimScope() {
  const browser = globalThis.window
  const locks = browser?.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const type = browser.performance.getEntriesByType('navigation')[0]?.type
  // 刷新、历史往返和恢复已关闭的标签页，旧文档都可能稍后才释放锁。
  const waitsForRelease = type === 'reload' || type === 'back_forward'
  const record = readRecord(storage.getItem(recordKey))
  let id
  if (record && await claim(locks, record.id, waitsForRelease)) {
    id = record.id
  } else {
    id = browser.crypto.randomUUID()
    if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
    storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
  }

  // 启动时顺带清理其他作用域留下的分区，避免 sessionStorage 累积过期记录。
  cleanRecords(storage, id)
  return id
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
    if (key === null || (key !== recordKey && !key.startsWith(`${recordKey}:`))) continue
    const record = readRecord(storage.getItem(key))
    if (!record || record.id !== id) stale.push(key)
  }
  // 删除操作放在遍历之后，避免边遍历边修改集合。
  for (const key of stale) storage.removeItem(key)
}

/**
 * 生成命名空间对应的记录键，默认分区沿用 v1 记录键。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {string} 当前命名空间的 sessionStorage 记录键。
 */
function partitionKey(namespace) {
  return namespace ? `${recordKey}:${encodeURIComponent(namespace)}` : recordKey
}

/**
 * 打开当前作用域下指定命名空间的分区记录。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 只操作当前分区的存储对象。
 */
async function open(namespace) {
  const id = await openScope()
  const storage = globalThis.window.sessionStorage
  const key = partitionKey(namespace)
  const record = readRecord(storage.getItem(key))
  if (record && record.id === id) return createStorage(storage, id, key, record.entries)

  // 分区记录缺失或来自复制标签页的旧作用域，按空分区处理并覆盖原记录。
  storage.setItem(key, JSON.stringify({ id, entries: [] }))
  return createStorage(storage, id, key, new Map())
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
 * 申请作用域对应的独占锁。允许等旧文档释放锁，最多等待 350 毫秒。
 * @param {LockManager} locks 当前页面的 Web Locks 管理器。
 * @param {string} id 准备认领的作用域 ID。
 * @param {boolean} [waitsForRelease=false] 旧文档是否可能尚未释放锁。
 * @returns {Promise<boolean>} 取得锁时为 true。锁不可用或等待超时时为 false。
 */
function claim(locks, id, waitsForRelease = false) {
  const options = waitsForRelease ? { signal: AbortSignal.timeout(350) } : { ifAvailable: true }
  // 启动锁请求，并将认领结果交给初始化流程。
  return new Promise((resolve, reject) => {
    // 通知调用方是否取锁，并在成功后继续持锁。
    locks.request(`${recordKey}:${id}`, options, (lock) => {
      resolve(lock !== null)
      // 保持 Promise 挂起，锁由浏览器在文档卸载时释放。
      if (lock) return new Promise(() => {})
    }).catch((error) => {
      // 将等待超时视为认领失败，其余错误传给调用方。
      if (waitsForRelease && error === options.signal.reason) resolve(false)
      else reject(error)
    })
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
