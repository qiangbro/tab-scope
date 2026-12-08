import { openTabScopeStorage } from 'tab-scope-storage'

const key = 'showcase.sample'
const namespace = 'tab-scope-storage-showcase'
const urlPrefix = `#${key}=`
const windowPrefix = `${namespace}:`
const cacheKey = `/__${namespace}/sample`

let memory = null
let database

function webStorage(open) {
  return {
    async read() {
      return (await open()).getItem(key)
    },
    async write(value) {
      const storage = await open()
      if (value === null) storage.removeItem(key)
      else storage.setItem(key, value)
    },
  }
}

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
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(namespace, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('samples')
    request.onsuccess = () => {
      const connection = request.result
      connection.onversionchange = () => {
        connection.close()
        database = undefined
      }
      resolve(connection)
    }
    request.onerror = () => reject(request.error)
  })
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

export const storages = {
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
  tabScope: webStorage(openTabScopeStorage),
  session: webStorage(() => sessionStorage),
  local: webStorage(() => localStorage),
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
