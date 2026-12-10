import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computed, createSSRApp, reactive, ref, shallowReactive, shallowRef, toRaw, watch } from 'vue'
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
      theme: Object.freeze({ color: 'blue' }),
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

test('Pinia 恢复 Setup Store 后仍能持久化响应式对象和数组的变更', () => {
  const storage = memoryStorage()
  const useSettings = defineStore('setup-settings', () => {
    const shortcuts = reactive({ first: 'A', second: 'B' })
    const settings = reactive({ shortcuts })
    const tabs = reactive(['home', 'battle'])

    /** 更新快捷键并替换已打开的标签。 */
    function configure(shortcut, openTabs) {
      delete shortcuts.first
      shortcuts.second = shortcut
      tabs.splice(0, tabs.length, ...openTabs)
    }

    return { settings, tabs, configure }
  })

  /** 在独立的 Pinia 实例中打开设置。 */
  function openSettings() {
    const pinia = createPinia().use(createTabScopePiniaPlugin(storage))
    createSSRApp({}).use(pinia)
    return useSettings(pinia)
  }

  openSettings().configure('C', ['home'])
  const restored = openSettings()
  assert.deepEqual(restored.settings.shortcuts, { second: 'C' })
  assert.deepEqual(restored.tabs, ['home'])
  assert.equal(restored.settings, restored.$state.settings)
  assert.equal(restored.tabs, restored.$state.tabs)

  restored.configure('D', ['home', 'settings'])
  const reopened = openSettings()
  assert.deepEqual(reopened.settings.shortcuts, { second: 'D' })
  assert.deepEqual(reopened.tabs, ['home', 'settings'])
})

for (const makeRef of [ref, shallowRef]) {
  test(`Pinia 恢复共享初始对象的 ${makeRef.name} 时保留各自的值并更新计算属性`, () => {
    const storage = memoryStorage()
    const defaults = { size: 12 }
    const useEditor = defineStore('editor', () => {
      const left = makeRef(defaults)
      const right = makeRef(defaults)
      const edits = ref(0)
      const label = computed(() => `${left.value.size}/${right.value.size}`)
      watch(label, () => {}, { immediate: true })

      /** 分别更换左右视图的设置。 */
      function resize() {
        left.value = { size: 14 }
        right.value = { size: 18 }
      }

      return { left, right, edits, label, resize }
    })

    openPiniaStore(useEditor, storage).resize()
    const restored = openPiniaStore(useEditor, storage)
    assert.equal(restored.label, '14/18')
    assert.equal(defaults.size, 12)
    restored.edits++
    assert.deepEqual(JSON.parse(storage.getItem('pinia:editor')), {
      left: { size: 14 }, right: { size: 18 }, edits: 1,
    })
  })
}

test('Pinia 恢复浅响应式对象的普通子字段后更新计算属性', () => {
  const storage = memoryStorage()
  const useEditor = defineStore('shallow-editor', () => {
    const layout = shallowReactive({ panel: { size: 12 } })
    const size = computed(() => layout.panel.size)
    watch(size, () => {}, { immediate: true })
    return { layout, size }
  })

  openPiniaStore(useEditor, storage).layout.panel = { size: 14 }
  const restored = openPiniaStore(useEditor, storage)
  assert.equal(restored.size, 14)
  assert.equal(toRaw(restored.layout), toRaw(restored.$state.layout))
})

test('Pinia 将共享默认对象的嵌套字段恢复为各自保存的值', () => {
  const storage = memoryStorage()
  const defaults = { size: 12 }
  const toolbarDefaults = { visible: true }
  const useEditor = defineStore('nested-editor', () => {
    const layout = reactive({
      left: { panel: defaults, toolbar: toolbarDefaults },
      right: { panel: defaults, toolbar: toolbarDefaults },
      edits: 0,
    })
    const linked = reactive({ layout, preview: layout })
    return { layout, linked }
  })

  const first = openPiniaStore(useEditor, storage)
  first.layout.left.panel = { size: 14 }
  first.layout.right.panel = { size: 18 }
  first.layout.left.toolbar = { visible: false }
  first.layout.right.toolbar = null
  const restored = openPiniaStore(useEditor, storage)
  assert.equal(restored.layout.left.panel.size, 14)
  assert.equal(restored.layout.right.panel.size, 18)
  assert.equal(defaults.size, 12)
  assert.deepEqual(restored.layout.left.toolbar, { visible: false })
  assert.equal(restored.layout.right.toolbar, null)
  assert.equal(toolbarDefaults.visible, true)
  assert.equal(restored.layout, restored.$state.layout)
  assert.equal(restored.linked.layout, restored.linked.preview)

  restored.layout.edits++
  const reopened = openPiniaStore(useEditor, storage)
  assert.equal(reopened.layout.left.panel.size, 14)
  assert.equal(reopened.layout.right.panel.size, 18)
  assert.equal(reopened.layout.edits, 1)
})

test('Pinia 恢复类实例后保留原型并持久化后续变更', () => {
  const storage = memoryStorage()
  class Preferences {
    zoom = 1
  }

  const usePreferences = defineStore('preferences', () => {
    const prefs = reactive(new Preferences())
    /** 编辑初始化时创建的响应式实例。 */
    function setZoom(zoom) { prefs.zoom = zoom }
    return { prefs, setZoom }
  })

  openPiniaStore(usePreferences, storage).setZoom(2)
  const restored = openPiniaStore(usePreferences, storage)
  assert.ok(restored.prefs instanceof Preferences)
  assert.equal(restored.prefs, restored.$state.prefs)
  assert.equal(restored.prefs.zoom, 2)
  restored.setZoom(3)
  assert.equal(openPiniaStore(usePreferences, storage).prefs.zoom, 3)

  storage.setItem('pinia:preferences', '{"prefs":[]}')
  const fallback = openPiniaStore(usePreferences, storage)
  assert.equal(fallback.prefs, fallback.$state.prefs)
  assert.equal(fallback.prefs.zoom, 1)
})

for (const [field, value] of [['scope', 'editor'], ['onChange', undefined]]) {
  test(`Pinia 恢复带只读字段 ${field} 的类实例后继续持久化`, () => {
    const storage = memoryStorage()
    class Preferences {
      zoom = 1

      constructor() {
        Object.defineProperty(this, field, { value, enumerable: true })
      }
    }

    const usePreferences = defineStore('immutable-preferences', () => ({
      prefs: reactive(new Preferences()),
    }))
    openPiniaStore(usePreferences, storage).prefs.zoom = 2
    const restored = openPiniaStore(usePreferences, storage)
    assert.ok(restored.prefs instanceof Preferences)
    assert.equal(restored.prefs, restored.$state.prefs)
    assert.equal(restored.prefs.zoom, 2)
    assert.ok(Object.hasOwn(restored.prefs, field))
    assert.equal(restored.prefs[field], value)

    restored.prefs.zoom = 3
    assert.equal(openPiniaStore(usePreferences, storage).prefs.zoom, 3)
  })
}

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
