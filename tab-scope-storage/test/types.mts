import { createPinia } from 'pinia'
import { persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import { openTabScopeStorage, type TabScopeStorage } from 'tab-scope-storage'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'

const storage: TabScopeStorage = await openTabScopeStorage()
const namespaced: TabScopeStorage = await openTabScopeStorage({ namespace: 'game' })
namespaced.setItem('name', '新玩家')
const length: number = storage.length
const key: string | null = storage.key(length)
if (key !== null) {
  const value: string | null = storage.getItem(key)
  storage.setItem(key, value ?? '')
  storage.removeItem(key)
}
storage.clear()

createPinia().use(createTabScopePiniaPlugin(storage))
type Counter = { count: number }
const counterStorage = createTabScopeZustandStorage<Counter>(storage)
const savedCount: number | undefined = counterStorage.getItem('counter')?.state.count
const writeResult: void = counterStorage.setItem('counter', { state: { count: 1 } })
const removeResult: void = counterStorage.removeItem('counter')
// 创建类型为 Counter 的测试初始状态。
createStore<Counter>()(persist(() => ({ count: 0 }), {
  name: 'counter',
  storage: counterStorage,
}))
