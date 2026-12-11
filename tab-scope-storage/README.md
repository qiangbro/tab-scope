# tab-scope-storage

`tab-scope-storage` 为每个浏览器标签页提供独立存储，用 `sessionStorage` 保存数据以便刷新后读回，并通过 Web Locks API 确保同一份存储在同一时间只由一个标签页使用。复制时只要原页保持打开，副本就从空状态开始。

## 与 sessionStorage 的差异

| 场景 | `sessionStorage` | tab-scope-storage |
| --- | --- | --- |
| 刷新、历史前进和后退 | 保留 | 可读回原有数据 |
| 复制标签页 | 复制数据 | 原页保持打开时，副本从空状态开始 |
| Chrome 恢复已关闭的标签页 | 恢复 | 可读回原有数据 |
| 在新标签页直接打开同源地址 | 空 | 空 |

## 安装

从 npm 安装已发布版本。

```sh
npm install tab-scope-storage
```

要安装当前检出的源码，在仓库根目录打包。

```sh
npm pack --workspace tab-scope-storage
```

命令会在仓库根目录生成 `.tgz` 文件并输出文件名。在应用目录运行 `npm install <tarball-path>`，将 `<tarball-path>` 替换为该文件的实际路径。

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

顶层文档、同源 iframe 和同页多份模块共享当前作用域的认领结果及各命名空间的缓存。与顶层页面不同源的 iframe 初始化会被拒绝。

## 命名空间

用 `namespace` 把不同模块的数据放进各自的 `sessionStorage` 分区。每个分区独立序列化和写入，更新一个分区时只重写该分区的记录。

```js
const profile = await openTabScopeStorage({ namespace: 'profile' })
const battle = await openTabScopeStorage({ namespace: 'battle' })

profile.setItem('name', '新玩家')
battle.setItem('round', '3')
```

`options` 可以省略。传入时请使用 `{ namespace?: string }` 形式的对象，`namespace` 应为字符串。省略 `namespace` 或传入空字符串时使用默认分区。

同一标签页的所有命名空间共享同一个作用域 ID 和锁。每个命名空间内的多个键共用一条记录，高频写入的大体积数据可以放进独立命名空间。

启动认领作用域时，库会自动清理当前标签页里不属于当前作用域 ID 的遗留分区（例如复制标签页、旧作用域或损坏数据留下的记录）。取得旧锁后，各独立分区继续保留。应用自己的 `sessionStorage` 键不受影响。

## 清空原生会话存储

调用原生 `sessionStorage.clear()` 会清空当前标签页这份会话存储中的所有 Tab Scope 分区。同页已打开的实例从空状态继续使用。下一次写入沿用原有的锁，同步补回清空前的作用域 ID 并保存新数据。

```js
import { openTabScopeStorage } from 'tab-scope-storage'

const drafts = await openTabScopeStorage({ namespace: 'drafts' })
drafts.setItem('text', '旧草稿')

sessionStorage.clear()
drafts.getItem('text') // null

drafts.setItem('text', '新草稿') // 沿用原作用域 ID
```

同页写入后再刷新，可以读回新草稿。清空后直接刷新，页面会认领新 ID 并从空状态开始。

如果希望刷新后沿用原 ID，可以在清空原生存储后，先调用同页已有实例的 `clear()`。它会同步补回原 ID，分区从空状态开始。

```js
sessionStorage.clear()
drafts.clear()
location.reload()
```

## API

