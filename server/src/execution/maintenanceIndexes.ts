import type { Db } from '../db.ts';

export const POSITION_OBSERVATION_INDEX = `CREATE INDEX IF NOT EXISTS idx_maintenance_position_observation ON positions(id,entry_at,status,exit_at,qty,entry_price,sl_original,risk_amount,policy_id,policy_adopted_at,scanner_id,symbol,tf)`;
export const SCANNER_STATE_INDEXES = [
  POSITION_OBSERVATION_INDEX,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_scanner_state ON advisory_scanner_exit_cohort(status,position_id,entry_at)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_scanner_time ON advisory_scanner_exit_cohort(entry_at)`,
] as const;
export const INTRABAR_COHORT_INDEXES = [
  POSITION_OBSERVATION_INDEX,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_closed_subject ON positions(bt,status,evidence_scope,entry_at,scanner_id,policy_id,qty,risk_amount,symbol,tf) WHERE status='closed'`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_closed_scanner ON positions(scanner_id,status,entry_at,bt,evidence_scope,policy_id,qty,risk_amount,symbol,tf) WHERE status='closed'`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_policy_source ON trade_policies(id,source_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_cohort_state ON advisory_intrabar_cohort(rule,status)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_cohort_time ON advisory_intrabar_cohort(entry_at)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_cohort_rule_time ON advisory_intrabar_cohort(rule,entry_at)`,
] as const;

export const SCANNER_COHORT_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_maintenance_scanner_close_metadata ON positions(scanner_id,status,entry_at,bt,evidence_scope,policy_id,qty,entry_price,sl_original,symbol,tf) WHERE status='closed'`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_policy_source ON trade_policies(id,source_hash)`,
] as const;
export const ADVISORY_RETENTION_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_maintenance_trial_retention ON advisory_exits(status,trigger_at,id)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_trial_id ON advisory_exits(id)`,
] as const;

/** Reconciliation needs identity, timing and costs, not full policy/fill payloads.
 * These non-unique indexes change access paths only; producer SQL and eligibility
 * stay identical. Install after advisory tables exist, before execution is armed. */
export const MAINTENANCE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_maintenance_position_identity ON positions(id,entry_at,status,realized_pnl,fees)`,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_recent_symbols ON positions(bt,status,exit_at,symbol,scanner_id,tf)`,
  ...SCANNER_COHORT_INDEXES,
  ...ADVISORY_RETENTION_INDEXES,
  ...SCANNER_STATE_INDEXES,
  ...INTRABAR_COHORT_INDEXES,
  `CREATE INDEX IF NOT EXISTS idx_maintenance_trial_state ON advisory_exits(status,actual_net,position_id,entry_at)`,
  // The rowid table contains large checkpoint payloads. Retention's ordered-id
  // scan must visit a compact index even when there is nothing old to remove.
  `CREATE INDEX IF NOT EXISTS idx_maintenance_checkpoint_id ON advisory_checkpoints(id)`,
] as const;

export function installMaintenanceIndexes(db: Db): void {
  if (db.readOnly) return;
  if (db.inTransaction) throw Error('Install maintenance indexes before execution decisions');
  for (const sql of MAINTENANCE_INDEXES) db.db.exec(sql);
}
