import { openTabScopeStorage } from 'tab-scope-storage'
import { createStore } from 'zustand/vanilla'
import { persist } from 'zustand/middleware'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'
import { compareStorage, createStorages } from '../showcase-shared/storages.js'

/** 创建 Zustand 样本 store，由持久化中间件从 Tab Scope 恢复最新值。 */
async function openSampleStore() {
  const tabScopeStorage = await openTabScopeStorage()
  return createStore(persist(
    /** 为 Zustand 样本 store 提供空样本初始状态。 */
    () => ({ sample: null }),
    { name: 'showcase-sample', storage: createTabScopeZustandStorage(tabScopeStorage) },
  ))
}

const storages = createStorages({
  namespace: 'tab-scope-storage-showcase-zustand',
  tabScope: {
    /** 读取 Zustand store 中通过 Tab Scope 恢复的样本。 */
    async read() { return (await openSampleStore()).getState().sample },
    /** 更新 Zustand 样本，清空样本时也删除持久化记录。 */
    async write(sample) {
      const store = await openSampleStore()
      store.setState({ sample })
      if (sample === null) store.persist.clearStorage()
    },
  },
})

export async function compareStorages(change) {
  const results = await Promise.all(Object.entries(storages).map(async ([id, storage]) => {
    return [id, await compareStorage(storage, change)]
  }))
  return Object.fromEntries(results)
}
