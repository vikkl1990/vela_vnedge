/** Timeline facts belong to the selected source and the frame they were recorded on. */
export function inChartContext(
  row: { scannerId: string; symbol: string; tf: string },
  scannerIds: readonly string[],
  symbol: string,
  tf: string,
) {
  return row.symbol === symbol && row.tf === tf && scannerIds.includes(row.scannerId)
}
