# tab-scope-storage

基于 Web Locks 的标签页存储。刷新或恢复已关闭的标签页时沿用原作用域；复制标签页时新页从空作用域开始；关闭后重新打开同一地址则建立新作用域。

## 与 sessionStorage 的差异

| 场景 | `sessionStorage` | tab-scope-storage |
| --- | --- | --- |
| 刷新 | 保留 | 保留 |
| 复制标签页 | 复制数据 | 空 |
| 恢复已关闭的标签页 | 恢复 | 恢复 |
| 同源新开 | 空 | 空 |

通过原页 `window.open()` 打开且保留 opener 的新页会被 `sessionStorage` 复制初始值；tab-scope-storage 靠独占锁识别副本，新页始终从空作用域开始。

## 安装

```sh
npm install tab-scope-storage
```

包发布前，本仓库内的工程通过 npm workspaces 直接链接本地源码，运行一次 `npm ci` 即可。

## 基本用法

```js
import { openTabScopeStorage } from 'tab-scope-storage'

const tabScopeStorage = await openTabScopeStorage()

tabScopeStorage.setItem('name', '新玩家')
tabScopeStorage.getItem('name')
tabScopeStorage.length
tabScopeStorage.key(0)
tabScopeStorage.removeItem('name')
tabScopeStorage.clear()
```

先异步认领作用域，之后的操作都是同步的。对象可以用 JSON 编解码。需要 HTTPS 或 localhost 的安全上下文（依赖 Web Locks、`AbortSignal.timeout` 和 `crypto.randomUUID`）：Chrome 103+、Firefox 100+、Safari 16+；当前行为在 Chrome 实测通过。

## API

| 成员 | 说明 |
| --- | --- |
| `openTabScopeStorage(): Promise<TabScopeStorage>` | 认领当前文档的作用域。同一文档内共享一次初始化结果（包括失败），重复调用返回同一个存储对象。 |
| `length: number` | 当前作用域的键数量。 |
| `key(index): string \| null` | 按从零开始的索引读取键名，超出范围时返回 `null`。 |
| `getItem(key): string \| null` | 读取指定键的值，键不存在时返回 `null`。 |
| `setItem(key, value): void` | 保存键值。键和值经 `String()` 转换为字符串；写入失败会同步抛错。 |
| `removeItem(key): void` | 删除指定键；键不存在时不做写入。 |
| `clear(): void` | 清空当前作用域的键值，保留作用域 ID。 |

## 核心原理

`sessionStorage` 保存一条 `{ id, entries }` 记录，键是 `tab-scope-storage:v1`。`id` 标识作用域，`entries` 保存键值。两个同源文档如果都尝试沿用同一个 ID，就会竞争同一把独占锁 `tab-scope-storage:v1:<id>`。Tab Scope 只在当前文档取得这把锁后才沿用旧记录。

记录键和锁名中的 `v1` 是格式版本。记录内容属于内部实现，请只通过本库 API 读写，不要直接操作 `sessionStorage` 中的记录。

### 选择作用域

记录能否沿用，只取决于当前文档能否取得旧记录 ID 对应的独占锁。复制标签页时原文档仍在持锁，新文档取不到锁，改用新 ID；恢复已关闭的标签页时原文档已随标签页关闭释放锁，新文档拿到锁后沿用原 ID 和原来的数据。刷新、历史往返和恢复时，旧文档都可能稍后才释放锁，取锁允许等最多 350 毫秒。以下是[初始化源码](./src/index.js)。

```js
/**
 * 尝试认领旧记录，取锁失败时生成新的 ID 并写入空记录。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 当前文档可用的存储实例。
 */
async function open() {
  const browser = globalThis.window
  const locks = browser?.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const type = browser.performance.getEntriesByType('navigation')[0]?.type
  // 刷新、历史往返和恢复已关闭的标签页，旧文档都可能稍后才释放锁。
  const waitsForRelease = type === 'reload' || type === 'back_forward'
  const record = readRecord(storage.getItem(recordKey))
  if (record && await claim(locks, record.id, waitsForRelease)) {
    return createStorage(storage, record.id, record.entries)
  }

  const id = browser.crypto.randomUUID()
  if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
  storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
  return createStorage(storage, id, new Map())
}
```

### Web Locks 如何认领作用域

假设原页已经认领 ID `abc`，并持有独占锁 `tab-scope-storage:v1:abc`。

