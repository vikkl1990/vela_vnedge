import { zeiPlan, zeiProgram, ZEI_PAPER } from './ethZeiierman.ts';
import { createHash } from 'node:crypto';
import { syncStrat } from './ethStrat.ts';
import type { LoadedScanner } from './registry.ts';

// Only the ETH Paper composition root opts in. The original publication and
// all other profiles retain their bytes. Fingerprints include the actual Pine.
const pins = new Map([
  ['adaptive-momentum-classifier', 'df658b00dbb828181da8f47f09a90e778e805d91c35a5229b7b7f08f2fded68e'],
  ['adaptive-volatility-trend', '491214b28de5cd5f59387d8cca9db7f89a0a3b45a5492d57e71d93b673f098e0'],
  ['adaptive-ichimoku-nexus', '9c557451fa21297c9a88060bf75dd7ac635d1eed5cf53d85332e263bec7aca0b'],

  ['smarttrend-pro', '6c1a715557a4b97e88e531d49895dd1b3c696107477ef18521eca2a74fe31b0b'],
  ['adaptive-squeeze-momentum-pro', 'e93b5e69d76aed86b905cdd1db29792c760bfc15464bb3ba33a591a56418d448'],
  ['phantom-trend-cloud', '82d7e63e5be099b5f3b8974c0e0b61791c8edbf0ef9fcf823a33c58330fcf113'],
  [
    'strat-trap-vwap-engine-author-native',
    '13d6c8e84a6b5658486f88844021b67490df2f7aa6442babef0848ffdbccda20',
  ],
]);

// Neither upstream script publishes protection. Name our ETH variant in
// the actual alert. Its stop and 2/4/6R plan are fixed on the confirming
// candle. Invalid geometry never gets an entry verb or a replacement stop.
const plan = `
// ETH Paper structural plan v1
vnPaperPlan(bool bullish, float edge, string basis) =>
    float dir = bullish ? 1.0 : -1.0
    float stopPx = math.round_to_mintick(edge)
    float distance = dir * (close - stopPx)
    float finalPx = close + dir * 6 * distance
    string tag = "ETH Paper " + basis
    string result = tag + " blocked | invalid structural stop"
    if not na(stopPx) and stopPx > 0 and distance > 0 and finalPx > 0
        result := (bullish ? "LONG " : "SHORT ") + tag + " | Price: " + str.tostring(close, format.mintick) + " | SL: " + str.tostring(stopPx, format.mintick) + " | TP1: " + str.tostring(close + dir * 2 * distance, format.mintick) + " | TP2: " + str.tostring(close + dir * 4 * distance, format.mintick) + " | TP3: " + str.tostring(finalPx, format.mintick)
    result

`;

