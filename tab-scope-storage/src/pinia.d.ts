import type { PiniaPlugin } from 'pinia'
import type { TabScopeStorage } from './index.js'

/** 创建 Pinia 插件，用标签页存储恢复并同步保存各 store 的状态。 */
export function createTabScopePiniaPlugin(storage: TabScopeStorage): PiniaPlugin
