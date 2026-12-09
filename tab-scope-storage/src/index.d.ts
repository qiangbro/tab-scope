export interface TabScopeStorageOptions {
  /** 命名空间名称。不同命名空间的数据互相隔离，各自保存在独立的 sessionStorage 记录中。 */
  namespace?: string
}

export interface TabScopeStorage {
  /** 当前作用域的键数量。 */
  readonly length: number
  /** 按从零开始的索引读取键名，超出范围时返回 null。 */
  key(index: number): string | null
  /** 读取指定键的字符串值，键不存在时返回 null。 */
  getItem(key: string): string | null
  /** 写入一个键值对。 */
  setItem(key: string, value: string): void
  /** 删除指定键及其值。 */
  removeItem(key: string): void
  /** 清空当前作用域内的键值，保留作用域 ID。 */
  clear(): void
}

/** 认领当前文档指定命名空间的标签页存储；同一文档内同一命名空间共享一次初始化。 */
export function openTabScopeStorage(options?: TabScopeStorageOptions): Promise<TabScopeStorage>