- **同源新页带入副本。** 通过带 opener 的 `window.open()` 打开的新页可能复制到 `abc` 和它的数据。新页用 `ifAvailable: true` 请求同名锁。原页仍持有它，所以锁回调收到 `null`。新页生成自己的 ID，并在自己的 `sessionStorage` 写入空记录。原页继续持有 `abc`。
- **原页刷新或历史往返。** 新文档从 `sessionStorage` 读到同一个 `abc`。它最多等 350 毫秒，让旧文档卸载并释放锁。拿到锁后，新文档沿用 `abc` 和原来的数据。超时则改用新 ID。
- **Chrome 恢复已关闭的标签页。** 原文档随标签页关闭而销毁，锁已释放。新文档读到 Chrome 恢复的同一份记录，取得锁后沿用 `abc` 和原来的数据，与 `sessionStorage` 的表现一致。若此时副本已抢先拿到锁，新文档取锁失败，改为建立空作用域。

`claim()` 的外层 Promise 通过 `resolve(lock !== null)` 告诉初始化流程是否拿到了锁。取得锁时，锁回调另返回一个始终挂起的 Promise，浏览器因此持续持锁，直到文档卸载。详见 [Web Locks 的请求选项和回调](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request)。

```js
/**
 * 申请作用域对应的独占锁。允许等旧文档释放锁，最多等待 350 毫秒。
 * @param {LockManager} locks 当前页面的 Web Locks 管理器。
 * @param {string} id 准备认领的作用域 ID。
 * @param {boolean} [waitsForRelease=false] 旧文档是否可能尚未释放锁。
 * @returns {Promise<boolean>} 取得锁时为 true。锁不可用或等待超时时为 false。
 */
function claim(locks, id, waitsForRelease = false) {
  const options = waitsForRelease ? { signal: AbortSignal.timeout(350) } : { ifAvailable: true }
  // 启动锁请求，并将认领结果交给初始化流程。
  return new Promise((resolve, reject) => {
    // 通知调用方是否取锁，并在成功后继续持锁。
    locks.request(`${recordKey}:${id}`, options, (lock) => {
      resolve(lock !== null)
      // 保持 Promise 挂起，锁由浏览器在文档卸载时释放。
      if (lock) return new Promise(() => {})
    }).catch((error) => {
      // 将等待超时视为认领失败，其余错误传给调用方。
      if (waitsForRelease && error === options.signal.reason) resolve(false)
      else reject(error)
    })
  })
}
```

认领成功后，`getItem()` 从内存中的 `Map` 同步读取。修改时先将更新后的记录写回 `sessionStorage`，写入成功后再替换内存数据。作用域识别和恢复在初始化时完成，应用只需调用存储 API。

## 异常情况

| 情况 | 行为 |
| --- | --- |
| 旧记录损坏，例如 JSON 无法解析 | 忽略旧记录，在当前标签页写入新的空作用域。 |
| 旧锁被其他文档持有，或刷新、历史往返、恢复时等待旧锁超过 350 毫秒 | 创建空作用域，并用新记录替换当前标签页的旧记录。刷新或历史往返时，初始化最多等待 350 毫秒才确定作用域。 |
| Web Locks 不可用、`sessionStorage` 访问被拒绝、锁请求报错或无法认领新锁 | `openTabScopeStorage()` 返回的 Promise 会拒绝。 |
| 初始化时无法写入新记录，例如存储配额已满 | 初始化抛出对应的写入错误。 |
| 初始化成功后写入失败，例如存储配额已满 | `setItem()`、`removeItem()` 或 `clear()` 会同步抛错。内存值保留最近一次成功写入的状态。 |
| 适配器读到的状态 JSON 损坏 | 忽略该状态，按无记录处理；下次写入时覆盖。 |

用 `try/catch` 捕获 `await openTabScopeStorage()` 和后续写入操作的错误。同一文档内会复用首次初始化的结果，包括失败。解除浏览器限制后，刷新页面即可重新初始化。

## Pinia

```js
import { createPinia } from 'pinia'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'

const pinia = createPinia().use(createTabScopePiniaPlugin(tabScopeStorage))
app.use(pinia)
```

安装插件后，每个 store 按 `$id` 保存 JSON 状态。应在首次创建 store 前安装插件。

## Zustand

```js
import { persist } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import { createTabScopeZustandStorage } from 'tab-scope-storage/zustand'

const counter = createStore(persist(
  (set) => ({
    count: 0,
    increment: () => set((state) => ({ count: state.count + 1 })),
  }),
  { name: 'counter', storage: createTabScopeZustandStorage(tabScopeStorage) },
))
```

两个适配器使用独立的 ESM 子路径，可以按需导入。三个入口都包含 TypeScript 声明。

## License

MIT
