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

## 命名空间

早期实现把当前作用域的所有键保存在同一条 `{ id, entries }` 记录里：任意一个键 `setItem()` 都要 `JSON.stringify({ id, entries })` 重新序列化整条记录并写回，键越多、值越大，单次写入开销越大。`namespace` 的需求正来自这里：把不同模块的数据拆进各自的 `sessionStorage` 记录，每个分区独立序列化、独立写入，更新一个分区时不会重写其他分区的记录：

```js
const profile = await openTabScopeStorage({ namespace: 'profile' })
const battle = await openTabScopeStorage({ namespace: 'battle' })

profile.setItem('name', '新玩家')
battle.setItem('round', '3')
```

参数必须是对象；省略或 `namespace` 为空字符串时使用默认分区，与旧版行为一致。同一文档内所有命名空间共享同一个作用域 ID 和锁，复制、刷新、恢复标签页时的作用域表现保持一致。分区粒度是命名空间：同一命名空间内的多个键仍共用一条记录，高频写入、大体积的数据应放进独立命名空间。

启动认领作用域时，库会自动清理当前标签页里不属于当前作用域 ID 的遗留分区（例如复制标签页、旧作用域或损坏数据留下的记录）；当前作用域内写入过的命名空间会一直保留到标签页关闭，应用自己的 `sessionStorage` 键不受影响。

## API

| 成员 | 说明 |
| --- | --- |
| `openTabScopeStorage(options?): Promise<TabScopeStorage>` | 认领当前文档指定命名空间的存储。参数必须是 `{ namespace?: string }` 对象；同一文档内同一命名空间共享一次初始化结果（包括失败），重复调用返回同一个存储对象。 |
| `length: number` | 当前作用域的键数量。 |
| `key(index): string \| null` | 按从零开始的索引读取键名，超出范围时返回 `null`。 |
| `getItem(key): string \| null` | 读取指定键的值，键不存在时返回 `null`。 |
| `setItem(key, value): void` | 保存键值。键和值经 `String()` 转换为字符串；写入失败会同步抛错。 |
| `removeItem(key): void` | 删除指定键；键不存在时不做写入。 |
| `clear(): void` | 清空当前作用域的键值，保留作用域 ID。 |

## 核心原理

`sessionStorage` 为每个命名空间保存一条 `{ id, entries }` 记录：默认分区的键是 `tab-scope-storage:v1`，命名空间 `name` 的键是 `tab-scope-storage:v1:<encodeURIComponent(name)>`。`id` 标识作用域，由所有分区共享，默认分区的记录同时充当作用域锚点；`entries` 保存该分区的键值。两个同源文档如果都尝试沿用同一个 ID，就会竞争同一把独占锁 `tab-scope-storage:v1:<id>`。Tab Scope 只在当前文档取得这把锁后才沿用旧记录。

记录键和锁名中的 `v1` 是格式版本。记录内容属于内部实现，请只通过本库 API 读写，不要直接操作 `sessionStorage` 中的记录。

### 选择作用域

记录能否沿用，只取决于当前文档能否取得旧记录 ID 对应的独占锁。命名空间不参与作用域判定：同一文档内所有分区共享一次认领结果。复制标签页时原文档仍在持锁，新文档取不到锁，改用新 ID；恢复已关闭的标签页时原文档已随标签页关闭释放锁，新文档拿到锁后沿用原 ID 和原来的数据。刷新、历史往返和恢复时，旧文档都可能稍后才释放锁，取锁允许等最多 350 毫秒。以下是[初始化源码](./src/index.js)。

```js
/**
 * 取得当前文档已认领的作用域 ID，所有命名空间共享这次认领。
 * @returns {Promise<string>} 当前文档可用的作用域 ID。
 */
function openScope() {
  return scopeOpening ??= claimScope()
}

/**
 * 尝试认领旧作用域，取锁失败时生成新的 ID 并写入空的默认记录。
 * @returns {Promise<string>} 当前文档认领到的作用域 ID。
 */
async function claimScope() {
  const browser = globalThis.window
  const locks = browser?.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const type = browser.performance.getEntriesByType('navigation')[0]?.type
  // 刷新、历史往返和恢复已关闭的标签页，旧文档都可能稍后才释放锁。
  const waitsForRelease = type === 'reload' || type === 'back_forward'
  const record = readRecord(storage.getItem(recordKey))
  let id
  if (record && await claim(locks, record.id, waitsForRelease)) {
    id = record.id
  } else {
    id = browser.crypto.randomUUID()
    if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
    storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
  }

  // 启动时顺带清理其他作用域留下的分区，避免 sessionStorage 累积过期记录。
  cleanRecords(storage, id)
  return id
}
```

