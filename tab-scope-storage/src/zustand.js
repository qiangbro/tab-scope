/**
 * 将标签页存储包装成 Zustand persist 使用的 JSON 状态存储。
 * @template S
 * @param {import('./index.js').TabScopeStorage} storage 用于读写状态的标签页存储。
 * @returns {import('zustand/middleware').PersistStorage<S>} Zustand 的持久化存储适配器。
 */
export function createTabScopeZustandStorage(storage) {
  return {
    /** 读取指定 store 的状态记录并解析 JSON，记录不存在时返回 null。 */
    getItem(name) {
      const raw = storage.getItem(`zustand:${name}`)
      return raw === null ? null : JSON.parse(raw)
    },
    /** 将 Zustand 的完整持久化记录序列化后保存。 */
    setItem(name, value) {
      storage.setItem(`zustand:${name}`, JSON.stringify(value))
    },
    /** 删除指定 store 的持久化记录。 */
    removeItem(name) {
      storage.removeItem(`zustand:${name}`)
    },
  }
}
