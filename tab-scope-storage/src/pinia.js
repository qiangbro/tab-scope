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
        store.$patch((current) => {
          const fields = toRaw(store)
          const snapshots = new WeakMap()
          findSharedTargets(current, state, snapshots, fields)
          restoreState(current, state, snapshots, fields)
        })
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

/** 枚举快照字段以及相应的原始对象和响应式对象。 */
function* restoreFields(current, saved, storeFields) {
  const raw = toRaw(current)
  for (const [name, value] of Object.entries(saved)) {
    if (name === '__proto__') continue
    const exists = Object.hasOwn(raw, name)
    const original = exists ? raw[name] : undefined
    // Setup Store 暴露的响应式代理在底层 state 中可能已经变成原始对象。
    const field = exists && storeFields && Object.hasOwn(storeFields, name) ? storeFields[name] : original
    const previous = exists && !storeFields && !isRef(original) ? current[name] : field
    yield { name, value, original, field, previous }
  }
}

/** 比较从 JSON 解析出的两个容器是否包含相同快照内容。 */
function sameSnapshot(first, second) {
  return first === second || JSON.stringify(first) === JSON.stringify(second)
}

/** 在修改状态之前标记被多个不同快照引用的原始对象。 */
function findSharedTargets(current, saved, snapshots, storeFields) {
  const target = toRaw(current)
  const known = snapshots.get(target)
  if (known) {
    if (sameSnapshot(known.saved, saved)) return
    known.diverged = true
  } else {
    snapshots.set(target, { saved, diverged: false, restored: undefined })
  }

  if (!canRestoreInPlace(current, saved)) return
  for (const { value, original, previous } of restoreFields(current, saved, storeFields)) {
    if (!isRef(original) && isReactive(previous)) {
      findSharedTargets(previous, value, snapshots)
    }
  }
}

/**
 * 恢复 ref 的值和响应式容器的内容，并以快照为准删除嵌套字段。
 * @param {Record<string, any> | any[]} current 当前状态。
 * @param {Record<string, any> | any[]} saved 保存的 JSON 状态。
 * @param {WeakMap<object, { saved: unknown, diverged: boolean, restored?: object }>} snapshots 原始对象对应的快照。
 * @param {Record<string, any>} [storeFields] store 顶层的原始字段，保留未保存的默认值。
 */
function restoreState(current, saved, snapshots, storeFields) {
  const known = snapshots.get(toRaw(current))
  if (known?.restored && sameSnapshot(known.restored, saved)) return
  if (known) known.restored = saved

  // 遇到不允许写入或删除的字段时保留原值，让其他字段继续恢复。
  if (Array.isArray(current)) {
    Reflect.set(current, 'length', saved.length)
  } else if (!storeFields) {
    for (const name of Object.keys(current)) {
      if (!Object.hasOwn(saved, name)) Reflect.deleteProperty(current, name)
    }
  }

  for (const { name, value, original, field, previous } of restoreFields(current, saved, storeFields)) {
    if (isRef(original)) {
      if (!isReadonly(original)) original.value = value
      continue
    }

    const keepReference = isReactive(field)
    if (canRestoreInPlace(previous, value)) {
      const shared = snapshots.get(toRaw(previous))
      if (!shared?.diverged || (keepReference && (!shared.restored || sameSnapshot(shared.restored, value)))) {
        restoreState(previous, value, snapshots)
        continue
      }
      // 不同快照不能共享同一个对象。嵌套字段可独立替换，顶层的响应式引用优先保留。
      if (!storeFields) {
        Reflect.set(current, name, value)
        continue
      }
    }

    // Setup Store 直接持有的代理遇到不兼容的快照值时保留原值。
    if (!keepReference) Reflect.set(current, name, value)
  }
}
