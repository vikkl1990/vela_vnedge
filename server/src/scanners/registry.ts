import { sourcePinError } from './sourceReaders.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PINE_DIR, SCRIPTS_DIR } from '../config.ts';
import { pineLibraries } from '../pine/libraries.ts';
import { applyPatches } from '../pine/patches.ts';
import { familyFor, originOf } from '../library/families.ts';
import { variantCompatibleSource } from './variantCompat.ts';
import { markitTickSourceError } from './markitTick.ts';
import { lifecycleSources } from './plotLifecycle.ts';

/** `removed`: retired from the library for good (decision 127); the row stays in the manifest so the library sync never re-imports it, the source file is gone, and the registry never loads it. */
export type ScannerStatus = 'ok' | 'incompatible' | 'unavailable' | 'removed';

/** Successful compilation cannot clear an explicit source/data correctness hold. */
export function reviewedStatus(
  meta: { status: ScannerStatus; reason?: string | null; quarantine?: string },
  report?: { ok: boolean; error?: string },
): { status: ScannerStatus; reason: string | null } {
  if (meta.quarantine) return { status: 'incompatible', reason: meta.quarantine };
  if (meta.status !== 'unavailable' && report)
    return {
      status: report.ok ? 'ok' : 'incompatible',
      reason: report.ok ? null : `PineTS runtime: ${report.error}`,
    };
  return { status: meta.status, reason: meta.reason ?? null };
}

export interface ScannerMeta {
  id: string;
  name: string;
  author: string;
  file: string;
  url: string;
  pub: string | null;
  access: string | null;
  pineVersion: string | null;
  lines: number | null;
  updated: string | null;
  status: ScannerStatus;
  reason: string | null;
  overlay: boolean;
  category: string;
  /** `indicator` or `strategy` as the manifest tags the script (decision 114 consults it). */
  scriptType: 'indicator' | 'strategy' | null;
  /** Decision 153: the Library family (LuxAlgo's taxonomy), where the script came from, and its licence when the manifest records one. */
  family: string;
  origin: 'luxalgo' | 'tradingview' | 'other';
  license: string | null;
}

export interface LoadedScanner extends ScannerMeta {
  source: string;
  patched: string;
  patches: string[];
  /** Decision 195: a variant is the same source read another way (scripts/variants.json); this is the id it was made from. */
  variantOf?: string;
  /** Intent of a separate reading, not proof of native lifecycle or profitability. */
  variantReason?: string;
}

/** Decision 195: scanner variants — one source, a second id with its own reading (its contract lives in specs.json). */
export function loadVariants(): Array<{ id: string; base: string; name: string; why?: string }> {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(SCRIPTS_DIR, 'variants.json'), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const CATEGORY_RULES: Array<[RegExp, string]> = [
  [/liquidity|sweep|smart money|ict|mirage|pools/i, 'Liquidity / SMC'],
  [/volume profile|s\/r|zones|channels/i, 'Volume / Levels'],
  [/breakout|squeeze/i, 'Breakout'],
  [/momentum|fusion|classifier|radar|spectral|nexus/i, 'Momentum'],
  [/fib|elliott|abcd|harmonic|pivot|structure|vwap|strat/i, 'Structure / Fib'],
  [/trend|trail|supertrend|ichimoku|cloud|sniper|volatility|meridian/i, 'Trend'],
];

export function categorize(name: string): string {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(name)) return cat;
  return 'Other';
}

/** Loads `scripts/manifest.json` + Pine sources, applying compatibility patches. */
/**
 * What the script itself says about where it draws. The importers wrote `overlay: true` for every
 * script, so 442 oscillators were drawn on the price pane and flattened its scale (decision 97);
 * the declaration in `indicator()`/`strategy()` is the truth, the manifest only a fallback.
 */
export function declaredOverlay(source: string): boolean | null {
  const m = source.match(/\b(?:indicator|strategy)\s*\(/);
  if (!m || m.index === undefined) return null;
  // the call's own span: titles carry parentheses ("AI Predictive Flow (Zeiierman)"), so count them, outside quotes
  let depth = 0,
    i = m.index + m[0].length - 1,
    quote: string | null = null;
  const start = i + 1;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) break;
  }
  const ov = source.slice(start, i).match(/\boverlay\s*=\s*(true|false)\b/);
  return ov ? ov[1] === 'true' : null;
}

export class ScannerRegistry {
  private map = new Map<string, LoadedScanner>();

  constructor() {
    this.reload();
  }

