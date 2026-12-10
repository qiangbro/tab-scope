/**
 * 用标签页存储同步保存 Pinia store 的 JSON 状态，并按已声明的顶层字段恢复。
 * @param {import('./index.js').TabScopeStorage} storage 用于保存状态的标签页存储。
 * @returns {import('pinia').PiniaPlugin} 在 store 创建时安装的插件。
 */
export function createTabScopePiniaPlugin(storage) {
  return ({ store }) => {
    const key = `pinia:${store.$id}`
    const raw = storage.getItem(key)
    if (raw !== null) {
      let snapshot
      try {
        snapshot = JSON.parse(raw)
      } catch {
        // 损坏的快照按无记录处理，下次写入时覆盖。
      }
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        store.$patch((state) => {
          for (const field of Object.keys(state)) {
            if (field !== '__proto__' && Object.hasOwn(snapshot, field)) state[field] = snapshot[field]
          }
        })
      }
    }

    store.$subscribe((_mutation, state) => {
      storage.setItem(key, JSON.stringify(state))
    }, { detached: true, flush: 'sync' })
  }
}
