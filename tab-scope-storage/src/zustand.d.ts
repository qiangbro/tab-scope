import type { PersistStorage } from 'zustand/middleware'
import type { TabScopeStorage } from './index.js'

/** 将标签页存储包装成 Zustand persist 使用的 JSON 状态存储。 */
export function createTabScopeZustandStorage<S>(storage: TabScopeStorage): PersistStorage<S>
