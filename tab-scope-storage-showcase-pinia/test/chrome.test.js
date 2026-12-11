import { fileURLToPath } from 'node:url'
import { testAdapterShowcase } from '../../showcase-shared/adapter-showcase.mjs'

testAdapterShowcase({
  root: fileURLToPath(new URL('..', import.meta.url)),
  name: 'Pinia',
  snapshot: (sample) => ({ sample }),
})
