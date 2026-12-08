import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { compareStorages } from './storages.js'

const draftStore = createStore(() => '')

const rows = [
  ['tabScope', 'Tab Scope + Zustand', '当前标签页'],
  ['session', 'sessionStorage', '同源标签页会话'],
  ['memory', '页面内存', '当前文档'],
  ['history', 'history.state', '当前历史条目'],
  ['url', 'URL Hash', '当前链接'],
  ['window', 'window.name', '当前窗口'],
  ['local', 'localStorage', '同源'],
  ['indexedDB', 'IndexedDB', '同源'],
  ['cache', 'Cache Storage', '同源'],
  ['opfs', 'OPFS', '同源'],
  ['sessionCookie', '会话 Cookie', '主机和路径 · 会话内'],
  ['persistentCookie', '持久 Cookie', '主机和路径 · 30 天'],
]

function App() {
  const draft = useStore(draftStore)
  const [results, setResults] = useState(null)
  const [busy, setBusy] = useState(true)

  const updateValues = useCallback(async (change) => {
    setBusy(true)
    try {
      setResults(await compareStorages(change))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    updateValues()
  }, [updateValues])

  function submitSample(event) {
    event.preventDefault()
    return updateValues(draft)
  }

  function clearSample() {
    draftStore.setState('', true)
    return updateValues(null)
  }

  return (
    <main data-ready={results === null ? undefined : ''}>
      <h1>标签页存储实验 · React + Zustand</h1>
      <form onSubmit={submitSample}>
        <fieldset disabled={busy} aria-label="样本操作">
          <label htmlFor="sample">测试内容</label>{' '}
          <input
            id="sample"
            value={draft}
            onChange={(event) => draftStore.setState(event.target.value, true)}
            required
            maxLength={80}
          />{' '}
          <button id="save" type="submit">写入全部</button>{' '}
          <button id="read" type="button" onClick={() => updateValues()}>重新读取</button>{' '}
          <button id="clear" type="button" onClick={clearSample}>清空样本</button>
        </fieldset>
      </form>

      <table aria-label="存储作用域对比">
        <thead>
          <tr><th scope="col">存储</th><th scope="col">作用域</th><th scope="col">当前值</th></tr>
        </thead>
        <tbody>
          {rows.map(([id, label, scope]) => (
            <tr key={id}>
              <th scope="row">{label}</th>
              <td>{scope}</td>
              <td><output data-storage={id} data-state={results?.[id].state}>{results?.[id].text}</output></td>
            </tr>
          ))}
        </tbody>
      </table>

      <p>写入样本后，复制或刷新标签页，也可以<a href="./" target="_blank" rel="noopener">打开新对照页</a>。回到原页点「重新读取」对比结果。</p>
    </main>
  )
}

createRoot(document.querySelector('#app')).render(<App />)
