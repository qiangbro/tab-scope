/**
 * 创建 Pinia 插件，用标签页存储恢复并同步保存各 store 的状态。
 * @param {import('./index.js').TabScopeStorage} storage 用于保存状态的标签页存储。
 * @returns {import('pinia').PiniaPlugin} 在 store 创建时安装的插件。
 */
export function createTabScopePiniaPlugin(storage) {
  // 按 store ID 恢复状态，并订阅后续变更。
  return ({ store }) => {
    const key = `pinia:${store.$id}`
    const raw = storage.getItem(key)
    if (raw !== null) {
      let state
      try {
        state = JSON.parse(raw)
      } catch {
        // 损坏的状态按无记录处理，下次写入时覆盖。
        state = null
      }
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        store.$patch((current) => restoreState(current, state))
      }
    }

    // 同步保存最新状态，让紧接着的刷新也能恢复。
    store.$subscribe((_mutation, state) => {
      storage.setItem(key, JSON.stringify(state))
    }, { detached: true, flush: 'sync' })
  }
}

/** 判断值是否为可原地恢复的普通对象。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * 原地恢复同类可扩展对象和数组，保留 Setup Store 持有的响应式引用。
 * @param {Record<string, any> | any[]} current 当前状态。
 * @param {Record<string, any> | any[]} saved 保存的 JSON 状态。
 * @param {boolean} [removeMissing=false] 是否删除快照中没有的字段。顶层保留缺失字段的初始值。
 */
function restoreState(current, saved, removeMissing = false) {
  if (Array.isArray(current)) {
    current.length = saved.length
  } else if (removeMissing) {
    for (const name of Object.keys(current)) {
      if (!Object.hasOwn(saved, name)) delete current[name]
    }
  }

  for (const [name, value] of Object.entries(saved)) {
    if (name === '__proto__') continue
    const previous = Object.hasOwn(current, name) ? current[name] : undefined
    const matchingContainers = (Array.isArray(previous) && Array.isArray(value)) ||
      (isPlainObject(previous) && isPlainObject(value))
    if (matchingContainers && Object.isExtensible(previous)) {
      restoreState(previous, value, true)
    } else {
      current[name] = value
    }
  }
}
