import { openTabScopeStorage } from 'tab-scope-storage'
import { createStore } from 'zustand/vanilla'
import { persist } from 'zustand/middleware'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'

const namespace = 'tab-scope-storage-showcase-zustand'
const key = `${namespace}.sample`
const urlPrefix = `#${key}=`
const windowPrefix = `${namespace}:`
const cacheKey = `/__${namespace}/sample`
const databaseOpenTimeout = 1000

let memory = null
let database

/** 将浏览器存储包装为演示使用的读写接口，写入 null 表示删除样本。 */
function webStorage(open) {
  return {
    /** 读取当前演示样本，键不存在时返回 null。 */
    async read() {
      return (await open()).getItem(key)
    },
    /** 写入样本，或在值为 null 时删除它。 */
    async write(value) {
      const storage = await open()
      if (value === null) storage.removeItem(key)
      else storage.setItem(key, value)
    },
  }
}

/** 创建演示 Cookie 的读写接口，maxAge 控制保存期限。 */
function cookie(name, maxAge = '') {
  const prefix = `${namespace}-${name}=`

  /** 在当前页面可访问的 Cookie 中查找并解码演示样本。 */
  function read() {
    // 去掉每条 Cookie 两端的空白。
    const entry = document.cookie.split(';').map((part) => part.trim())
      // 匹配当前演示 Cookie 的名字。
      .find((part) => part.startsWith(prefix))
    return entry === undefined ? null : decodeURIComponent(entry.slice(prefix.length))
  }

  return {
    read,
    /** 写入或删除这条 Cookie，并读回确认浏览器接受了操作。 */
    write(value) {
      const expires = value === null ? '; Max-Age=0' : maxAge
      document.cookie = `${prefix}${encodeURIComponent(value ?? '')}; Path=/; SameSite=Lax${expires}`
      if (read() !== value) throw new Error('浏览器拒绝了 Cookie 写入。')
    },
  }
}

/** 打开并复用 IndexedDB 连接，最多等待一秒，避免阻塞其他存储操作。 */
function openDatabase() {
  if (database) return database

  /** 仅清除本次打开的连接，保留更新的连接。 */
  function invalidate() {
    if (database === opening) database = undefined
  }

  const request = indexedDB.open(namespace, 1)
  let timedOut = false
  let timeout
  const opening = new Promise((resolve, reject) => {
    // 超时后仍复用已失败的 Promise，直到浏览器请求结束，避免排入更多请求。
    timeout = setTimeout(() => {
      timedOut = true
      reject(new Error('打开 IndexedDB 超时，请稍后重试。'))
    }, databaseOpenTimeout)
    /** 首次创建 samples 对象存储，超时则中止升级。 */
    request.onupgradeneeded = () => {
      if (timedOut) request.transaction.abort()
      else request.result.createObjectStore('samples')
    }
    /** 取出已打开的数据库，并注册关闭和版本变更处理。 */
    request.onsuccess = () => {
      const connection = request.result
      if (timedOut) {
        connection.close()
        invalidate()
        return
      }
      connection.onclose = invalidate
      /** 版本变更时关闭旧连接，让下次操作重新打开数据库。 */
      connection.onversionchange = () => {
        connection.close()
        invalidate()
      }
      resolve(connection)
    }
    /** 将打开数据库的错误传给调用方。 */
    request.onerror = () => {
      invalidate()
      reject(request.error)
    }
  }).finally(() => clearTimeout(timeout))
  database = opening
  return opening
}

/** 按指定模式运行样本事务，等待事务提交后返回请求结果。 */
async function runTransaction(mode, operate) {
  const connection = await openDatabase()
  // 执行对象存储请求，并将事务完成或中止转换为 Promise。
  return new Promise((resolve, reject) => {
    const transaction = connection.transaction('samples', mode)
    const request = operate(transaction.objectStore('samples'))
    /** 事务提交后返回请求结果，缺失的样本转换为 null。 */
    transaction.oncomplete = () => resolve(request.result ?? null)
    /** 事务中止时将错误传给调用方。 */
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务已中止。'))
  })
}

