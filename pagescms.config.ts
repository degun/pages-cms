import { defineConfig, definePlugin } from 'pagescms'

export default defineConfig({
  target: 'node',
  plugins: [
    definePlugin({
      id: 'color-picker',
      shared: new URL('./plugins/color-picker/shared.ts', import.meta.url),
      client: new URL('./plugins/color-picker/client.ts', import.meta.url),
    }),
    // Media entries with `storage: r2` live in the velaj-cdn bucket (see plugins/r2-media).
    // Credentials come from R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY in the environment.
    definePlugin({
      id: 'r2-media',
      shared: new URL('./plugins/r2-media/shared.ts', import.meta.url),
      server: new URL('./plugins/r2-media/server.ts', import.meta.url),
      options: {
        accountId: '413fd446f7d915d88d628dc78f489a24',
        bucket: 'velaj-cdn',
        cdn: 'https://cdn.velaj.net',
        maxUploadMegabytes: 2048,
        repositories: {
          'degun/bezhe': 'bezhe',
          'degun/aa.arkitektur': 'aa.arkitektur',
          'degun/glenelectrical': 'glenelectrical',
          'degun/bazament': 'bazament',
          'degun/pavilion': 'pavilion',
          'degun/vila31': 'vila31',
          'degun/destil-frontend': 'destil',
          'degun/bulevard-frontend': 'bulevard',
        },
      },
    }),
  ],
})
