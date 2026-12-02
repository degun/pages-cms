import type { ClientPluginModule } from 'pagescms'

export default (() => ({
  fields: {
    'color-picker': {
      editor: () => import('./editor'),
      view: () => import('./view'),
    },
  },
})) satisfies ClientPluginModule
