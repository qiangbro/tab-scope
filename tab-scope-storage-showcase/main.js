import { storages } from './storages.js'

const form = document.querySelector('#storage-form')
const controls = form.querySelector('fieldset')
const input = form.querySelector('#sample')
const outputs = [...document.querySelectorAll('output[data-storage]')]

async function updateValues(change) {
  controls.disabled = true
  await Promise.all(outputs.map(async (output) => {
    const storage = storages[output.dataset.storage]
    try {
      if (change !== undefined) await storage.write(change)
      const value = await storage.read()
      output.textContent = value ?? '空'
      output.dataset.state = value === null ? 'empty' : 'value'
    } catch (error) {
      output.textContent = error.message || '存储操作失败'
      output.dataset.state = 'error'
    }
  }))
  controls.disabled = false
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  updateValues(input.value)
})

document.querySelector('#clear').addEventListener('click', () => {
  input.value = ''
  updateValues(null)
})

document.querySelector('#read').addEventListener('click', () => updateValues())

await updateValues()
document.body.dataset.ready = ''
