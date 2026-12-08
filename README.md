# Tab Scope

- [tab-scope-storage](./tab-scope-storage) 提供标签页存储、TypeScript 类型，以及 Pinia 和 Zustand 适配器。
- [tab-scope-storage-showcase](./tab-scope-storage-showcase) 用同一条样本比较 12 项浏览器存储机制的作用域。

## 启动演示

演示使用浏览器默认控件和简单的表格样式。[index.html](./tab-scope-storage-showcase/index.html) 包含实验脚本，通过相对路径加载 Tab Scope 核心库。在仓库根目录启动静态服务器即可。

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

用 Chrome 打开 [标签页存储实验](http://127.0.0.1:8000/tab-scope-storage-showcase/)。写入样本后，从标签页的右键菜单选择「复制」。在复制页写入另一条样本，再回原页点「重新读取」。共享存储会显示新值，其余项仍显示原页的值。点「清空样本」会删除当前页能访问的各项实验样本，包括同源标签页共享的值。

## Chrome 对比结果

下表以写入样本后的标签页为起点。「新开」使用不带样本的原始地址，「恢复」使用 Chrome 的「重新打开关闭的标签页」。

| 存储 | 刷新 | 复制标签页 | 恢复关闭的标签页 | 同源新开 |
| --- | --- | --- | --- | --- |
| 页面内存 | 空 | 空 | 空 | 空 |
| `history.state` | 保留 | 复制 | 恢复 | 空 |
| URL Hash | 保留 | 随 URL 带入 | 随 URL 恢复 | 空 |
| `window.name` | 保留 | 空 | 空 | 空 |
| Tab Scope | 保留 | 空 | 空 | 空 |
| `sessionStorage` | 保留 | 复制 | 恢复 | 空 |
| `localStorage`、IndexedDB、Cache Storage、OPFS | 保留 | 共享 | 共享 | 共享 |
| 会话 Cookie、持久 Cookie | 保留 | 共享 | 共享 | 共享 |

- 打开带样本的完整 URL 时，URL Hash 会随链接带入。由原页通过 `window.open()` 打开且保留 opener 时，`sessionStorage` 也会复制初始值。
- 保持协议和主机相同，改用另一端口运行实验。两种 Cookie 仍可读到样本，同源存储会从空白开始。无痕窗口有独立的存储，打开原始地址时所有样本均为空。
- 使用同一个 Chrome 用户资料重启，且不恢复上次浏览会话。同源持久存储和持久 Cookie 仍保留，会话 Cookie 为空。实验中的持久 Cookie 有效期为 30 天。

## 自动化验证

自动化测试需要 Node.js 22.12+。运行 `npm ci` 后，`npm test` 会检查适配器、TypeScript 类型和生产构建，并用独立的 Chrome 实例访问静态服务器，验证上表及跨标签页改写、清空、换端口、隔离上下文和浏览器重启。测试默认查找 Chrome 的标准安装位置，也可以用 `CHROME_PATH` 指定可执行文件。

也可以用 `npm run dev` 启动 Vite，或用 `npm run build` 将打包产物输出到 `tab-scope-storage-showcase/dist/`。

[库的 API 与适配器用法](./tab-scope-storage/README.md)
