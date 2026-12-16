/** Pine bot overrides can use variable ids or display titles; Vela stores values by schema key. */
export function scriptInputs(
  schema: readonly { key: string; title: string; defval: unknown }[],
  overrides: Record<string, number | string | boolean> = {},
) {
  return Object.fromEntries(schema.map((i) => [i.key, overrides[i.key] ?? overrides[i.title] ?? i.defval]))
}

/** The ETH book is an extra input to closed-bar diagnostics. Never accept
 * a partial snapshot or replace any user setting with a server setting. */
export function stratProofState(
  schema: readonly { key: string; title: string }[],
  recorded: Record<string, number | string | boolean>,
) {
  const keys: Record<string, number> = {},
    values: Record<string, number> = {}
  for (const suffix of ['State', 'Start', 'Entry', 'SL', 'T1', 'T2', 'T3']) {
    const key = 'vnPaper' + suffix
    const value = recorded[key]
    const title = 'ETH Paper ' + (suffix === 'SL' || suffix.startsWith('T') ? suffix : suffix.toLowerCase())
    const matches = schema.filter((i) => i.key === key || i.title === title)
    if (
      matches.length !== 1 ||
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      Object.hasOwn(keys, matches[0].key)
    )
      return
    keys[matches[0].key] = value
    values[key] = value
  }
  if (!Number.isInteger(values.vnPaperState) || values.vnPaperState < 1 || values.vnPaperState > 5) return
  return { keys, values }
}
