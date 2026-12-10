const recordKey = 'tab-scope-storage:v1'
const handoffKey = 'tab-scope-storage:handoff:v1'
const handoffCapacity = 512
const contextKey = Symbol.for('tab-scope-storage:v1:context')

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
    handoff: {},
    handoffOwners: new WeakSet(),
  }
  const document = globalThis.window.document
  if (!context.handoffOwners.has(document)) {
    context.handoffOwners.add(document)
    // 即使还在等旧锁，离开时也能完成交接。同源 iframe 的监听可相互补位。
    if (context.handoff) trackHandoff(browser, context.handoff)
    else context.scopeOpening.then((id) => trackHandoff(browser, {
      id,
      active: browser.sessionStorage.getItem(handoffKey),
    }), () => {})
  }
  const scopeOpening = context.scopeOpening ??= claimScope(browser, context.handoff)
  let opening = context.openings.get(namespace)
  if (!opening) {
    opening = open(browser, scopeOpening, namespace)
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

/**
 * 尝试认领旧作用域，取锁失败时生成新的 ID 并写入空的默认记录。
 * 从交接标记读取作用域 ID，默认分区只在迁移早期格式时用于查找 ID。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @param {{ id?: string, active?: string }} scope 当前文档负责交接的作用域。
 * @returns {Promise<string>} 当前文档认领到的作用域 ID。
 */
async function claimScope(browser, scope) {
  const locks = browser.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const navigation = browser.performance.getEntriesByType('navigation')[0]
  const marker = storage.getItem(handoffKey)
  const handoff = readHandoff(marker)
  let previousId
  if (handoff && canResume(browser, navigation, handoff)) previousId = handoff.id
  // 没有交接标记的早期版本仍可在普通刷新时迁移。
  if (marker === null && navigation?.type === 'reload') previousId = readRecord(storage.getItem(recordKey))?.id

  let id
  if (previousId !== undefined) {
    // 先消费交接标记，避免等待取锁期间的副本再次使用它。
    markActive(storage, previousId, scope)
    if (await claim(locks, previousId, true)) id = previousId
  }
  if (id === undefined) {
    id = browser.crypto.randomUUID()
    if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
    storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
    markActive(storage, id, scope)
  }

  // 启动时顺带清理其他作用域留下的分区，避免 sessionStorage 累积过期记录。
  cleanRecords(storage, id)
  return id
}

/** 在应用写入数据前为交接信息预留空间，满配额升级时复用旧标记的容量。 */
function markActive(storage, id, scope) {
  const active = `${id}:0`
  let marker = active.padEnd(handoffCapacity)
  try {
    storage.setItem(handoffKey, marker)
  } catch (error) {
    if (error?.name !== 'QuotaExceededError') throw error
    marker = active.padEnd(storage.getItem(handoffKey)?.length ?? 0)
    storage.setItem(handoffKey, marker)
  }
  scope.id = id
  scope.active = marker
}

/** 读取已交接的作用域和离开前的文档信息，兼容旧版的释放标记。 */
function readHandoff(raw) {
  const marker = raw?.trimEnd()
  if (marker?.endsWith(':1')) return { id: marker.slice(0, -2), entryId: null, url: null, urlHash: null, releasedAt: null, navigated: null }
  if (!marker?.startsWith('{')) return null
  try {
    const { id, entryId, url = null, urlHash = null, releasedAt = null, navigated, historyLength } = JSON.parse(marker)
    if (typeof id === 'string' && (entryId === null || typeof entryId === 'string') &&
      (url === null || typeof url === 'string') && (urlHash === null ||
        (typeof urlHash === 'string' && /^[0-9a-f]{16}$/.test(urlHash))) &&
      (releasedAt === null || Number.isFinite(releasedAt)) && (navigated === null || typeof navigated === 'boolean') &&
      (historyLength === null || Number.isSafeInteger(historyLength))) {
      return { id, entryId, url, urlHash, releasedAt, navigated, historyLength }
    }
  } catch {
    // 损坏的交接标记按无法确认处理。
  }
  return null
}

/** 固定长度记录来源地址，允许用完整的文档来源或刷新地址核对，忽略片段。 */
function fingerprintUrl(url) {
  const address = url.split('#', 1)[0]
  // FNV-1a 64 位散列，避免长地址挤占退出时可用的交接空间。
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < address.length; index++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(address.charCodeAt(index))) * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

/** 检查浏览器报告的地址是否就是留下交接标记的页面。 */
function matchesSource(handoff, url) {
  if (!url) return false
  if (handoff.urlHash !== null) return fingerprintUrl(url) === handoff.urlHash
  return handoff.url !== null && url.split('#', 1)[0] === handoff.url.split('#', 1)[0]
}

/** 根据浏览器提供的导航信号，判断当前文档能否接收这次交接。 */
function canResume(browser, navigation, handoff) {
  const reload = navigation?.type === 'reload'
  // 缺少 pageswap 的旧版本也会在普通刷新时保存 false，只允许验证过的刷新迁移。
  if (handoff.navigated === false && (!reload || 'onpageswap' in browser)) return false
  // 接收页面的导航必须早于原文档离开。副本事后重走历史时会开始一次更晚的导航。
  const direct = handoff.releasedAt === null ? reload : browser.performance.timeOrigin < handoff.releasedAt
  const activation = browser.navigation?.activation
  if (handoff.entryId && activation) {
    if (direct && activation.from?.id === handoff.entryId) return true
    if (activation.entry?.id !== handoff.entryId) return false
    if (reload) return direct
    // 往返缓存未命中时，只有存在原历史条目的诊断信息才允许交接。
    return activation.navigationType === 'traverse' && Boolean(navigation?.notRestoredReasons)
  }
  if (!direct) return false
  const historyLength = browser.history?.length
  const knownSource = handoff.url !== null || handoff.urlHash !== null
  if (reload) {
    if (!knownSource) return handoff.historyLength === undefined
    return matchesSource(handoff, browser.location?.href) || (navigation.redirectCount > 0 &&
      Number.isSafeInteger(handoff.historyLength) && historyLength === handoff.historyLength)
  }
  if (navigation?.type !== 'navigate' || !(historyLength > 1)) return false
  const referrer = browser.document.referrer
  if (matchesSource(handoff, referrer)) return true
  // 精简来源策略只留下源地址，和缺失来源的情况一样需要用历史长度确认。
  const originOnly = browser.location && referrer === `${browser.location.origin}/`
  return (!referrer || originOnly) && Number.isSafeInteger(handoff.historyLength) &&
    historyLength === handoff.historyLength + 1
}

/**
 * 在页面离开时标记可交接的作用域，往返缓存中的旧文档回来时重新标记为使用中。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @param {{ id?: string, active?: string, released?: string, navigated?: boolean }} scope 共享的交接状态。
 */
function trackHandoff(browser, scope) {
  const supportsPageSwap = 'onpageswap' in browser

  /** 只更新属于当前作用域的标记。浏览器拒绝访问时按未交接处理。 */
  function changeMarker(previous, next) {
    if (!previous || !next) return false
    try {
      const storage = browser.sessionStorage
      if (storage.getItem(handoffKey) !== previous) return false
      storage.setItem(handoffKey, next)
      return true
    } catch {
      // 生命周期事件发生时，浏览器可能已限制存储访问。
      return false
    }
  }

  // pageswap 在跨文档导航时触发，Chrome 直接关闭标签页时只触发 pagehide。
  browser.addEventListener('pageswap', () => { scope.navigated = true })
  // 已复制出去的快照保留使用中状态。原页离开时才写入来源和离开方式。
  browser.addEventListener('pagehide', (event) => {
    const { id, active } = scope
    if (active?.trimEnd() !== `${id}:0`) return
    const leavingByNavigation = scope.navigated === true || event.persisted === true
    if (supportsPageSwap && !leavingByNavigation) return
    const releasedAt = browser.performance.timeOrigin + browser.performance.now()
    const url = browser.location?.href
    const handoff = {
      id,
      entryId: browser.navigation?.currentEntry?.id ?? null,
      urlHash: url ? fingerprintUrl(url) : null,
      releasedAt,
      navigated: leavingByNavigation ? true : null,
      historyLength: browser.history?.length ?? null,
    }
    const encoded = JSON.stringify(handoff)
    // 旧数据若只留下短标记的空间，保留最小的刷新交接信息。
    const released = (encoded.length > active.length ? `${id}:1` : encoded).padEnd(active.length)
    if (changeMarker(active, released)) scope.released = released
  })
  // 从往返缓存恢复时，文档重新成为活跃的持锁方。
  browser.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      changeMarker(scope.released, scope.active)
      scope.released = undefined
      scope.navigated = false
    }
  })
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
  if (!namespace) return recordKey
  try {
    return `${recordKey}:${encodeURIComponent(namespace)}`
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    // JSON 保留单独的 UTF-16 代理项。额外的冒号使后备编码和已有键不重叠。
    return `${recordKey}::${JSON.stringify(namespace)}`
  }
}

/**
 * 打开当前作用域下指定命名空间的分区记录。
 * @param {Window} browser 当前标签页的顶层窗口。
 * @param {Promise<string>} scopeOpening 共享的作用域认领结果。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 只操作当前分区的存储对象。
 */
async function open(browser, scopeOpening, namespace) {
  const id = await scopeOpening
  const storage = browser.sessionStorage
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
