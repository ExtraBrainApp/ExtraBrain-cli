import { parseArgs } from 'node:util'
import { build } from 'vite'

const { values } = parseArgs({ options: { 'out-dir': { type: 'string', default: 'dist' } } })

await build({
  configFile: false,
  logLevel: values['out-dir'] === 'dist' ? 'info' : 'warn',
  build: {
    target: 'node24',
    minify: false,
    emptyOutDir: true,
    lib: {
      entry: 'bin/extrabrain.ts',
      formats: ['cjs'],
      fileName: () => 'extrabrain.cjs'
    },
    outDir: values['out-dir'],
    rollupOptions: {
      external: [/^node:/]
    }
  }
})
