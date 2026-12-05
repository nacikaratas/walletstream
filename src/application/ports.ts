import { NewEvent, StoredEvent } from '../domain/events';
import { WalletState } from '../domain/wallet';

export interface AppendRequest {
  streamId: string;
  /** The stream version the decision was based on; 0 for a new stream. */
  expectedVersion: number;
  events: NewEvent[];
}

/** Append-only log of events grouped in streams (one stream per aggregate). */
export interface EventStore {
  load(streamId: string, fromVersion?: number): Promise<StoredEvent[]>;
  /** Events of the stream up to a version (inclusive) or a point in time (inclusive). */
  loadUntil(streamId: string, limit: { version?: number; at?: Date }): Promise<StoredEvent[]>;
  /**
   * Appends to one or more streams in ONE transaction (all or nothing).
   * Throws ConcurrencyError when any stream is no longer at `expectedVersion`.
   */
  append(requests: AppendRequest[]): Promise<StoredEvent[]>;
  findByCommandId(streamId: string, commandId: string): Promise<StoredEvent[]>;
}

export interface Snapshot {
  streamId: string;
  version: number;
  state: WalletState;
}

/** Derived, disposable cache of an aggregate's state at a version. */
export interface SnapshotStore {
  latest(streamId: string): Promise<Snapshot | null>;
  save(snapshot: Snapshot): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

// ---- read side (CQRS)

export interface WalletView {
  walletId: string;
  ownerName: string;
  currency: string;
  balance: number;
  status: 'open' | 'frozen' | 'closed';
  version: number;
  openedAt: Date;
  updatedAt: Date;
}

export interface TransactionView {
  position: number;
  walletId: string;
  type: string;
  amount: number;
  balanceAfter: number;
  counterpartyWalletId: string | null;
  reference: string | null;
  occurredAt: Date;
}

export interface ReadModel {
  listWallets(limit: number): Promise<WalletView[]>;
  getWallet(walletId: string): Promise<WalletView | null>;
  transactions(walletId: string, limit: number): Promise<TransactionView[]>;
}

export interface ProjectionStatus {
  name: string;
  /** Last (txId, position) applied. */
  checkpointPosition: number;
  /** Highest position in the log, committed or not yet visible to readers. */
  headPosition: number;
  /** Events in the log not yet reflected in the read model. */
  lag: number;
  eventsApplied: number;
}

export interface RebuildResult {
  eventsReplayed: number;
  durationMs: number;
}

export interface ProjectionControl {
  status(): Promise<ProjectionStatus>;
  /** Drops the read model and rebuilds it from event #1. */
  rebuild(): Promise<RebuildResult>;
}
