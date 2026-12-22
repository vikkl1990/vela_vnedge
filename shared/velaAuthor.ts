/** Bind chart-level guards in two versioned sources. PineTS evaluates the
 * entire source again inside weekly and daily requests. Context calculations
 * must still run on their own series. The selected HTF remains an input. */
export function velaChartSource(id: string, source: string, tf?: string) {
  if (!tf || !['ict-structure-engine', 'fibonacci-structure-engine-review-d7i2kmxr'].includes(id))
    return source;
  const match = /^(\d+)(m|h|d)$/.exec(tf);
  if (!match) return source;
  const seconds = Number(match[1]) * (match[2] === 'm' ? 60 : match[2] === 'h' ? 3600 : 86400);
  if (!Number.isSafeInteger(seconds) || seconds < 60) return source;
  // The inner series would otherwise skip its own request expression.
  if (id === 'fibonacci-structure-engine-review-d7i2kmxr') {
    return source
      .replace(
        /^bool htfValid = htfOn and timeframe\.in_seconds\(htf\) > timeframe\.in_seconds\((?:timeframe\.period)?\)$/m,
        'bool htfValid = htfOn and timeframe.in_seconds(htf) > ' + seconds,
      )
      .replace('bool dayValid = timeframe.isintraday', 'bool dayValid = ' + (seconds < 86400));
  }
  return source.replace(
    /^if htfOnInput and timeframe\.in_seconds\(htfInput\) < timeframe\.in_seconds\(timeframe\.period\)(?=\s*runtime\.error\("Higher Timeframe must be greater than or equal to chart timeframe"\))/m,
    'if htfOnInput and timeframe.in_seconds(htfInput) < ' + seconds,
  );
}
