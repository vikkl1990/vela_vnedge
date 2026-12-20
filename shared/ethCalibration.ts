/** Dated, aggregate-only evaluation of fixed recorded ETH Paper trades. */
export interface EthCalibration {
  cut: number;
  through: number;
  cells: {
    scanner: string;
    tf: string;
    policy: string | null;
    train: number;
    days: number;
    count: number;
    actual: number;
    stops: number;
    entry: string;
    exit: string;
    entries: {
      key: string;
      skipped: number;
      available: number;
      missed: number;
      delta: number;
    }[];
    exits: {
      key: string;
      paired: number;
      changed: number;
      stops: number;
      cut: number;
      delta: number;
      stress: number;
    }[];
  }[];
}
