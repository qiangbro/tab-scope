import { fileURLToPath } from 'node:url'
import { testAdapterShowcase } from '../../showcase-shared/adapter-showcase.mjs'

testAdapterShowcase({
  root: fileURLToPath(new URL('..', import.meta.url)),
  name: 'Zustand',
  extraModules: ['/react-dom/client.js', '/zustand/esm/react.mjs'],
  snapshot: (sample) => ({ state: { sample }, version: 0 }),
  async submit(page) {
    await page.focus('#sample')
    await page.keyboard.press('Enter')
    await page.waitForSelector('#save:enabled')
  },
})
