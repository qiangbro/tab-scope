# Tab Scope

`tab-scope-storage` 为每个浏览器标签页提供独立存储，
用 `sessionStorage` 保存数据，用 Web Locks 为每个作用域加独占锁，确保同一份存储在同一时间只由一个标签页使用。
标签复制时只要原页保持打开，副本就从空状态开始。

例如，在多人联机小游戏里，页面刷新可以沿用原页的昵称、角色和webRTC席位信息，复制出来的标签页可以用另一个身份加入同一房间（而不至于把昵称、角色和webRTC席位信息都克隆一份）。

仓库包含 [`tab-scope-storage`](./tab-scope-storage) 库、Pinia 和 Zustand 适配器，一个quick-start，以及三个可以亲手对比刷新、复制和恢复行为的演示。

## Chrome 对比结果

以下结果来自本仓库[演示页](#原生-showcase)在 Chrome 的实测，以写入样本后的标签页为起点。「新开」使用不带样本的原始地址，「恢复」使用 Chrome 的「重新打开关闭的标签页」。

| 存储 | 刷新 | 复制标签页 | 恢复关闭的标签页 | 同源新开 |
| --- | --- | --- | --- | --- |
| Tab Scope | 保留 | 原页仍持锁时为空 | 旧锁可用时恢复 | 空 |
| `sessionStorage` | 保留 | 复制 | 恢复 | 空 |
| `history.state` | 保留 | 复制 | 恢复 | 空 |
| URL Hash | 保留 | 随 URL 带入 | 随 URL 恢复 | 空 |
| 页面内存 | 空 | 空 | 空 | 空 |
| `window.name` | 保留 | 空 | 空 | 空 |
| `localStorage`、IndexedDB、Cache Storage、OPFS | 保留 | 共享 | 共享 | 共享 |
| 会话 Cookie、持久 Cookie | 保留 | 共享 | 共享 | 共享 |

- 打开带样本的完整 URL 时，URL Hash 会随链接带入。由原页通过 `window.open()` 打开且保留 opener 时，`sessionStorage` 也会复制初始值。
- 保持协议和主机相同，改用另一端口运行实验。两种 Cookie 仍可读到样本，同源存储会从空白开始。无痕窗口有独立的存储，打开原始地址时所有样本均为空。
- 使用同一个 Chrome 用户资料重启，且不恢复上次浏览会话。同源持久存储和持久 Cookie 仍保留，会话 Cookie 为空。实验中的持久 Cookie 有效期为 30 天。

## 快速上手

[读写示例](./tab-scope-storage-quickstart/index.html) 是一个 HTML 文件，通过 `openTabScopeStorage({ namespace })` 打开默认或指定命名空间的存储，再用 `setItem()` 和 `getItem()` 读写。在仓库根目录启动静态服务器：

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Windows 上一般用 `python` 代替 `python3`。用 Chrome 打开 [快速上手](http://127.0.0.1:8000/tab-scope-storage-quickstart/)。输入内容后点「写入」，再点「读取」查看结果。在「命名空间」输入任意名称即可读写独立分区（留空为默认分区），各分区数据互不影响；也可以刷新同一标签页后再读取。

## 核心原理

Tab Scope 用 `sessionStorage` 保存作用域 ID 和分区数据。顶层页面与同源 iframe 共享一次认领。任一文档打开时都会尝试获取旧 ID 的独占锁，成功就沿用数据，锁被占用或没有旧 ID 就创建空作用域。

正常复制时，原页继续持锁，副本从空作用域开始。少见的例外是复制后立刻关闭原页，锁恰好在副本尝试取锁前释放，此时副本可以沿用快照。恢复已关闭的标签页以及浏览历史前进和后退也遵循同一规则。多个恢复页的 ID 相同时只有抢到旧锁的页面沿用快照，各自拥有不同 ID 时可以同时恢复。 [作用域认领流程](./tab-scope-storage/README.md#核心原理)

清空原生 `sessionStorage` 后，同页已有实例从空状态继续使用，下次写入沿用原作用域 ID。 [清空会话存储示例](./tab-scope-storage/README.md#清空原生会话存储)

## Showcase

- [tab-scope-storage](./tab-scope-storage) 提供标签页存储、TypeScript 类型，以及 Pinia 和 Zustand 适配器。
- [原生 Showcase](./tab-scope-storage-showcase) 用同一条样本比较 12 项浏览器存储机制的作用域。
- [Pinia Showcase](./tab-scope-storage-showcase-pinia) 用 Vue `v-model` 绑定输入草稿，提交后由 Pinia 插件持久化 Tab Scope 样本。
- [Zustand Showcase](./tab-scope-storage-showcase-zustand) 用 React 受控输入和 Zustand 的 `useStore` 同步草稿，提交后通过 `persist` 和 Tab Scope 适配器持久化样本。

三个 Showcase 各自包含页面、存储对比代码和 Chrome 测试，并为同源共享存储使用独立的样本键。IndexedDB 打开超过一秒时，相应行会提示超时，其他存储仍可操作。它们都使用仓库内的 `tab-scope-storage` 源码。原生页直接导入源码，Pinia 和 Zustand 通过 `file:../tab-scope-storage` 引用本地库。

## 原生 Showcase

用同一个静态服务器在 Chrome 打开 [标签页存储实验](http://127.0.0.1:8000/tab-scope-storage-showcase/)。写入样本后，从标签页的右键菜单选择「复制」。在复制页写入另一条样本，再回原页点「重新读取」。共享存储会显示新值，其余项仍显示原页的值。点「清空样本」会删除当前页能访问的各项实验样本，包括同源标签页共享的值。

## Pinia 和 Zustand Showcase

两个工程各有独立的依赖、入口和构建产物，均提供与原生页相同的 12 项对比。

在仓库根目录运行一次 `npm ci`。分别在终端启动需要的工程，再用 Chrome 打开各自打印的地址。

| 工程 | 开发 | 构建 | 测试 |
| --- | --- | --- | --- |
| [Pinia](./tab-scope-storage-showcase-pinia) | `npm run dev:pinia` | `npm run build -w tab-scope-storage-showcase-pinia` | `npm test -w tab-scope-storage-showcase-pinia` |
| [Zustand](./tab-scope-storage-showcase-zustand) | `npm run dev:zustand` | `npm run build -w tab-scope-storage-showcase-zustand` | `npm test -w tab-scope-storage-showcase-zustand` |

构建产物位于各自工程下的 `dist/`，可用静态服务器访问。

## 自动化验证

自动化测试需要 Node.js 22.12+。运行 `npm ci` 后，`npm test` 会检查适配器、TypeScript 类型和生产构建。Chrome 测试会验证原生页的作用域对比，以及 Pinia 和 Zustand 页通过各自适配器写入、刷新恢复、复制隔离与清空。测试自动查找本机安装的 Chrome（Linux 默认 `/usr/bin/google-chrome`），也可以用 `CHROME_PATH` 指定可执行文件。

用 `npm run dev` 可以通过 Vite 启动原生页，`npm test -w tab-scope-storage-showcase` 可单独运行原生页测试。根目录的 `npm run build` 会构建三个 Showcase。

[库的 API 与适配器用法](./tab-scope-storage/README.md)

## License

[MIT](./LICENSE)
