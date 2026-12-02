import { Input } from 'pagescms/components/ui/input'
import type { FieldRendererProps } from 'pagescms/plugins/client'

const HEX6 = /^#[0-9a-f]{6}$/i
const HEX3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i

// <input type="color"> only accepts #rrggbb, so expand #rgb and fall back to
// black for anything else (the text box still shows the real value).
function toSwatchValue(value: string) {
  if (HEX6.test(value)) return value
  const short = HEX3.exec(value)
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : '#000000'
}

export default function ColorPickerField(props: FieldRendererProps) {
  const value = typeof props.value === 'string' ? props.value : ''
  return props.renderField(
    <div className="flex items-center gap-2">
      <input
        type="color"
        aria-label={`${props.label} picker`}
        className="h-8 w-10 shrink-0 cursor-pointer rounded-lg border border-input bg-transparent p-0.5 disabled:cursor-not-allowed disabled:opacity-50"
        value={toSwatchValue(value)}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <Input
        id={props.id}
        className="font-mono"
        value={value}
        placeholder="#000000"
        disabled={props.disabled}
        required={props.required}
        aria-invalid={props.invalid || undefined}
        aria-describedby={props.errorId}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>,
  )
}
