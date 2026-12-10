# tab-scope-storage

基于 Web Locks 的标签页存储。正常刷新沿用原作用域，复制标签页时新页从空作用域开始。Chrome 恢复已关闭的标签页时，如果浏览器无法确认原标签页身份，会创建空作用域。

## 与 sessionStorage 的差异

| 场景 | `sessionStorage` | tab-scope-storage |
| --- | --- | --- |
| 刷新 | 保留 | 保留 |
| 复制标签页 | 复制数据 | 空 |
| Chrome 恢复已关闭的标签页 | 恢复 | 空 |
| 同源新开 | 空 | 空 |

通过原页 `window.open()` 打开的新页可能带入 `sessionStorage` 副本。Tab Scope 结合交接标记、导航信息和独占锁来建立新作用域。

## 安装

```sh
npm install tab-scope-storage
```

仓库内的三个 Showcase 直接使用本地源码。在仓库根目录运行 `npm ci` 即可安装演示所需的依赖。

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

顶层文档、同源 iframe 和同页多份模块共享一次认领及各命名空间的缓存。与顶层页面不同源的 iframe 初始化会被拒绝。如果应用会移除所有调用本库的 iframe，可以在顶层文档也调用一次 `openTabScopeStorage()`，确保顶层文档离开时能写入交接标记。

## 命名空间

早期实现把当前作用域的所有键保存在同一条 `{ id, entries }` 记录里：任意一个键 `setItem()` 都要 `JSON.stringify({ id, entries })` 重新序列化整条记录并写回，键越多、值越大，单次写入开销越大。`namespace` 的需求正来自这里：把不同模块的数据拆进各自的 `sessionStorage` 记录，每个分区独立序列化、独立写入，更新一个分区时不会重写其他分区的记录：

```js
const profile = await openTabScopeStorage({ namespace: 'profile' })
const battle = await openTabScopeStorage({ namespace: 'battle' })

profile.setItem('name', '新玩家')
battle.setItem('round', '3')
```

参数必须是对象。省略 `namespace` 或传入空字符串时使用默认分区，与旧版行为一致。同一标签页的所有命名空间共享同一个作用域 ID 和锁。每个命名空间内的多个键共用一条记录，高频写入的大体积数据可以放进独立命名空间。

启动认领作用域时，库会自动清理当前标签页里不属于当前作用域 ID 的遗留分区（例如复制标签页、旧作用域或损坏数据留下的记录）。能确认同一作用域时，各独立分区继续保留。应用自己的 `sessionStorage` 键不受影响。

## API

| 成员 | 说明 |
| --- | --- |
| `openTabScopeStorage(options?): Promise<TabScopeStorage>` | 认领指定命名空间的存储。参数必须是 `{ namespace?: string }` 对象。顶层文档及其同源 iframe 的同一命名空间共享初始化结果，包括失败。 |
| `length: number` | 当前作用域的键数量。 |
| `key(index): string \| null` | 按从零开始的索引读取键名，超出范围时返回 `null`。 |
| `getItem(key): string \| null` | 读取指定键的值，键不存在时返回 `null`。 |
| `setItem(key, value): void` | 保存键值。键和值经 `String()` 转换为字符串；写入失败会同步抛错。 |
| `removeItem(key): void` | 删除指定键；键不存在时不做写入。 |
| `clear(): void` | 清空当前作用域的键值，保留作用域 ID。 |

## 核心原理

`sessionStorage` 为每个命名空间保存一条 `{ id, entries }` 记录。默认分区的键是 `tab-scope-storage:v1`，其他分区会在该前缀后追加编码后的命名空间。交接标记单独保存作用域 ID，因此默认分区损坏时，已确认同一作用域的其他分区仍可恢复。两个同源文档尝试沿用同一个 ID 时，会竞争同一把独占锁 `tab-scope-storage:v1:<id>`。

记录键和锁名中的 `v1` 是格式版本。记录内容属于内部实现，请只通过本库 API 读写，不要直接操作 `sessionStorage` 中的记录。

