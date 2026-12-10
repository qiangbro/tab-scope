import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computed, createSSRApp, ref, shallowRef } from 'vue'
import { createPinia, defineStore } from 'pinia'
import { persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'

/** 创建内存存储，作为适配器测试的可控后端。 */
function memoryStorage() {
  const values = new Map()
  return {
    /** 从内存中读取指定键，键不存在时返回 null。 */
    getItem: (key) => values.get(key) ?? null,
    /** 在内存中写入指定键值。 */
    setItem: (key, value) => values.set(key, value),
    /** 从内存中删除指定键。 */
    removeItem: (key) => values.delete(key),
  }
}

/** 在独立的 Pinia 实例中打开指定 store。 */
function openPiniaStore(useStore, storage) {
  const pinia = createPinia().use(createTabScopePiniaPlugin(storage))
  createSSRApp({}).use(pinia)
  return useStore(pinia)
}

// 验证 Pinia 写入后立刻创建新实例也能恢复状态。
test('Pinia 立即持久化并在新实例中恢复状态', () => {
  const storage = memoryStorage()
  // 为 Pinia 测试计数器提供初始状态。
  const useCounter = defineStore('counter', { state: () => ({ count: 0 }) })
  /** 安装 Pinia 持久化插件，并实例化测试计数器。 */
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

// 验证 Pinia 恢复嵌套对象时保留已删除的键。
test('Pinia 恢复时不会复活已删除的嵌套字段', () => {
  const storage = memoryStorage()
  // 提供带初始快捷键的状态。
  const useSettings = defineStore('settings', {
    state: () => ({
      shortcuts: { first: 'A', second: 'B' },
      theme: { color: 'blue' },
    }),
  })

  /** 在独立的 Pinia 实例中打开设置。 */
  function openSettings() {
    const pinia = createPinia().use(createTabScopePiniaPlugin(storage))
    createSSRApp({}).use(pinia)
    return useSettings(pinia)
  }

  // 删除初始配置里的一个快捷键，并验证新实例读取到保存的状态。
  openSettings().$patch((state) => { delete state.shortcuts.first })
  const restored = openSettings()
  assert.deepEqual(restored.shortcuts, { second: 'B' })
  assert.deepEqual(restored.theme, { color: 'blue' })
})

test('Pinia 只恢复 store 已声明的顶层字段', () => {
  const storage = memoryStorage()
  const useSettings = defineStore('settings-shape', { state: () => ({ theme: 'blue', zoom: 1 }) })
  storage.setItem('pinia:settings-shape', '{"theme":"red","draft":"未声明"}')

  const restored = openPiniaStore(useSettings, storage)
  assert.deepEqual({ ...restored.$state }, { theme: 'red', zoom: 1 })
})

test('Pinia 恢复 Setup Store 的 ref 后仍能持久化嵌套变更', () => {
  const storage = memoryStorage()
  const useSettings = defineStore('setup-settings', () => {
    const settings = ref({ shortcuts: { first: 'A', second: 'B' } })
    const tabs = ref(['home', 'battle'])

    function configure(shortcut, openTabs) {
      delete settings.value.shortcuts.first
      settings.value.shortcuts.second = shortcut
      tabs.value.splice(0, tabs.value.length, ...openTabs)
    }

    return { settings, tabs, configure }
  })

  openPiniaStore(useSettings, storage).configure('C', ['home'])
  const restored = openPiniaStore(useSettings, storage)
  assert.deepEqual(restored.settings.shortcuts, { second: 'C' })
  assert.deepEqual(restored.tabs, ['home'])

  restored.configure('D', ['home', 'settings'])
  const reopened = openPiniaStore(useSettings, storage)
  assert.deepEqual(reopened.settings.shortcuts, { second: 'D' })
  assert.deepEqual(reopened.tabs, ['home', 'settings'])
})

test('Pinia 恢复 Setup Store 的 shallowRef 并更新计算属性', () => {
  const storage = memoryStorage()
  const useEditor = defineStore('shallow-editor', () => {
    const layout = shallowRef({ size: 12 })
    const size = computed(() => layout.value.size)
    return { layout, size }
  })

  openPiniaStore(useEditor, storage).layout = { size: 14 }
  const restored = openPiniaStore(useEditor, storage)
  assert.equal(restored.size, 14)
  restored.layout = { size: 18 }
  assert.equal(openPiniaStore(useEditor, storage).size, 18)
})

// 验证 Zustand 新实例能恢复持久化状态，且清空后回到初始状态。
test('Zustand 的 persist 恢复状态并支持清除', () => {
  const storage = createTabScopeZustandStorage(memoryStorage())
  /** 使用同一内存适配器创建独立的 Zustand 计数器。 */
  // 提供 Zustand 测试计数器的初始状态。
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

// 验证适配器遇到损坏的状态 JSON 时按无记录处理。
test('适配器忽略损坏的状态 JSON', () => {
  const piniaBackend = memoryStorage()
  piniaBackend.setItem('pinia:corrupted', '{损坏')
  const useCorrupted = defineStore('corrupted', { state: () => ({ count: 0 }) })
  const pinia = createPinia().use(createTabScopePiniaPlugin(piniaBackend))
  createSSRApp({}).use(pinia)
  assert.equal(useCorrupted(pinia).count, 0)

  const zustandBackend = memoryStorage()
  zustandBackend.setItem('zustand:corrupted', '{损坏')
  const storage = createTabScopeZustandStorage(zustandBackend)
  const counter = createStore(persist(() => ({ count: 0 }), {
    name: 'corrupted',
    storage,
  }))
  assert.equal(counter.getState().count, 0)
})

test('Zustand 忽略结构无效的快照并读取合法的 JSON 状态', () => {
  const backend = memoryStorage()
  const storage = createTabScopeZustandStorage(backend)
  backend.setItem('zustand:missing-state', '{"version":1,"data":{"count":7}}')
  backend.setItem('zustand:invalid-version', '{"state":{},"version":"1"}')
  backend.setItem('zustand:array', '[]')
  backend.setItem('zustand:null-state', '{"state":null}')
  backend.setItem('zustand:number-state', '{"state":0,"version":1}')
  assert.equal(storage.getItem('invalid-version'), null)
  assert.equal(storage.getItem('array'), null)
  assert.deepEqual(storage.getItem('null-state'), { state: null })
  assert.deepEqual(storage.getItem('number-state'), { state: 0, version: 1 })

  const counter = createStore(persist(() => ({ count: 0 }), {
    name: 'missing-state',
    storage,
    version: 2,
    migrate: (state) => ({ count: state.count }),
  }))
  assert.equal(counter.persist.hasHydrated(), true)
  assert.equal(counter.getState().count, 0)
})
