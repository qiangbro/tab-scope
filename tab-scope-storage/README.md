# tab-scope-storage

基于 Web Locks 的标签页存储。Chrome 复制标签页时，新的作用域为空。刷新沿用原作用域。关闭后打开同一地址或用 Chrome 恢复已关闭的标签页，都会建立新作用域。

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

先异步认领作用域，之后的操作都是同步的。同一文档重复调用会得到同一个存储对象。键和值按字符串存取，缺失的键返回 `null`。对象可以用 JSON 编解码。需要 HTTPS 或 localhost 的安全上下文。Web Locks 不可用时，初始化会拒绝。

数据保存在一个独立的 `sessionStorage` 记录里。Chrome 可能克隆底层记录，库会在对应用开放 API 前丢弃副本。文档卸载时浏览器释放锁。普通刷新会短暂等待旧锁释放，Chrome 重建导航历史时也会检查是否来自同源页面。应用代码无需读写 URL。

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
