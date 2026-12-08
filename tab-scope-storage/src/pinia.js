export function createTabScopePiniaPlugin(storage) {
  return ({ store }) => {
    const key = `pinia:${store.$id}`
    const raw = storage.getItem(key)
    if (raw !== null) {
      const state = JSON.parse(raw)
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        store.$patch(state)
      }
    }

    // 同步保存，保证修改后立即刷新也能恢复。
    store.$subscribe((_mutation, state) => {
      storage.setItem(key, JSON.stringify(state))
    }, { detached: true, flush: 'sync' })
  }
}
