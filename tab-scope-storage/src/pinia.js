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
        // 逐个替换已保存的顶层字段，避免深度合并复活已删除的嵌套键。
        store.$patch((current) => {
          for (const [name, value] of Object.entries(state)) {
            if (name !== '__proto__') current[name] = value
          }
        })
      }
    }

    // 同步保存最新状态，让紧接着的刷新也能恢复。
    store.$subscribe((_mutation, state) => {
      storage.setItem(key, JSON.stringify(state))
    }, { detached: true, flush: 'sync' })
  }
}
