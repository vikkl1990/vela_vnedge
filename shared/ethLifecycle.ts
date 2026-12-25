/** One confirmed ETH Paper decision. A plan or position reference alone is never a fill. */
export type EthLifecycleRow = {
  id: number;
  at: number;
  scannerId: string;
  scannerName: string;
  side: string | null;
  kind: "info" | "entry";
  label: string;
  message: string;
  action: string;
  stage:
    | "blocked"
    | "ended"
    | "pending"
    | "open"
    | "exiting"
    | "closed"
    | "cancelled"
    | "unconfirmed";
  setup?: { id: number; at: number; trigger: number; stop: number };
  positionId: number | null;
  fills: {
    id: number;
    at: number;
    reason: string;
    price: number;
    qty: number;
    fee: number | null;
    receipt: string | null;
  }[];
  net: number | null;
};
export type EthLifecycle = {
  at: number;
  tf: string;
  rows: EthLifecycleRow[];
  /** Decisions in the last 24h that are older than the rows returned; `more` when the read itself hit its cap. */
  omitted?: number;
  more?: boolean;
};
