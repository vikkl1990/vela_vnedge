#!/usr/bin/env node
/**
 * Author-lifecycle shadow research plans for ETHUSD on the scalping frames below 15m and on 30m, for the six Willy
 * profiles with a validated native adapter (reader 3). The 15m plans belong to enable-author-shadow.ts and
 * enable-lifecycle-shadow.ts and are neither repeated nor altered here. Shadow research only: no account scanner,
 * margin, risk cap or evidence setting changes. Stop the service before writing.
 *
 *   node --no-warnings=ExperimentalWarning ops/enable-eth-scalping-lifecycle-shadow.ts [--dry-run] [--tfs=5m,30m]
 */
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {enableAuthorShadow} from './enable-author-shadow.ts';
import type {ExecutionPlan} from '../server/src/paper/executionPlans.ts';

/** 15m is installed by the earlier installers; each lower frame adds one Pine run per close per profile. */
export const ETH_SCALPING_LIFECYCLE_TFS=['1m','3m','5m','30m'] as const;
export type EthScalpingLifecycleTf=(typeof ETH_SCALPING_LIFECYCLE_TFS)[number];
/** Same keys as the 15m plan ids (`author-<key>-eth-15m-v1`). */
export const ETH_SCALPING_LIFECYCLE_PROFILES:readonly (readonly [string,string])[]=[
 ['savwap','structure-anchored-vwap-upstream-2-0'],
 ['synapse','synapse-trail-pro-author-native'],
 ['liquidity','liquidity-trail-matrix-author-native'],
 ['reactive','reactive-trail-system-author-native'],
 ['reaction','reaction-level-matrix-author-native'],
 ['strat','strat-trap-vwap-engine-author-native'],
];
export const ETH_SCALPING_LIFECYCLE_PLANS:ExecutionPlan[]=ETH_SCALPING_LIFECYCLE_TFS.flatMap(tf=>ETH_SCALPING_LIFECYCLE_PROFILES.map(([key,scannerId]):ExecutionPlan=>({
 id:`author-${key}-eth-${tf}-v1`,revision:1,enabled:true,scannerId,symbol:'ETHUSD',tf,
 variant:'current',referenceEquity:1000,label:`Author lifecycle: ${key} ${tf} (experimental)`,readingOverride:{version:1,reader:3},
})));

/** `--tfs=5m,30m` installs a subset; absent means all four frames. Anything else (15m included) is refused. */
export function parseScalpingTfs(argv:readonly string[]):EthScalpingLifecycleTf[]{
 const args=argv.filter(a=>a==='--tfs'||a.startsWith('--tfs='));
 if(!args.length)return [...ETH_SCALPING_LIFECYCLE_TFS];
 if(args.length>1||args[0]==='--tfs')throw Error('Use one --tfs=<list>, for example --tfs=5m,30m');
 const asked=args[0].slice('--tfs='.length).split(',').map(v=>v.trim()),allowed:readonly string[]=ETH_SCALPING_LIFECYCLE_TFS;
 if(asked.some(v=>!allowed.includes(v))||new Set(asked).size!==asked.length)
  throw Error(`--tfs accepts each of ${ETH_SCALPING_LIFECYCLE_TFS.join(', ')} at most once (15m is installed by the earlier installers)`);
 return ETH_SCALPING_LIFECYCLE_TFS.filter(tf=>asked.includes(tf));
}

export function enableEthScalpingLifecycleShadow(file:string,dryRun=false,tfs:readonly string[]=ETH_SCALPING_LIFECYCLE_TFS){
 const allowed:readonly string[]=ETH_SCALPING_LIFECYCLE_TFS;
 if(!tfs.length||tfs.some(tf=>!allowed.includes(tf))||new Set(tfs).size!==tfs.length)throw Error(`Timeframes must be a non-empty subset of ${ETH_SCALPING_LIFECYCLE_TFS.join(', ')}`);
 return enableAuthorShadow(file,dryRun,ETH_SCALPING_LIFECYCLE_PLANS.filter(p=>tfs.includes(p.tf)));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(enableEthScalpingLifecycleShadow(process.env.VNEDGE_CONFIG??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../data/config.json'),process.argv.includes('--dry-run'),parseScalpingTfs(process.argv.slice(2)))));
