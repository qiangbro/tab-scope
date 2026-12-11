export function storageRows(tabScopeLabel) {
  return [
    ['tabScope', tabScopeLabel, '当前标签页'],
    ['session', 'sessionStorage', '同源标签页会话'],
    ['memory', '页面内存', '当前文档'],
    ['history', 'history.state', '当前历史条目'],
    ['url', 'URL Hash', '当前链接'],
    ['window', 'window.name', '当前窗口'],
    ['local', 'localStorage', '同源'],
    ['indexedDB', 'IndexedDB', '同源'],
    ['cache', 'Cache Storage', '同源'],
    ['opfs', 'OPFS', '同源'],
    ['sessionCookie', '会话 Cookie', '主机和路径 · 会话内'],
    ['persistentCookie', '持久 Cookie', '主机和路径 · 30 天'],
  ]
}

/** 统一 Web Storage 和 Tab Scope 的样本读写，null 表示删除样本。 */
export function webStorage(open, key) {
  return {
    async read() { return (await open()).getItem(key) },
    async write(value) {
      const storage = await open()
      if (value === null) storage.removeItem(key)
      else storage.setItem(key, value)
    },
  }
}

/** 生成单行结果。change 为 undefined 时只读，为 null 时清空。 */
export async function compareStorage(storage, change) {
  try {
    if (change !== undefined) await storage.write(change)
    const value = await storage.read()
    return { state: value === null ? 'empty' : 'value', text: value ?? '暂无样本' }
  } catch (error) {
    return { state: 'error', text: error.message || '存储操作失败' }
  }
}

/** 用演示自己的命名空间隔离同源样本，Tab Scope 由入口注入。 */
export function createStorages({ namespace, key = `${namespace}.sample`, tabScope }) {
  const urlPrefix = `#${key}=`
  const windowPrefix = `${namespace}:`
  const cacheKey = `/__${namespace}/sample`
  let memory = null
  let database

  function cookie(name, maxAge = '') {
    const prefix = `${namespace}-${name}=`

    function read() {
      const entry = document.cookie.split(';').map((part) => part.trim())
        .find((part) => part.startsWith(prefix))
      return entry === undefined ? null : decodeURIComponent(entry.slice(prefix.length))
    }

    return {
      read,
      write(value) {
        const expires = value === null ? '; Max-Age=0' : maxAge
        document.cookie = `${prefix}${encodeURIComponent(value ?? '')}; Path=/; SameSite=Lax${expires}`
        if (read() !== value) throw new Error('浏览器拒绝了 Cookie 写入。')
      },
    }
  }

  function openDatabase() {
    if (database) return database

    function invalidate() {
      if (database === opening) database = undefined
    }

    const request = indexedDB.open(namespace, 1)
    let timedOut = false
    let timeout
    const opening = new Promise((resolve, reject) => {
      // 超时后复用已失败的 Promise，直到请求结束，避免继续排队。
      timeout = setTimeout(() => {
        timedOut = true
        reject(new Error('打开 IndexedDB 超时，请稍后重试。'))
      }, 1000)
      request.onupgradeneeded = () => {
        if (timedOut) request.transaction.abort()
        else request.result.createObjectStore('samples')
      }
      request.onsuccess = () => {
        const connection = request.result
        if (timedOut) {
          connection.close()
          invalidate()
          return
        }
        connection.onclose = invalidate
        connection.onversionchange = () => {
          connection.close()
          invalidate()
        }
        resolve(connection)
      }
      request.onerror = () => {
        invalidate()
        reject(request.error)
      }
    }).finally(() => clearTimeout(timeout))
    database = opening
    return opening
  }

  async function runTransaction(mode, operate) {
    const connection = await openDatabase()
    return new Promise((resolve, reject) => {
      const transaction = connection.transaction('samples', mode)
      const request = operate(transaction.objectStore('samples'))
      transaction.oncomplete = () => resolve(request.result ?? null)
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务已中止。'))
    })
  }

  async function readFile() {
    const directory = await navigator.storage.getDirectory()
    try {
      const handle = await directory.getFileHandle(namespace)
      return (await handle.getFile()).text()
    } catch (error) {
      if (error.name === 'NotFoundError') return null
      throw error
    }
  }

  async function writeFile(value) {
    const directory = await navigator.storage.getDirectory()
    if (value === null) {
      try {
        await directory.removeEntry(namespace)
      } catch (error) {
        if (error.name !== 'NotFoundError') throw error
      }
      return
    }

    const handle = await directory.getFileHandle(namespace, { create: true })
    const stream = await handle.createWritable()
    await stream.write(value)
    await stream.close()
  }

  return {
    memory: {
      read: () => memory,
      write(value) { memory = value },
    },
    history: {
      read: () => history.state?.[key] ?? null,
      write(value) {
        const state = { ...history.state }
        if (value === null) delete state[key]
        else state[key] = value
        history.replaceState(state, '')
      },
    },
    url: {
      read: () => location.hash.startsWith(urlPrefix)
        ? decodeURIComponent(location.hash.slice(urlPrefix.length))
        : null,
      write(value) {
        const url = new URL(location.href)
        if (value !== null) url.hash = urlPrefix + encodeURIComponent(value)
        else if (url.hash.startsWith(urlPrefix)) url.hash = ''
        history.replaceState(history.state, '', url)
      },
    },
    window: {
      read: () => window.name.startsWith(windowPrefix) ? window.name.slice(windowPrefix.length) : null,
      write(value) {
        if (value !== null) window.name = windowPrefix + value
        else if (window.name.startsWith(windowPrefix)) window.name = ''
      },
    },
    tabScope,
    session: webStorage(() => sessionStorage, key),
    local: webStorage(() => localStorage, key),
    indexedDB: {
      read: () => runTransaction('readonly', (store) => store.get(key)),
      write: (value) => runTransaction('readwrite', (store) =>
        value === null ? store.delete(key) : store.put(value, key)),
    },
    cache: {
      async read() {
        const cache = await caches.open(namespace)
        return (await cache.match(cacheKey))?.text() ?? null
      },
      async write(value) {
        const cache = await caches.open(namespace)
        if (value === null) await cache.delete(cacheKey)
        else await cache.put(cacheKey, new Response(value))
      },
    },
    opfs: { read: readFile, write: writeFile },
    sessionCookie: cookie('session'),
    persistentCookie: cookie('persistent', '; Max-Age=2592000'),
  }
}
