import type { PersistStorage, StorageValue } from 'zustand/middleware'
import type { TabScopeStorage } from './index.js'

interface TabScopeZustandStorage<S> extends PersistStorage<S, void> {
  getItem(name: string): StorageValue<S> | null
}

/** 将标签页存储包装成 Zustand persist 使用的同步 JSON 状态存储。 */
export function createTabScopeZustandStorage<S>(storage: TabScopeStorage): TabScopeZustandStorage<S>
