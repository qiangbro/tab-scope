# Tab Scope

- [tab-scope-storage](./tab-scope-storage) 提供标签页存储、TypeScript 类型，以及 Pinia 和 Zustand 适配器。
- [tab-scope-storage-showcase](./tab-scope-storage-showcase) 将 Tab Scope 和原生 `sessionStorage` 并排展示。

## 启动演示

需要 Node.js 22.12+ 和 Chrome。在仓库根目录启动演示。

```sh
npm ci
npm run dev
```

用 Chrome 打开终端显示的本地地址。写入内容后，从 Chrome 标签页的右键菜单选择「复制」，对照两边的存储值。刷新原页和复制页可以分别检查各自的数据。关闭其中一页，再在新标签页输入原地址，可以检查关闭后的行为。

`npm test` 会检查适配器、TypeScript 类型和生产构建，并用独立的 Chrome 实例测试复制、刷新、关闭及恢复已关闭的标签页。测试默认查找 Chrome 的标准安装位置，也可以用 `CHROME_PATH` 指定可执行文件。`npm run build` 输出到 `tab-scope-storage-showcase/dist/`。

[库的 API 与适配器用法](./tab-scope-storage/README.md)
