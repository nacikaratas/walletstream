import { ColumnType, Generated } from 'kysely';

/** jsonb columns are written as JSON strings and read back already parsed. */
type Json<T> = ColumnType<T, string, string>;

export interface EventsTable {
  global_position: Generated<number>;
  event_id: Generated<string>;
  stream_id: string;
  version: number;
  type: string;
  data: Json<Record<string, unknown>>;
  metadata: Json<Record<string, unknown>>;
  occurred_at: ColumnType<Date, Date | string, never>;
  tx_id: ColumnType<string, never, never>;
}

export interface SnapshotsTable {
  stream_id: string;
  version: number;
  state: Json<Record<string, unknown>>;
  created_at: Generated<Date>;
}

export interface ProjectionCheckpointsTable {
  name: string;
  tx_id: string;
  global_position: number;
  events_applied: number;
}

export interface WalletBalancesTable {
  wallet_id: string;
  owner_name: string;
  currency: string;
  balance: number;
  status: 'open' | 'frozen' | 'closed';
  version: number;
  opened_at: Date;
  updated_at: Date;
}

export interface WalletTransactionsTable {
  position: number;
  wallet_id: string;
  type: string;
  amount: number;
  balance_after: number;
  counterparty_wallet_id: string | null;
  reference: string | null;
  occurred_at: Date;
}

export interface Database {
  events: EventsTable;
  snapshots: SnapshotsTable;
  projection_checkpoints: ProjectionCheckpointsTable;
  wallet_balances: WalletBalancesTable;
  wallet_transactions: WalletTransactionsTable;
}
