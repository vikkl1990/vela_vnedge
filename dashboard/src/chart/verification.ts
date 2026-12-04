import { compareChart, type ChartObservation, type SignalReceipt } from '../../../shared/chartVerification.ts'

/** Legacy receipts lose future bar-index coordinates. Preserve every known field and fail closed on the missing anchor. */
export function compareChartDisplay(observation: ChartObservation, receipt: SignalReceipt | null) {
  const original = compareChart(observation, receipt)
  if (!original.comparable || !observation.channels || !receipt?.channels) return original
  let unresolved = false
  const canonical = (labels: string[]) =>
    labels.map((key) => {
      try {
        const label: unknown = JSON.parse(key)
        if (Array.isArray(label) && label.length === 5 && (label[0] === 0 || label[0] === null)) {
          unresolved = true
          return JSON.stringify([null, ...label.slice(1)])
        }
      } catch {
        /* Malformed keys remain unequal; they never establish agreement. */
      }
      return key
    })
  const chartLabels = canonical(observation.channels.labels)
  const serverLabels = canonical(receipt.channels.labels)
  if (!unresolved) return original
  const result = compareChart(
    { ...observation, channels: { ...observation.channels, labels: chartLabels } },
    { ...receipt, channels: { ...receipt.channels, labels: serverLabels } },
  )
  return {
    ...result,
    status: result.differences.length ? result.status : 'Plots and alerts agree; drawing anchors unverified',
    comparable: false,
  }
}