### 选择作用域

顶层文档持锁时，`tab-scope-storage:handoff:v1` 保存使用中标记，并预留交接空间。离开时用该空间记录历史条目、来源 URL 的固定长度指纹和离开时间。接收方先比较来源和导航开始时间，再申请旧锁。副本复制已有历史时，后来重走历史的导航会晚于原有交接。等锁期间再次刷新时，等待中的文档也能写入本次刷新所需的交接记录。 [页面切换事件](https://developer.mozilla.org/en-US/docs/Web/API/Window/pageswap_event) · [导航时间基准](https://developer.mozilla.org/en-US/docs/Web/API/Performance/timeOrigin)

普通刷新可迁移没有交接标记的早期记录，以及只保存了释放状态的旧版标记。缺少 `pageswap` 时，升级后的普通刷新仍可在来源匹配时迁移旧版标记。缺少 Navigation Activation 时，会根据来源 URL 指纹和历史记录长度判断交接，长地址和同源重定向也在此范围内。浏览器信号不足时会创建空作用域，例如 Chrome 直接恢复已关闭的标签页。

```js
async function claimScope(browser, scope) {
  const locks = browser.navigator.locks
  if (!locks) throw new Error('Tab Scope 需要支持 Web Locks 的安全上下文（HTTPS 或 localhost）。')

  const storage = browser.sessionStorage
  const navigation = browser.performance.getEntriesByType('navigation')[0]
  const marker = storage.getItem(handoffKey)
  const handoff = readHandoff(marker)
  let previousId
  if (handoff && canResume(browser, navigation, handoff)) previousId = handoff.id
  // 没有交接标记的早期版本仍可在普通刷新时迁移。
  if (marker === null && navigation?.type === 'reload') previousId = readRecord(storage.getItem(recordKey))?.id

  let id
  if (previousId !== undefined) {
    // 先消费交接标记，避免等待取锁期间的副本再次使用它。
    markActive(storage, previousId, scope)
    if (await claim(locks, previousId, true)) id = previousId
  }
  if (id === undefined) {
    id = browser.crypto.randomUUID()
    if (!await claim(locks, id)) throw new Error('无法认领新的 Tab Scope。')
    storage.setItem(recordKey, JSON.stringify({ id, entries: [] }))
    markActive(storage, id, scope)
  }

  // 启动时顺带清理其他作用域留下的分区，避免 sessionStorage 累积过期记录。
  cleanRecords(storage, id)
  return id
}

function canResume(browser, navigation, handoff) {
  const reload = navigation?.type === 'reload'
  // 缺少 pageswap 的旧版本也会在普通刷新时保存 false，只允许验证过的刷新迁移。
  if (handoff.navigated === false && (!reload || 'onpageswap' in browser)) return false
  // 接收页面的导航必须早于原文档离开。副本事后重走历史时会开始一次更晚的导航。
  const direct = handoff.releasedAt === null ? reload : browser.performance.timeOrigin < handoff.releasedAt
  const activation = browser.navigation?.activation
  if (handoff.entryId && activation) {
    if (direct && activation.from?.id === handoff.entryId) return true
    if (activation.entry?.id !== handoff.entryId) return false
    if (reload) return direct
    // 往返缓存未命中时，只有存在原历史条目的诊断信息才允许交接。
    return activation.navigationType === 'traverse' && Boolean(navigation?.notRestoredReasons)
  }
  if (!direct) return false
  const historyLength = browser.history?.length
  const knownSource = handoff.url !== null || handoff.urlHash !== null
  if (reload) {
    if (!knownSource) return handoff.historyLength === undefined
    return matchesSource(handoff, browser.location?.href) || (navigation.redirectCount > 0 &&
      Number.isSafeInteger(handoff.historyLength) && historyLength === handoff.historyLength)
  }
  if (navigation?.type !== 'navigate' || !(historyLength > 1)) return false
  const referrer = browser.document.referrer
  if (matchesSource(handoff, referrer)) return true
  // 精简来源策略只留下源地址，和缺失来源的情况一样需要用历史长度确认。
  const originOnly = browser.location && referrer === `${browser.location.origin}/`
  return (!referrer || originOnly) && Number.isSafeInteger(handoff.historyLength) &&
    historyLength === handoff.historyLength + 1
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
async function open(browser, scopeOpening, namespace) {
  const id = await scopeOpening
  const storage = browser.sessionStorage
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

- **复制或新开页面时带入副本。** 副本里的 `abc` 若仍标记为使用中，新页就生成自己的 ID。浏览器完整复制会话数据时，交接检查仍会要求当前文档提供连续性证据。
- **原页刷新或历史往返。** 新文档确认能接收 `abc` 后，最多等待 350 毫秒让旧文档释放锁。拿到锁后沿用原数据，超时则改用新的 ID。
- **Chrome 恢复已关闭的标签页。** 浏览器在恢复页与其副本中暴露相同的历史条目时，库为两个页面分别创建新作用域。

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
| 分区记录损坏，例如 JSON 无法解析，或条目不是字符串键值对 | 忽略旧记录，按空分区处理，并在当前标签页写入新的空记录。 |
| 分区记录的作用域 ID 与当前作用域不符，例如复制标签页带入的副本 | 按空分区处理，并用当前作用域的 ID 覆盖该记录。 |
| 当前标签页存在其他作用域遗留的分区记录，例如复制标签页、旧作用域或损坏数据 | 初始化认领作用域后自动删除这些记录，只保留当前作用域 ID 的分区；应用自己的 `sessionStorage` 键不受影响。 |
| 原页退出时没有写入交接标记，或浏览器没有恢复该标记 | 创建空作用域。浏览器崩溃、移动端强制退出，或者所有调用本库的 iframe 被移除且顶层文档从未调用本库时，都可能出现这种情况。 |
| Chrome 恢复已关闭的标签页，或从未初始化本库的中间页返回且浏览器无法确认连续性 | 创建空作用域。需要在多个页面之间保留数据的应用可以在每一页初始化本库。 |
| 已确认交接，但等待旧锁超过 350 毫秒 | 创建空作用域，并用新记录替换当前标签页的旧记录。 |
| 跨源 iframe、Web Locks 不可用、`sessionStorage` 访问被拒绝、锁请求报错或无法认领新锁 | `openTabScopeStorage()` 返回的 Promise 会拒绝。 |
| 初始化时无法写入新记录，例如存储配额已满 | 初始化抛出对应的写入错误。 |
| 初始化成功后写入失败，例如存储配额已满 | `setItem()`、`removeItem()` 或 `clear()` 会同步抛错。最近一次成功写入的数据仍可在正常刷新后读回。 |
| 适配器读到损坏的状态 JSON，或 Zustand 记录缺少 `state` 等必要字段 | 将它视为无记录，下次写入时覆盖。 |

用 `try/catch` 捕获 `await openTabScopeStorage()` 和后续写入操作的错误。顶层文档及其同源 iframe 共享首次初始化的结果，包括失败。解除浏览器限制后，刷新顶层页面即可重新初始化。

## Pinia

Pinia 适配器支持 Pinia 2.2+、3.x 和 4.0.2+ 的 4.x 版本，依赖 Vue 3.3+。核心入口可以单独使用。

```js
import { createPinia } from 'pinia'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'

const pinia = createPinia().use(createTabScopePiniaPlugin(tabScopeStorage))
app.use(pinia)
```

安装插件后，每个 store 按 `$id` 保存 JSON 状态。恢复时会对各个 `ref` 或 `shallowRef` 独立赋值。类型兼容的 Setup Store 顶层响应式容器会保留原引用。共享默认对象的可替换嵌套字段会分别恢复各自的值，只读或不可删除的字段保留初始值。快照里缺少的顶层字段也沿用初始值。应在首次创建 store 前安装插件。

## Zustand

Zustand 适配器支持 Zustand 4.3+ 的 4.x 版本和 5.x。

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
