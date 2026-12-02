import type { FieldViewProps } from 'pagescms/plugins/client'

export default function ColorPickerView({ value }: FieldViewProps) {
  if (typeof value !== 'string' || !value) return null
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className="inline-block size-3.5 shrink-0 rounded-sm border border-border"
        style={{ backgroundColor: value }}
      />
      <span className="font-mono text-sm">{value}</span>
    </span>
  )
}