| 成员 | 说明 |
| --- | --- |
| `openTabScopeStorage(options?): Promise<TabScopeStorage>` | 认领指定命名空间的存储。同一作用域下，顶层文档及其同源 iframe 的同一命名空间共享初始化结果，包括失败。参见 [命名空间](#命名空间)。 |
| `length: number` | 当前作用域的键数量。 |
| `key(index): string \| null` | 按从零开始的索引读取键名，超出范围时返回 `null`。 |
| `getItem(key): string \| null` | 读取指定键的值，键不存在时返回 `null`。 |
| `setItem(key, value): void` | 保存键值。键和值经 `String()` 转换为字符串；写入失败会同步抛错。 |
| `removeItem(key): void` | 删除指定键；键不存在时不做写入。 |
| `clear(): void` | 清空当前命名空间的键值。作用域 ID 缺失时会补回原 ID。 |

## 核心原理

库用 `sessionStorage` 保存数据，并通过 Web Locks API 为每个作用域申请独占锁。同一时间只有一个页面可以持有这把锁，持有锁的页面才能使用对应的数据。

`v1` 是当前内部存储格式的版本标记。`sessionStorage` 用 `tab-scope-storage:scope-id:v1` 单独保存当前作用域 ID，默认分区损坏时仍可恢复同一 ID 下的其他分区。每个分区保存一条 `{ id, entries }` 记录，键由 `tab-scope-storage:partition:v1:` 和 JSON 编码的命名空间组成。使用此前存储格式的页面切换到当前版本后，从空状态开始。

页面初始化时，使用 `ifAvailable` 尝试获取独占锁 `tab-scope-storage:scope:v1:<id>`。拿到锁就保留该 ID 的分区。缺少 ID 或锁已被占用时，生成新 ID 并取得新锁，再清理该标签页中属于其他作用域的分区。

预渲染页面会等到激活后再读取 `sessionStorage`，以读取原页离开前保存的状态。由同源 iframe 发起的初始化也在顶层文档的环境中继续执行。

锁回调返回一个挂起的 Promise。页面持有认领到的锁，浏览器在文档卸载时释放锁。 [Web Locks 请求选项](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request)

每次访问都会核对 `sessionStorage` 中的作用域 ID。正常情况下，`getItem()` 从内存中的 `Map` 同步读取。ID 缺失或被更改时，库重新读取仍属于当前持锁作用域的分区数据，并在下次写入或调用 `clear()` 时同步补回 ID。原有存储实例可继续使用。修改写入 `sessionStorage` 成功后才会更新内存数据。

## 异常情况

| 情况 | 行为 |
| --- | --- |
| 分区记录损坏，例如 JSON 无法解析，或条目不是字符串键值对 | 忽略旧记录，按空分区处理，并在当前标签页写入新的空记录。 |
| 分区记录的作用域 ID 与当前作用域不符，例如复制标签页带入的副本 | 按空分区处理，并用当前作用域的 ID 覆盖该记录。 |
| 当前标签页存在其他作用域遗留的分区记录，例如复制标签页、旧作用域或损坏数据 | 初始化认领作用域后自动删除这些记录，只保留当前作用域 ID 的分区；应用自己的 `sessionStorage` 键不受影响。 |
| 复制后立即关闭原页，且旧锁在副本尝试取锁前释放 | 副本可以沿用原页的数据。通过 `window.open()` 打开的页面如果带入原页的 `sessionStorage` 副本，也适用这条规则。 |
| 一次恢复多个带有浏览历史的标签页，有些页面在恢复或前进、后退时同时尝试认领同一个作用域 ID | 先拿到旧锁的页面沿用自己的存储快照，尝试取锁时发现锁已被占用的页面从空状态开始。作用域 ID 不同的页面可以各自恢复。 |
| 浏览器没有恢复原有作用域 ID，或其他页面已接管原有数据且仍持有旧锁 | 取得新 ID 的锁并创建空作用域。 |
| 跨源 iframe、Web Locks 不可用、`sessionStorage` 访问被拒绝、锁请求报错或无法认领新锁 | `openTabScopeStorage()` 返回的 Promise 会拒绝。 |
| 初始化时无法写入新记录，例如存储配额已满 | 初始化抛出对应的写入错误。 |
| 初始化成功后写入失败，例如存储配额已满 | `setItem()`、`removeItem()` 或 `clear()` 会同步抛错。最近一次成功写入的数据仍可在正常刷新后读回。 |
| 调用原生 `sessionStorage.clear()` | 分区从空状态开始。见[清空原生会话存储](#清空原生会话存储)。 |
| 适配器读到损坏的状态 JSON，或 Zustand 记录缺少 `state` 等必要字段 | 将它视为无记录，下次写入时覆盖。 |

用 `try/catch` 捕获 `await openTabScopeStorage()` 和后续读写操作的错误。若浏览器限制导致初始化失败，解除限制后刷新顶层页面即可重试。

## Pinia

Pinia 适配器使用 Pinia `^3.0.4` 和 Vue `^3.5.47`。核心入口可以单独使用。

```js
import { createPinia } from 'pinia'
import { createTabScopePiniaPlugin } from 'tab-scope-storage/pinia'

const pinia = createPinia().use(createTabScopePiniaPlugin(tabScopeStorage))
app.use(pinia)
```

在首次创建 store 前安装插件。插件在状态变化时按 `$id` 同步保存整个 `$state`。恢复时逐个替换已声明的顶层字段，快照中缺少的字段沿用初始值。

### Pinia 用法规约

- Options Store 在 `state()` 中声明可写字段。Setup Store 用 `ref()` 或 `shallowRef()` 声明每个需要保存的顶层字段。更新 `shallowRef` 中的对象或数组时，给 `.value` 赋一个新值。
- 状态只存可用 JSON 原样往返的数据，包括有限数字、字符串、布尔值、`null`、普通对象和数组。日期可以先转成字符串。函数、类实例、嵌套 `ref` 和其他运行时对象应放在持久化状态之外。
- 把对象和数组当作可整体替换的数据。读取最新值时通过 `store` 或 ref 的 `.value` 访问。需要在多处使用同一份数据时，只保存一份，在其他位置通过 getter 或 ID 引用它。

## Zustand

Zustand 适配器使用 Zustand `^5.1.0`。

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
