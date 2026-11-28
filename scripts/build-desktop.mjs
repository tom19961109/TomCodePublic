import { writeFile } from 'node:fs/promises'
import { commandCapabilities } from '../src/desktop/command-spec.ts'
import { build as bundle } from 'esbuild'
import { build as buildRenderer } from 'vite'

await Promise.all([
  bundle({
    entryPoints: { main: 'src/desktop/main.ts', preload: 'src/desktop/preload.ts' },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron'],
    minify: true,
    outExtension: { '.js': '.cjs' },
    outdir: 'dist',
  }),
  buildRenderer(),
])

await writeFile('dist/TomCode-Commands.json', JSON.stringify(commandCapabilities, null, 2) + '\n')
