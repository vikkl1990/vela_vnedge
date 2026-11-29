import { useId, useRef, useState, type ReactNode } from 'react'

export function ChipSelect({
  options,
  value,
  onChange,
  label,
  emptyLabel = 'inherit',
  disabled,
  compact,
}: {
  options: string[]
  value: string[]
  onChange: (next: string[]) => void
  label?: string
  emptyLabel?: string
  disabled?: boolean
  compact?: boolean
}) {
  const id = useId()
  const toggle = (o: string) => {
    if (disabled) return
    onChange(value.includes(o) ? value.filter((v) => v !== o) : [...value, o])
  }
  return (
    <div
      className={`chips ${compact ? 'chips-compact' : ''}`}
      role="group"
      aria-labelledby={label ? id : undefined}
    >
      {label && (
        <span id={id} className="chips-label">
          {label}
        </span>
      )}
      {options.map((o) => (
        <button
          key={o}
          type="button"
          className={`chip ${value.includes(o) ? 'chip-on' : ''}`}
          aria-pressed={value.includes(o)}
          onClick={() => toggle(o)}
          disabled={disabled}
        >
          {o}
        </button>
      ))}
      {value.length === 0 && <span className="muted small">{emptyLabel}</span>}
    </div>
  )
}

export function ToggleGroup<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: readonly { value: T; label: ReactNode; ariaLabel?: string }[] | readonly T[]
  value: T
  onChange: (v: T) => void
  ariaLabel?: string
}) {
  const opts = (options as readonly (T | { value: T; label: ReactNode; ariaLabel?: string })[]).map((o) =>
    typeof o === 'string' ? { value: o, label: o, ariaLabel: undefined } : o,
  )
  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {opts.map((o) => (
        <button
          key={o.value}

          type="button"
          aria-pressed={o.value === value}
          aria-label={o.ariaLabel}
          title={o.ariaLabel}
          className={`seg ${o.value === value ? 'seg-on' : ''}`}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function SymbolPicker({
  options,
  value,
  onChange,
  placeholder = 'add symbol…',
  disabled,
}: {
  options: string[]
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  disabled?: boolean
}) {
  const id = useId()
  const [text, setText] = useState('')
  const add = (raw: string) => {
    const v = raw.trim().toUpperCase()
    if (!v) return
    if (!value.includes(v)) onChange([...value, v])
    setText('')
  }
  const remove = (v: string) => onChange(value.filter((x) => x !== v))
  const suggestions = options.filter((o) => !value.includes(o)).slice(0, 200)
  return (
    <div className="chips" role="group">
      {value.map((v) => (
        <button
          key={v}
          type="button"
          className="chip chip-on"
          onClick={() => remove(v)}
          disabled={disabled}
          title="Remove"
          aria-label={`Remove ${v}`}
        >
          {v} ×
        </button>
      ))}
      <input
        className="input input-sm mono"
        list={id}
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        aria-label="Add symbol"
        onChange={(e) => {
          const v = e.target.value
          // datalist pick fires a change with the full option value
          if (options.includes(v.toUpperCase())) add(v)
          else setText(v)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            add(text)
          }
        }}
        onBlur={() => text && add(text)}
      />
      <datalist id={id}>
        {suggestions.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
      {value.length === 0 && <span className="muted small">none</span>}
    </div>
  )
}

/** Search the full catalogue without rendering it as hundreds of tiny chips. No script-count limit. */
export function SearchMultiSelect({
  options,
  value,
  onChange,
  label,
  emptyLabel = 'none selected',
}: {
  options: string[]
  value: string[]
  onChange: (next: string[]) => void
  label: string
  emptyLabel?: string
}) {
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(20)
  const details = useRef<HTMLDetailsElement>(null)
  const matches = options.filter((o) => o.toLowerCase().includes(query.toLowerCase()))
  const toggle = (o: string) => onChange(value.includes(o) ? value.filter((v) => v !== o) : [...value, o])
  return (
    <div className="script-picker" role="group" aria-label={label}>
      <details
        ref={details}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            details.current!.open = false
            details.current?.querySelector('summary')?.focus()
          }
        }}
      >
        <summary className="btn">
          {label} · {value.length} selected
        </summary>
        <div className="script-picker-panel">
          <label className="field">
            <span>Search scripts</span>
            <input
              className="input"
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setLimit(20)
              }}
            />
          </label>
          <div className="script-picker-results" aria-label="Matching scripts">
            {matches.slice(0, limit).map((o) => (
              <label className="check" key={o}>
                <input type="checkbox" checked={value.includes(o)} onChange={() => toggle(o)} />
                <span>{o}</span>
              </label>
            ))}
          </div>
          <span className="small muted" role="status">
            {Math.min(limit, matches.length)} of {matches.length} scripts
          </span>
          {matches.length > limit && (
            <button type="button" className="btn" onClick={() => setLimit((n) => n + 20)}>
              Show more scripts
            </button>
          )}
        </div>
      </details>
      {value.length === 0 && <span className="muted small">{emptyLabel}</span>}
      {value.length > 0 && (
        <div className="chips" aria-label="Selected scripts">
          {value.map((o) => (
            <button
              key={o}
              className="chip chip-on"
              type="button"
              onClick={() => toggle(o)}
              aria-label={`Remove ${o}`}
            >
              {o} ×
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
