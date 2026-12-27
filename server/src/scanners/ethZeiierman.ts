// A reader must bind both the exact runtime and the author condition.
// Stops are the indicated structural series at the confirmed close. The
// ETH Paper 2/4/6R ladder is a local policy, not an author TP claim.
type Plan = { hash: string; buy: string; sell: string; support: string; resistance: string };
const plans = new Map<string, Plan>([
  [
    'supertrend-cluster-zeiierman',
    {
      hash: '8ab3b8e5d67422e58310e6ad7508cccbdc044f1c0cb08595f586f2d0ecc4a3fe',
      buy: 'alBu',
      sell: 'alBe',
      support: 'lnCl',
      resistance: 'lnCl',
    },
  ],
  [
    'volume-supertrend-ai-expo',
    {
      hash: '18ab8ed119644ef01888e649e6720509d58e8df6321f7571d090ede98aefe5b8',
      buy: 'TrendUp',
      sell: 'TrendDn',
      support: 'superTrend',
      resistance: 'superTrend',
    },
  ],
  [
    'trendcylinder-expo',
    {
      hash: '03ae0bbb4f4f78ec59329d03b69e367f953eae526adf2b929e44f9b0d064b5cf',
      // The author's shift alerts need a falling bar directly followed by a rising one. Outside the
      // ATR warm-up the line is flat between jumps, so they never fire (decision 382). The chart's own
      // colour change is the trend shift: a jump the other way after the last one.
      buy: 'not na(averageTrueRange) and isBullishTrend and colorForPlot[1] == bearishTrendColor',
      sell: 'not na(averageTrueRange) and isBearishTrend and colorForPlot[1] == bullishTrendColor',
      support: 'currentTrend',
      resistance: 'currentTrend',
    },
  ],
  [
    'vwap-range-breakout',
    {
      hash: '5106105886217f52e396fbf4af54ad999ad574e1890958e655945a89d7c2932e',
      buy: 'brUp',
      sell: 'brDn',
      support: 'brLvl',
      resistance: 'brLvl',
    },
  ],
  [
    'smart-swing-vwap-zeiierman',
    {
      hash: '0846ebb274faf8d9c8b6f10ef086538e3f4475780ec30bff15577981667af569',
      buy: 'rtUp',
      sell: 'rtDn',
      support: 'vw - rtZ * tr',
      resistance: 'vw + rtZ * tr',
    },
  ],
  [
    'trend-impulse-channels-zeiierman',
    {
      hash: '40ffb8f17e3b3a419021020116c6844c346fb3635a48c7e2386305a009879fd2',
      buy: 'Crossunder and ChannelRetestSignal',
      sell: 'Crossover and ChannelRetestSignal',
      support: 'lower',
      resistance: 'upper',
    },
  ],
  [
    'market-memory-average-zeiierman',
    {
      hash: '75376c3a8a2aaf261963d5d013e8384a1871326ec68c1d5ce3a992b93774b9fd',
      buy: 'avgBullChange',
      sell: 'avgBearChange',
      support: 'smoothedSmartLine',
      resistance: 'smoothedSmartLine',
    },
  ],
  [
    'adaptive-moving-average-ama-signals-zeiierman',
    {
      hash: '06ed6b2fb28a8557218ae557e86168975b5148ff94649af0eb8b2d8a7e7bbaf6',
      buy: 'displaySignalUp',
      sell: 'displaySignalDn',
      support: 'ama',
      resistance: 'ama',
    },
  ],
  [
    'bollinger-bands-forecast-with-signals-zeiierman',
    {
      hash: 'f2be4b68d48c63d3439123f437e371748de7c3d3e9c68f54127c6845619eddb3',
      buy: 'sigShow and sigUp',
      sell: 'sigShow and sigDn',
      support: 'bbLower',
      resistance: 'bbUpper',
    },
  ],
  [
    'trend-deviation-channel-zeiierman',
    {
      hash: '3a4df80f11241941a101df31eda10c2ebf059bd7eca046d82b43de7d06ee3c50',
      buy: 'dIn',
      sell: 'uIn',
      support: 'bs - d3 * ds',
      resistance: 'bs + d3 * us',
    },
  ],
  [
    'false-breakout-expo',
    {
      hash: 'a058137012b84d243043b80758e5abff9a7546dd922181a43d9de6eda090dc0e',
      buy: 'falsebreakoutdown',
      sell: 'falsebreakoutup',
      support: 'ta.lowest(low, maxperiod + 1)',
      resistance: 'ta.highest(high, maxperiod + 1)',
    },
  ],
]);
export function zeiPlan(id: string) {
  return plans.get(id);
}
export function zeiReaders() {
  return [...plans.keys()];
}
export const ZEI_PAPER = 'eth-zeiierman-structural-v1';
export function zeiProgram(plan: Plan) {
  return `
bool vnEthLong = ${plan.buy}
bool vnEthShort = ${plan.sell}
float vnEthSupport = ${plan.support}
float vnEthResistance = ${plan.resistance}
if syminfo.ticker == "ETHUSD" and barstate.isconfirmed and vnEthLong != vnEthShort
    alert(vnPaperPlan(vnEthLong, vnEthLong ? vnEthSupport : vnEthResistance, "Zeiierman structure"), alert.freq_once_per_bar_close)
`;
}

export function validZeiReading(
  id: string,
  c: {
    reader?: number;
    sources?: string[];
    invert?: boolean;
    inputs?: object;
    exitMode?: string;
    rule?: unknown;
    labels?: string[];
    sides?: unknown;
    edge?: unknown;
    entryProtection?: string;
    entryExecution?: string;
    exit?: object;
  },
) {
  return (
    plans.has(id) &&
    c.reader === 1 &&
    c.sources?.join(',') === 'alert' &&
    !c.invert &&
    !c.rule &&
    !c.labels?.length &&
    !Object.keys(c.sides ?? {}).length &&
    !c.edge &&
    !Object.keys(c.inputs ?? {}).length &&
    c.exitMode === 'both' &&
    c.entryProtection === 'native' &&
    // Scoped ETH always uses depth at market. The legacy disabled 1h
    // experiments on this publication inherit the account maker setting.
    c.entryExecution === (id === 'trend-impulse-channels-zeiierman' ? undefined : 'market') &&
    !c.exit
  );
}
