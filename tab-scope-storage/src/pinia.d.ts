import type { PiniaPlugin } from 'pinia'
import type { TabScopeStorage } from './index.js'

export function createTabScopePiniaPlugin(storage: TabScopeStorage): PiniaPlugin