`cleanRecords()` 扫描当前标签页内所有 `tab-scope-storage:v1` 记录，删除 ID 不匹配或无法解析的遗留分区；同一作用域内的分区原样保留：

```js
/** 删除当前标签页里其他作用域遗留的分区记录。 */
function cleanRecords(storage, id) {
  const stale = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key === null || (key !== recordKey && !key.startsWith(`${recordKey}:`))) continue
    const record = readRecord(storage.getItem(key))
    if (!record || record.id !== id) stale.push(key)
  }
  // 删除操作放在遍历之后，避免边遍历边修改集合。
  for (const key of stale) storage.removeItem(key)
}
```

认领完成后，按命名空间打开各自的记录。记录里的 ID 与当前作用域不符时按空分区处理，并立即用当前 ID 覆盖原记录；写入时也只重写当前分区的记录：

```js
/** 默认分区沿用 v1 记录键，命名空间分区追加编码后的名称。 */
function partitionKey(namespace) {
  return namespace ? `${recordKey}:${encodeURIComponent(namespace)}` : recordKey
}

/**
 * 打开当前作用域下指定命名空间的分区记录。
 * @param {string} namespace 命名空间名称，空字符串表示默认分区。
 * @returns {Promise<import('./index.js').TabScopeStorage>} 只操作当前分区的存储对象。
 */
async function open(namespace) {
  const id = await openScope()
  const storage = globalThis.window.sessionStorage
  const key = partitionKey(namespace)
  const record = readRecord(storage.getItem(key))
  if (record && record.id === id) return createStorage(storage, id, key, record.entries)

  // 分区记录缺失或来自复制标签页的旧作用域，按空分区处理并覆盖原记录。
  storage.setItem(key, JSON.stringify({ id, entries: [] }))
  return createStorage(storage, id, key, new Map())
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
| `openTabScopeStorage()` 的参数不是对象，或 `namespace` 不是字符串 | 同步抛出 `TypeError`，不会写入任何记录。 |
| 分区记录损坏，例如 JSON 无法解析 | 忽略旧记录，按空分区处理，并在当前标签页写入新的空记录。 |
| 分区记录的作用域 ID 与当前作用域不符，例如复制标签页带入的副本 | 按空分区处理，并用当前作用域的 ID 覆盖该记录。 |
| 当前标签页存在其他作用域遗留的分区记录，例如复制标签页、旧作用域或损坏数据 | 初始化认领作用域后自动删除这些记录，只保留当前作用域 ID 的分区；应用自己的 `sessionStorage` 键不受影响。 |
| 旧锁被其他文档持有，或刷新、历史往返、恢复时等待旧锁超过 350 毫秒 | 创建空作用域，并用新记录替换当前标签页的旧记录。刷新或历史往返时，初始化最多等待 350 毫秒才确定作用域。 |
| Web Locks 不可用、`sessionStorage` 访问被拒绝、锁请求报错或无法认领新锁 | `openTabScopeStorage()` 返回的 Promise 会拒绝。 |
| 初始化时无法写入新记录，例如存储配额已满 | 初始化抛出对应的写入错误。 |
| 初始化成功后写入失败，例如存储配额已满 | `setItem()`、`removeItem()` 或 `clear()` 会同步抛错。内存值保留最近一次成功写入的状态。 |
| 适配器读到的状态 JSON 损坏 | 忽略该状态，按无记录处理；下次写入时覆盖。 |

用 `try/catch` 捕获 `await openTabScopeStorage()` 和后续写入操作的错误。同一文档内同一命名空间会复用首次初始化的结果，包括失败。解除浏览器限制后，刷新页面即可重新初始化。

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
