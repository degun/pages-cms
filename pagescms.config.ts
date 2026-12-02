import { defineConfig, definePlugin } from 'pagescms'

export default defineConfig({
  target: 'node',
  plugins: [
    // `type: color-picker` fields, carried over from the 2.x fork (used by bezhe and ujeza).
    definePlugin({
      id: 'color-picker',
      shared: new URL('./plugins/color-picker/shared.ts', import.meta.url),
      client: new URL('./plugins/color-picker/client.ts', import.meta.url),
    }),
  ],
})
