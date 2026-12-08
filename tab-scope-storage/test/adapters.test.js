import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSSRApp } from 'vue'
import { createPinia, defineStore } from 'pinia'
import { persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'

function memoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
}

test('Pinia 立即持久化并在新实例中恢复状态', () => {
  const storage = memoryStorage()
  const useCounter = defineStore('counter', { state: () => ({ count: 0 }) })
  function newCounter() {
    const pinia = createPinia().use(createTabScopePiniaPlugin(storage))
    createSSRApp({}).use(pinia)
    return useCounter(pinia)
  }

  const first = newCounter()
  first.count = 4
  assert.equal(newCounter().count, 4)
  first.$patch({ count: 8 })
  assert.equal(newCounter().count, 8)
})

test('Zustand 的 persist 恢复状态并支持清除', () => {
  const storage = createTabScopeZustandStorage(memoryStorage())
  const newCounter = () => createStore(persist(() => ({ count: 0 }), {
    name: 'counter',
    storage,
  }))

  const first = newCounter()
  first.setState({ count: 7 })
  assert.equal(newCounter().getState().count, 7)
  first.persist.clearStorage()
  assert.equal(newCounter().getState().count, 0)
})
