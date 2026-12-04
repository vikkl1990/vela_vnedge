/** Timeline facts belong to the selected source and the frame they were recorded on. */
export function inChartContext(
  row: { scannerId: string; symbol: string; tf: string },
  scannerIds: readonly string[],
  symbol: string,
  tf: string,
) {
  return row.symbol === symbol && row.tf === tf && scannerIds.includes(row.scannerId)
}

/** Duplicate display names must never select two distinct scanner identities. */
export function scannerLabels(scanners: readonly { id: string; name: string }[]) {
  const counts = new Map<string, number>()
  for (const scanner of scanners) counts.set(scanner.name, (counts.get(scanner.name) ?? 0) + 1)
  return new Map(
    scanners.map((scanner) => [
      scanner.id,
      (counts.get(scanner.name) ?? 0) > 1 ? `${scanner.name} · ${scanner.id}` : scanner.name,
    ]),
  )
}
