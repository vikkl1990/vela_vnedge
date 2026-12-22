import type { WillyContract } from './willyContracts.ts';

// Short descriptions of the direction of the source event, never predicates
// for generating a trade from a chart annotation. Confirmations and time
// constraints remain in the script and its versioned reader.
type Direction = readonly [string, string];
const directions = {
  xbpfQupQ: [
    'Sweep a low, reclaim and shift up into a gap retracement',
    'Sweep a high, reclaim and shift down into a gap retracement',
  ],
  yIE4lxVI: ['Gold buy stop beyond a swing high', 'Gold sell stop beneath a swing low'],
  pEpn66Lv: ['Confirmed bullish Gartley or Bat at D', 'Confirmed bearish Gartley or Bat at D'],
  HwjhOMQX: ['Qualified close above the falling band', 'Qualified close below the rising band'],
  M0FCXfZC: ['Sweep lows then confirm bullish displacement', 'Sweep highs then confirm bearish displacement'],
  '4Y1T9TrB': [
    'Sweep lows, bullish structure change and retest',
    'Sweep highs, bearish structure change and retest',
  ],
  HnelYN0A: ['Gold range high stop', 'Gold range low stop'],
  mAqEoupb: [
    'Accumulation spring and strength into support',
    'Distribution upthrust and weakness into supply',
  ],
  ezWSw2f8: ['Manual upper boundary break', 'Manual lower boundary break'],
  kcyXDIFe: ['Confirmed support rejection', 'Confirmed resistance rejection'],
  E31jKiTS: ['Reclaim anchored VWAP in an upward leg', 'Reject anchored VWAP in a downward leg'],
  hkKioUnL: ['Low sweep then bullish distribution', 'High sweep then bearish distribution'],
  ngb1s23R: ['Green 2D trap or confirmed bullish trigger', 'Red 2U trap or confirmed bearish trigger'],
  eQPdoeM6: ['Rising wave projection', 'Falling wave projection'],
  ZoccxbOB: ['Bullish reversal in the selected zone', 'Bearish reversal in the selected zone'],
  '73fIFFEV': ['Confirmed upward trail flip', 'Confirmed downward trail flip'],
  Z4DiNsKb: ['Bitcoin cycle context', 'Bitcoin cycle context'],
  cdnBBG0A: ['Bullish flip or a qualified long retest', 'Bearish flip or a qualified short retest'],
  qBUHu6aW: ['Reclaim after sweeping a swing low', 'Reject after sweeping a swing high'],
  uGVA7N7G: [
    'Qualified upward structure break or bullish block',
    'Qualified downward structure break or bearish block',
  ],
  RjkDXQnZ: ['Accepted upward trail transition', 'Accepted downward trail transition'],
  H0DfZXtR: ['Break resistance or hold it as support', 'Break support or reject it as resistance'],
  UWC4kQ9O: ['Sweep a low cluster and close back above', 'Sweep a high cluster and close back below'],
  '6YcVIGsL': [
    'Upward trail flip or price crosses the midpoint upward',
    'Downward trail flip or price crosses the midpoint downward',
  ],
  DRgzod5I: ['Positive oscillator context', 'Negative oscillator context'],
  sXFWVpmg: ['Qualifying bullish state change', 'Qualifying bearish state change'],
  hNY1hl36: ['Upward AB leg with D projected above C', 'Downward AB leg with D projected below C'],
  Zc1gOfeX: ['Manual risk calculation', 'Manual risk calculation'],
  qieolCzm: ['Previous source cleared the upper band', 'Previous source cleared the lower band'],
  MaFckffw: ['Confirmed break of the upper pattern line', 'Confirmed break of the lower pattern line'],
  OjoifMMY: ['Acceptance from below value', 'Acceptance from above value'],
  d7i2KmxR: ['Bullish zone touch then upward confirmation', 'Bearish zone touch then downward confirmation'],
  K0GnwBci: ['Qualified bullish trend flip', 'Qualified bearish trend flip'],
  H7k5sk0Y: ['Bullish cloud and score confirmation', 'Bearish cloud and score confirmation'],
  IZj18oYZ: ['Confirmed bullish EMA setup', 'Confirmed bearish EMA setup'],
  X6oAyAdo: ['Impulse closes above range', 'Impulse closes below range'],
  Tq7S1S64: ['Positive momentum context', 'Negative momentum context'],
  '7yozLqCv': ['Rising swing volume distribution', 'Falling swing volume distribution'],
  '2GrMlaRY': [
    'Upward projection with sufficient agreement',
    'Downward projection with sufficient agreement',
  ],
  fdiiZPk6: ['Bullish trail flip passes confirmation', 'Bearish trail flip passes confirmation'],
  KLEBo02H: ['Upward composite threshold cross', 'Downward composite threshold cross'],
  '9z4Y3HQj': ['Upside band flip with confluence', 'Downside band flip with confluence'],
  aRXsTqlH: ['Sweep a completed session low and recover', 'Sweep a completed session high and fail'],
  CeUI4gJs: ['Positive trail and momentum context', 'Negative trail and momentum context'],
  XhQiviEN: ['First squeeze release with positive momentum', 'First squeeze release with negative momentum'],
  upj9fpww: ['Visible range rising leg', 'Visible range falling leg'],
  ceZQ8LOe: ['Support reaction or break above resistance', 'Resistance reaction or break below support'],
  '9bwEi6EK': ['Confirmed upper compression break', 'Confirmed lower compression break'],
  '9wnWcxkQ': ['Bullish structure and retest context', 'Bearish structure and retest context'],
  QhXQwVpN: ['Higher pivot or bullish structure change', 'Lower pivot or bearish structure change'],
  CFgnJqe7: [
    'Rising adaptive average with confirmation above',
    'Falling adaptive average with confirmation below',
  ],
  '5LGQFStB': [
    'Bullish cloud retest closing above its midpoint',
    'Bearish cloud retest closing below its midpoint',
  ],
} as const satisfies Record<WillyContract['publication'], Direction>;

export function willyDirections(contract: WillyContract): Direction {
  return directions[contract.publication];
}
