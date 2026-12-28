/**
 * Historical git-install experiment, not a lifecycle hook in this checkout.
 * Keep its output separate from the tracked runtime snapshot in lib/.
 */
import { defineConfig } from 'tsdown'
import clientConfig from './tsdown.config.ts'

export default defineConfig([{
  name: 'dsh-plugin-subscriptions',
  entry: { index: 'src/index.ts' },
  outDir: 'dist/upstream',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
}, clientConfig])
