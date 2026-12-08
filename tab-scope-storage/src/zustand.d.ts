import type { PersistStorage } from 'zustand/middleware'
import type { TabScopeStorage } from './index.js'

export function createTabScopeZustandStorage<S>(storage: TabScopeStorage): PersistStorage<S>