/** 读取 OPFS 中的样本文件，文件不存在时返回 null。 */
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

/** 将样本写入 OPFS，值为 null 时删除样本文件。 */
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

/** 创建 Zustand 样本 store，由持久化中间件从 Tab Scope 恢复最新值。 */
async function openSampleStore() {
  const tabScopeStorage = await openTabScopeStorage()
  return createStore(persist(
    /** 为 Zustand 样本 store 提供空样本初始状态。 */
    () => ({ sample: null }),
    { name: 'showcase-sample', storage: createTabScopeZustandStorage(tabScopeStorage) },
  ))
}

const storages = {
  memory: {
    /** 返回当前文档内存中的样本。 */
    read: () => memory,
    /** 替换当前文档内存中的样本。 */
    write(value) { memory = value },
  },
  history: {
    /** 读取当前历史条目中的样本。 */
    read: () => history.state?.[key] ?? null,
    /** 只更新当前历史条目的样本字段，保留其他状态。 */
    write(value) {
      const state = { ...history.state }
      if (value === null) delete state[key]
      else state[key] = value
      history.replaceState(state, '')
    },
  },
  url: {
    /** 仅在 URL 片段属于当前实验时解码样本。 */
    read: () => location.hash.startsWith(urlPrefix)
      ? decodeURIComponent(location.hash.slice(urlPrefix.length))
      : null,
    /** 更新 URL 片段中的样本，清空时仅移除本实验的片段。 */
    write(value) {
      const url = new URL(location.href)
      if (value !== null) url.hash = urlPrefix + encodeURIComponent(value)
      else if (url.hash.startsWith(urlPrefix)) url.hash = ''
      history.replaceState(history.state, '', url)
    },
  },
  window: {
    /** 仅在 window.name 属于当前实验时读取样本。 */
    read: () => window.name.startsWith(windowPrefix) ? window.name.slice(windowPrefix.length) : null,
    /** 写入带实验前缀的 window.name，清空时只移除本实验写入的值。 */
    write(value) {
      if (value !== null) window.name = windowPrefix + value
      else if (window.name.startsWith(windowPrefix)) window.name = ''
    },
  },
  tabScope: {
    /** 读取 Zustand store 中通过 Tab Scope 恢复的样本。 */
    async read() { return (await openSampleStore()).getState().sample },
    /** 更新 Zustand 样本，清空样本时也删除持久化记录。 */
    async write(sample) {
      const store = await openSampleStore()
      store.setState({ sample })
      if (sample === null) store.persist.clearStorage()
    },
  },
  // 取得当前页面的原生 sessionStorage。
  session: webStorage(() => sessionStorage),
  // 取得当前源的原生 localStorage。
  local: webStorage(() => localStorage),
  indexedDB: {
    /** 通过只读事务读取 IndexedDB 中的样本。 */
    // 在对象存储中按实验键查找样本。
    read: () => runTransaction('readonly', (store) => store.get(key)),
    /** 通过写事务修改 IndexedDB 中的样本。 */
    // 根据样本值决定写入或删除这条 IndexedDB 记录。
    write: (value) => runTransaction('readwrite', (store) =>
      value === null ? store.delete(key) : store.put(value, key)),
  },
  cache: {
    /** 从本实验的 Cache Storage 读取样本响应的正文。 */
    async read() {
      const cache = await caches.open(namespace)
      return (await cache.match(cacheKey))?.text() ?? null
    },
    /** 写入或删除本实验在 Cache Storage 中的样本响应。 */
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

/** 批量读写各项存储，返回用于显示的样本和状态。change 为 undefined 时只读，为 null 时清空。 */
export async function compareStorages(change) {
  // 执行单项存储操作并返回该项的显示结果，发生错误时返回错误状态。
  const results = await Promise.all(Object.entries(storages).map(async ([id, storage]) => {
    try {
      if (change !== undefined) await storage.write(change)
      const value = await storage.read()
      return [id, { state: value === null ? 'empty' : 'value', text: value ?? '暂无样本' }]
    } catch (error) {
      return [id, { state: 'error', text: error.message || '存储操作失败' }]
    }
  }))
  return Object.fromEntries(results)
}
