import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_CONFIG,validateConfig} from '../config.ts';
import {scannerEntryConfig} from './entryProtection.ts';
import {backtestPolicy} from './policy.ts';
import {checkRiskVsFees,costRuleRatio} from './logic.ts';

function cfg(){
  const c=structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper,{minRiskFeeRatio:16,feeRatePct:0.05});c.paper.limitEntry!.enabled=false;
  c.scanners.loose={enabled:true,symbols:['ADAUSD'],timeframes:['5m'],exitMode:'both',minRiskFeeRatio:12};
  c.scanners.plain={enabled:true,symbols:['ADAUSD'],timeframes:['5m'],exitMode:'both'};
  return c;
}

test('a scanner sets its own cost rule; the others keep the fleet ratio (decision 344)',()=>{
  const c=cfg();
  assert.equal(costRuleRatio(scannerEntryConfig(c.paper,c.scanners.loose,'5m'),'ADAUSD'),12);
  assert.equal(costRuleRatio(scannerEntryConfig(c.paper,c.scanners.plain,'5m'),'ADAUSD'),16);
  // a 1.6% stop on a 0.12% round trip: 13.3 round trips, inside 16, outside 12
  const loose=scannerEntryConfig(c.paper,c.scanners.loose,'5m'),plain=scannerEntryConfig(c.paper,c.scanners.plain,'5m');
  assert.equal(checkRiskVsFees(100,98.4,loose,'ADAUSD'),null);
  assert.match(checkRiskVsFees(100,98.4,plain,'ADAUSD')??'',/need ≥ 16×/);
  // the backtest policy reads the same rule
  assert.equal(backtestPolicy(c,'loose','5m','account',{executor:false}).cfg.minRiskFeeRatio,12);
  assert.equal(backtestPolicy(c,'plain','5m','account',{executor:false}).cfg.minRiskFeeRatio,16);
});

test('a per-market ratio still wins over the scanner\'s',()=>{
  const c=cfg();c.paper.minRiskFeeRatioBySymbol={ADAUSD:20};
  assert.equal(costRuleRatio(scannerEntryConfig(c.paper,c.scanners.loose,'5m'),'ADAUSD'),20);
});

test('a negative scanner ratio is refused',()=>{
  const c=cfg();c.scanners.loose.minRiskFeeRatio=-1;
  assert.ok(validateConfig(c).some(e=>e.includes('scanner loose: minRiskFeeRatio')));
});
