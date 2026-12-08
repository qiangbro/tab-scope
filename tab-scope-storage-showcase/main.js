import { openTabScopeStorage } from 'tab-scope-storage'

const key = 'showcase.sample'
const form = document.querySelector('#storage-form')
const input = document.querySelector('#sample')
const save = document.querySelector('#save')
const clear = document.querySelector('#clear')
const error = document.querySelector('#error')

function renderValue(selector, value) {
  const output = document.querySelector(selector)
  output.dataset.value = value ?? ''
  output.textContent = value ?? '空'
  output.toggleAttribute('data-empty', value === null)
}

function showError(cause) {
  error.textContent = cause.message
  error.hidden = false
}

try {
  const scoped = await openTabScopeStorage()
  const standard = sessionStorage

  function render() {
    renderValue('#tab-value', scoped.getItem(key))
    renderValue('#session-value', standard.getItem(key))
  }

  function update(operation) {
    try {
      operation(scoped)
      operation(standard)
      error.hidden = true
    } catch (cause) {
      showError(cause)
    }
    render()
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = input.value
    update((storage) => storage.setItem(key, value))
  })
  clear.addEventListener('click', () => {
    update((storage) => storage.removeItem(key))
    input.value = ''
  })

  render()
  input.disabled = save.disabled = clear.disabled = false
  document.body.dataset.ready = ''
} catch (cause) {
  showError(cause)
}
