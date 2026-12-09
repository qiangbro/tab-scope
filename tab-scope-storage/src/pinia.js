import { isReactive, isReadonly, isRef, toRaw } from 'vue'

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
        store.$patch((current) => restoreState(current, state, toRaw(store)))
      }
    }

    // 同步保存最新状态，让紧接着的刷新也能恢复。
    store.$subscribe((_mutation, state) => {
      storage.setItem(key, JSON.stringify(state))
    }, { detached: true, flush: 'sync' })
  }
}

/** 判断响应式字段能否原地接收同类 JSON 数据。 */
function canRestoreInPlace(current, saved) {
  if (!isReactive(current) || isReadonly(current) || !Object.isExtensible(current)) return false
  if (Array.isArray(current)) return Array.isArray(saved)
  return saved !== null && typeof saved === 'object' && !Array.isArray(saved) &&
    Object.prototype.toString.call(current) === '[object Object]'
}

/**
 * 恢复 ref 的值和响应式容器的内容，并以快照为准删除嵌套字段。
 * @param {Record<string, any> | any[]} current 当前状态。
 * @param {Record<string, any> | any[]} saved 保存的 JSON 状态。
 * @param {Record<string, any>} [storeFields] store 顶层的原始字段，保留未保存的默认值。
 */
function restoreState(current, saved, storeFields) {
  if (Array.isArray(current)) {
    current.length = saved.length
  } else if (!storeFields) {
    for (const name of Object.keys(current)) {
      if (!Object.hasOwn(saved, name)) delete current[name]
    }
  }

  const raw = toRaw(current)
  for (const [name, value] of Object.entries(saved)) {
    if (name === '__proto__') continue
    const exists = Object.hasOwn(raw, name)
    const original = exists ? raw[name] : undefined
    if (isRef(original)) {
      if (!isReadonly(original)) original.value = value
      continue
    }

    // Setup Store 暴露的响应式代理在底层 state 中可能已经变成原始对象。
    const field = exists && storeFields && Object.hasOwn(storeFields, name) ? storeFields[name] : original
    const previous = exists && !storeFields ? current[name] : field
    if (canRestoreInPlace(previous, value)) {
      restoreState(previous, value)
    } else if (!isReactive(field)) {
      // 普通槽位可以替换。Setup Store 直接持有的代理遇到不兼容的快照值时保留原值。
      current[name] = value
    }
  }
}
