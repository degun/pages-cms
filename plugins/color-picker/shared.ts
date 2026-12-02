import type { SharedPluginModule } from 'pagescms'
import * as definition from './definition'

export default (() => ({
  fields: { 'color-picker': { definition } },
})) satisfies SharedPluginModule
