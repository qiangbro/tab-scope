const recordKey = 'tab-scope-storage:v1'
let opening

export function openTabScopeStorage() {
  return opening ??= open()
}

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

function claim(locks, id, reloading = false) {
  const options = reloading ? { signal: AbortSignal.timeout(350) } : { ifAvailable: true }
  return new Promise((resolve, reject) => {
    locks.request(`${recordKey}:${id}`, options, (lock) => {
      resolve(lock !== null)
      // 在文档存活期间持锁，卸载时由浏览器释放。
      if (lock) return new Promise(() => {})
    }).catch((error) => {
      if (reloading && error === options.signal.reason) resolve(false)
      else reject(error)
    })
  })
}

function createStorage(storage, id, entries) {
  function commit(next) {
    storage.setItem(recordKey, JSON.stringify({ id, entries: [...next] }))
    entries = next
  }

  return {
    get length() { return entries.size },
    key(index) { return [...entries.keys()][index] ?? null },
    getItem(key) { return entries.get(String(key)) ?? null },
    setItem(key, value) {
      const next = new Map(entries)
      next.set(String(key), String(value))
      commit(next)
    },
    removeItem(key) {
      const next = new Map(entries)
      if (next.delete(String(key))) commit(next)
    },
    clear() {
      if (entries.size) commit(new Map())
    },
  }
}
