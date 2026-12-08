export function createTabScopeZustandStorage(storage) {
  return {
    getItem(name) {
      const raw = storage.getItem(`zustand:${name}`)
      return raw === null ? null : JSON.parse(raw)
    },
    setItem(name, value) {
      storage.setItem(`zustand:${name}`, JSON.stringify(value))
    },
    removeItem(name) {
      storage.removeItem(`zustand:${name}`)
    },
  }
}
