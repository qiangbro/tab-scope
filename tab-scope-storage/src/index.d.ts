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

/** 认领当前文档的标签页存储，同一文档内的调用共享一次初始化。 */
export function openTabScopeStorage(): Promise<TabScopeStorage>
