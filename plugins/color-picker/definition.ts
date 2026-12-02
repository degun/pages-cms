import { z } from 'zod'
import type { FieldDefinition } from 'pagescms/plugins/client'

// Same contract as the 2.x `color-picker` field: any string, default black.
// Kept permissive so existing values such as `#fff` or `rgb(...)` still save.
export const label = 'Color'
export const defaultValue = '#000000'
export const schema: FieldDefinition['schema'] = () => z.string()
