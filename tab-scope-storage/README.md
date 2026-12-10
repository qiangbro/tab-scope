# tab-scope-storage

基于 `sessionStorage` 和 Web Locks API 的标签页存储。

## 与 sessionStorage 的差异

| 场景 | `sessionStorage` | tab-scope-storage |
| --- | --- | --- |
| 刷新、历史前进和后退 | 保留 | 旧锁可用就保留 |
| 复制标签页 | 复制数据 | 通常从空作用域开始 |
| Chrome 恢复已关闭的标签页 | 恢复 | 浏览器恢复了快照且旧锁可用就保留 |
| 同源新开（未带入快照） | 空 | 空 |

正常复制时，原页继续持锁，副本从空作用域开始。少见的例外是复制后立刻关闭原页，锁恰好在副本尝试取锁前释放，此时副本可以沿用快照。

通过原页 `window.open()` 打开的新页也可能带入 `sessionStorage` 副本，同样按快照中的 ID 尝试取锁。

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

先异步认领作用域，之后的操作都是同步的。对象可以用 JSON 编解码。需要支持 Web Locks 和 `crypto.randomUUID` 的安全上下文，例如 HTTPS 或 localhost。

顶层文档、同源 iframe 和同页多份模块共享一次认领及各命名空间的缓存。与顶层页面不同源的 iframe 初始化会被拒绝。

## 命名空间

早期实现把当前作用域的所有键保存在同一条 `{ id, entries }` 记录里：任意一个键 `setItem()` 都要 `JSON.stringify({ id, entries })` 重新序列化整条记录并写回，键越多、值越大，单次写入开销越大。`namespace` 的需求正来自这里：把不同模块的数据拆进各自的 `sessionStorage` 记录，每个分区独立序列化、独立写入，更新一个分区时不会重写其他分区的记录：

```js
const profile = await openTabScopeStorage({ namespace: 'profile' })
const battle = await openTabScopeStorage({ namespace: 'battle' })

profile.setItem('name', '新玩家')
battle.setItem('round', '3')
```

参数必须是对象。省略 `namespace` 或传入空字符串时使用默认分区，与旧版行为一致。同一标签页的所有命名空间共享同一个作用域 ID 和锁。每个命名空间内的多个键共用一条记录，高频写入的大体积数据可以放进独立命名空间。

启动认领作用域时，库会自动清理当前标签页里不属于当前作用域 ID 的遗留分区（例如复制标签页、旧作用域或损坏数据留下的记录）。取得旧锁后，各独立分区继续保留。应用自己的 `sessionStorage` 键不受影响。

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

`sessionStorage` 单独保存当前作用域 ID，默认分区损坏时仍可恢复同一 ID 下的其他分区。升级时可以从旧版标记或默认分区读取原有 ID。每个分区保存一条 `{ id, entries }` 记录，默认分区使用 `tab-scope-storage:v1`，其他分区在该键后追加编码后的命名空间。

页面初始化时，使用 `ifAvailable` 尝试获取独占锁 `tab-scope-storage:v1:<id>`。拿到锁就保留该 ID 的分区。缺少 ID 或锁已被占用时，生成新 ID 并取得新锁，再清理该标签页中旧 ID 的数据。两个恢复页带着同一个 ID 同时打开时，先拿到旧锁的页面保留快照，其余页面各自开始新的作用域。各自带着不同 ID 的页面可以同时恢复自己的数据。

锁回调返回一个持续挂起的 Promise，浏览器在文档卸载时释放这把锁。记录键和锁名中的 `v1` 表示内部格式版本。应用通过存储 API 读写数据。 [Web Locks 请求选项](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request)

`getItem()` 从内存中的 `Map` 同步读取。修改先写回当前分区在 `sessionStorage` 中的记录，写入成功后再更新内存数据。

## 异常情况

| 情况 | 行为 |
| --- | --- |
| `openTabScopeStorage()` 的参数不是对象，或 `namespace` 不是字符串 | 同步抛出 `TypeError`，不会写入任何记录。 |
| 分区记录损坏，例如 JSON 无法解析，或条目不是字符串键值对 | 忽略旧记录，按空分区处理，并在当前标签页写入新的空记录。 |
| 分区记录的作用域 ID 与当前作用域不符，例如复制标签页带入的副本 | 按空分区处理，并用当前作用域的 ID 覆盖该记录。 |
| 当前标签页存在其他作用域遗留的分区记录，例如复制标签页、旧作用域或损坏数据 | 初始化认领作用域后自动删除这些记录，只保留当前作用域 ID 的分区；应用自己的 `sessionStorage` 键不受影响。 |
| 浏览器没有恢复原有作用域 ID，或旧锁仍被其他页面占用 | 取得新 ID 的锁并创建空作用域。 |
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