export function ethPaperSource(id: string, source: string) {
  const z = zeiPlan(id);
  const digest = z?.hash ?? pins.get(id);
  if (!digest) return null;
  if (createHash('sha256').update(source).digest('hex') !== digest)
    throw Error('Review ETH Paper source revision for ' + id);
  if (z) return source + '\n' + plan + zeiProgram(z);
  let out = source;
  const change = (from: string, to: string) => {
    if (out.split(from).length !== 2) throw Error('Unexpected ETH Pine fragment for ' + id);
    out = out.replace(from, () => to);
  };
  const before = (key: string, extra: string) => change(key, extra + key);
  const after = (key: string, extra: string) => change(key, key + extra);
  if (id === 'adaptive-momentum-classifier' || id === 'adaptive-volatility-trend') {
    const momentum = id === 'adaptive-momentum-classifier';
    const alertAt = out.indexOf(momentum ? 'alert(webhookInput ? buyJsonMsg' : 'alert(buyMsg,');
    const scriptAt = out.lastIndexOf('\nif ', alertAt);
    if (alertAt < 0 || scriptAt < 0) throw Error('Expected conditional scanner alerts');
    out = out.slice(0, scriptAt) + plan + out.slice(scriptAt);
    for (const side of ['buy', 'sell']) {
      const original = momentum ? 'webhookInput ? ' + side + 'JsonMsg : ' + side + 'TextMsg' : side + 'Msg';
      const edge = momentum ? (side === 'buy' ? 'emaLower' : 'emaUpper') : 'safeLine';
      change(
        'alert(' + original + ',',
        'alert(syminfo.ticker == "ETHUSD" ? vnPaperPlan(' +
          (side === 'buy') +
          ', ' +
          edge +
          ', "' +
          (momentum ? 'momentum band' : 'volatility line') +
          '") : (' +
          original +
          '),',
      );
    }
  } else if (id === 'smarttrend-pro') {
    // Only the two confirmed entry alerts create a fresh plan. Pullback
    // shapes and later candles must never inherit an earlier trade's levels.
    for (const icon of ['🟢', '🔴']) {
      const text = `string textMsg = "${icon} " + strength + " | " + tickerStr + " | TF: " + tfStr + " | Price: " + priceStr + " | Score: " + scoreStr + "/100"`;
      after(
        text,
        '\n    if syminfo.ticker == "ETHUSD" and positionActive and barsSinceSignal == 0 and entryPrice == close and not na(slPrice) and not na(tp1Price) and not na(tp2Price) and not na(tp3Price)\n' +
          '        textMsg := textMsg + " | SL: " + str.tostring(slPrice, format.mintick) + " | TP1: " + str.tostring(tp1Price, format.mintick) + " | TP2: " + str.tostring(tp2Price, format.mintick) + " | TP3: " + str.tostring(tp3Price, format.mintick)',
      );
    }
  } else if (id === 'adaptive-ichimoku-nexus') {
    // The cloud break and retest alerts name a setup but no protection. On ETH Paper each takes
    // the far side of the cloud as its stop, the edge the script's own "Kumo Edge" mode uses.
    // The Tenkan/Kijun BUY and SELL alerts already carry the author's levels and are not touched.
    before('if kumoBreakUp and showBreakoutInput\n    string priceStr', plan);
    const cloud = (bullish: boolean, basis: string, original: string) =>
      'alert(syminfo.ticker == "ETHUSD" ? vnPaperPlan(' +
      bullish +
      ', ' +
      (bullish ? 'kumoBot' : 'kumoTop') +
      ', "' +
      basis +
      '") : (' +
      original +
      '),';
    change(
      'alert(webhookInput ? breakUpJson : breakUpText,',
      cloud(true, 'cloud break', 'webhookInput ? breakUpJson : breakUpText'),
    );
    change(
      'alert(webhookInput ? breakDnJson : breakDnText,',
      cloud(false, 'cloud break', 'webhookInput ? breakDnJson : breakDnText'),
    );
    for (const bullish of [true, false]) {
      const head =
        'KUMO RETEST ' +
        (bullish ? 'BULL' : 'BEAR') +
        ' | " + tickerStr + " | TF: " + tfStr + " | Price: " + priceStr\n    ';
      change(
        head + 'alert(webhookInput ? rtJson : rtText,',
        head + cloud(bullish, 'cloud retest', 'webhookInput ? rtJson : rtText'),
      );
    }
  } else if (id === 'adaptive-squeeze-momentum-pro') {
    before('if sqzJustReleased and barstate.isconfirmed and isWarmedUp', plan);
    change(
      'alert(webhookInput ? sqzMsgJson : sqzMsgPlain,',
      'alert(syminfo.ticker == "ETHUSD" ? vnPaperPlan(momAbove, momAbove ? lowestLo : highestHi, "momentum range") : (webhookInput ? sqzMsgJson : sqzMsgPlain),',
    );
  } else if (id === 'phantom-trend-cloud') {
    before('string buyJsonMsg =', plan);
    for (const [name, side, edge] of [
      ['buy', 'true', 'lowerCloud'],
      ['sell', 'false', 'upperCloud'],
    ]) {
      const msg = name + 'JsonMsg : ' + name + 'TextMsg';
      change(
        'alert(webhookInput ? ' + msg + ',',
        'alert(syminfo.ticker == "ETHUSD" ? vnPaperPlan(' +
          side +
          ', ' +
          edge +
          ', "cloud edge") + " | Score: " + scoreAlertStr : (webhookInput ? ' +
          msg +
          '),',
      );
    }
  } else {
    // Record the reason on the branch that made the decision.
    change('float stp, string ftc) =>', 'float stp, string ftc, string vnReason) =>');
    change(`str.tostring(stp) + ',"ftc":"'`, `str.tostring(stp) + ',"ethReason":"' + vnReason + '","ftc":"'`);
    change('trigStp, buildFtc(fV, fG, FTC_LBL))', 'trigStp, buildFtc(fV, fG, FTC_LBL), vnBlock)');
    change(
      'pendLo : pendHi, buildFtc(fV, fG, FTC_LBL))',
      'pendLo : pendHi, buildFtc(fV, fG, FTC_LBL), "setup")',
    );
    before(
      'if enableTradesInput and barstate.isconfirmed and activeDir == 0 and riskAtr > 0',
      'string vnBlock = not allowTrig ? "trap_only" : not enableTradesInput ? "disabled" : not barstate.isconfirmed ? "forming" : activeDir != 0 ? "active" : "risk_history"\n',
    );
    after(
      '    if allowTrap and (trapLongBar or trapShortBar)',
      '\n        vnBlock := allowTrig ? "trap_priority" : "trap_only"',
    );
    after('    else if allowTrig and (trigBullSig or trigBearSig)', '\n        vnBlock := "risk_distance"');
    after(
      '        if not (volOk and ftcOk and pvteOk)',
      '\n            if openedByTrig\n                vnBlock := (volOk ? "" : "volume ") + (ftcOk ? "" : "continuity ") + (pvteOk ? "" : "regime")',
    );
    return syncStrat(out);
  }
  return out;
}

export function installEthPaperSources(scanners: LoadedScanner[]) {
  for (const scanner of scanners) {
    if (scanner.status !== 'ok' || (!pins.has(scanner.id) && !zeiPlan(scanner.id))) continue;
    try {
      const patched = ethPaperSource(scanner.id, scanner.patched);
      if (patched) {
        scanner.patched = patched;
        scanner.patches = [
          ...scanner.patches,
          zeiPlan(scanner.id)
            ? ZEI_PAPER
            : scanner.id === 'smarttrend-pro'
              ? 'eth-smarttrend-entry-levels-v1'
              : scanner.id === 'adaptive-ichimoku-nexus'
                ? 'eth-ichimoku-cloud-plan-v1'
                : scanner.id.startsWith('strat-trap-')
                  ? 'eth-strat-paper-v2'
                  : 'eth-structural-plan-v1',
        ];
      }
    } catch (e) {
      scanner.status = 'incompatible';
      scanner.reason = (e as Error).message;
    }
  }
}
