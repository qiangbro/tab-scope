export interface TabScopeStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  clear(): void
}

export function openTabScopeStorage(): Promise<TabScopeStorage>