  reload(): void {
    const manifest = JSON.parse(fs.readFileSync(path.join(SCRIPTS_DIR, 'manifest.json'), 'utf8')) as any[];
    let report: Record<string, any> = {};
    const reportFile = path.join(SCRIPTS_DIR, 'compat-report.json');
    if (fs.existsSync(reportFile)) {
      try {
        for (const r of JSON.parse(fs.readFileSync(reportFile, 'utf8')).rows ?? []) report[r.id] = r;
      } catch {
        report = {};
      }
    }
    this.map.clear();
    // a second library root under the data directory: what the library sync imports on the machine
    // itself (decision 65), so a running bot picks up new scripts without a commit; repo entries win
    const extraRoot = path.join(DATA_DIR, 'library');
    const extra: any[] = fs.existsSync(path.join(extraRoot, 'manifest.json'))
      ? (() => {
          try {
            return JSON.parse(fs.readFileSync(path.join(extraRoot, 'manifest.json'), 'utf8'));
          } catch {
            return [];
          }
        })()
      : [];
    const seen = new Set(manifest.map((m) => m.id));
    const all = [
      ...manifest.map((m) => ({ ...m, __dir: PINE_DIR })),
      ...extra.filter((m) => !seen.has(m.id)).map((m) => ({ ...m, __dir: path.join(extraRoot, 'pine') })),
    ];
    for (const m of all) {
      if (m.status === 'removed') continue;
      const file = path.join(m.__dir, m.file);
      const source = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      let observed = source,
        observationPatch: string | undefined,
        observationError: string | undefined;
      if (Boolean(lifecycleSources[m.id])) {
        try {
          const result = variantCompatibleSource(m.id, source);
          observed = result.source;
          observationPatch = result.patch;
        } catch (error) {
          observationError = (error as Error).message;
        }
      }
      const { source: compatible, applied } = observed
        ? applyPatches(observed, m.file)
        : { source: '', applied: [] };
      if (observationPatch) applied.unshift(observationPatch);
      let { status, reason } = reviewedStatus(m, report[m.id]);
      if (observationError) {
        status = 'incompatible';
        reason = observationError;
      }
      const nativeSourceError = markitTickSourceError(m.id, source) ?? sourcePinError(m.id, source);
      if (nativeSourceError) {
        status = 'incompatible';
        reason = nativeSourceError;
      }
      let patched = compatible;
      try {
        patched = pineLibraries().pin(compatible);
        pineLibraries().resolver(patched);
      } catch (error) {
        status = 'incompatible';
        reason = reason ?? `Pine dependencies: ${(error as Error).message}`;
      }
      if (!source.trim() || source.trim().length < 100) {
        status = 'unavailable';
        reason = reason ?? 'source not published';
      }
      // Static audit findings remain advisory: timeframe/alias dependencies need a
      // per-cell prefix check. Confirmed holds remain enforced by reviewedStatus.
      this.map.set(m.id, {
        id: m.id,
        name: m.name,
        author: m.author ?? 'WillyAlgoTrader',
        file: m.file,
        url: m.url,
        pub: m.pub ?? null,
        access: m.access ?? null,
        pineVersion: m.pineVersion ?? null,
        lines: m.lines ?? null,
        updated: m.updated ?? null,
        status,
        reason,
        overlay: declaredOverlay(source) ?? m.overlay ?? true,
        category: categorize(m.name),
        scriptType:
          m.scriptType === 'strategy' ? 'strategy' : m.scriptType === 'indicator' ? 'indicator' : null,
        family: familyFor(m),
        origin: originOf(m.url),
        license: m.license ?? null,
        source,
        patched,
        patches: applied,
      });
    }
    for (const v of loadVariants()) {
      const b = this.map.get(v.base);
      if (!b || this.map.has(v.id)) continue;
      const variant = { ...b, id: v.id, name: v.name, variantOf: v.base, variantReason: v.why };
      try {
        const compatibility = variantCompatibleSource(v.id, b.source);
        if (compatibility.patch) {
          const lowered = applyPatches(compatibility.source, b.file);
          variant.patched = pineLibraries().pin(lowered.source);
          pineLibraries().resolver(variant.patched);
          variant.patches = [compatibility.patch, ...lowered.applied];
        }
      } catch (error) {
        variant.status = 'incompatible';
        variant.reason = (error as Error).message;
      }
      this.map.set(v.id, variant);
    }
  }

  all(): LoadedScanner[] {
    return [...this.map.values()];
  }
  get(id: string): LoadedScanner | undefined {
    return this.map.get(id);
  }
  runnable(): LoadedScanner[] {
    return this.all().filter((s) => s.status === 'ok');
  }
}
