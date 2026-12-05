/** Facts that happened to a wallet. Events are immutable and named in the past tense. */
export type WalletEvent =
  | { type: 'WalletOpened'; data: { ownerName: string; currency: string } }
  | { type: 'MoneyDeposited'; data: { amount: number; reference: string | null } }
  | { type: 'MoneyWithdrawn'; data: { amount: number; reference: string | null } }
  | {
      type: 'TransferSent';
      data: { amount: number; toWalletId: string; transferId: string; reference: string | null };
    }
  | {
      type: 'TransferReceived';
      data: { amount: number; fromWalletId: string; transferId: string; reference: string | null };
    }
  | { type: 'WalletFrozen'; data: { reason: string } }
  | { type: 'WalletUnfrozen'; data: Record<string, never> }
  | { type: 'WalletClosed'; data: Record<string, never> };

export type WalletEventType = WalletEvent['type'];

export interface EventMetadata {
  /** Client-supplied command id: the same id never produces events twice. */
  commandId?: string;
  [key: string]: unknown;
}

/** An event as persisted in the store (the envelope around the domain event). */
export interface StoredEvent {
  /** Monotonic ordering key of the log; see ADR 0002 for why readers must not trust it alone. */
  globalPosition: number;
  eventId: string;
  streamId: string;
  /** 1-based position inside the stream. UNIQUE(stream_id, version) is the concurrency guard. */
  version: number;
  type: WalletEventType;
  data: WalletEvent['data'];
  metadata: EventMetadata;
  occurredAt: Date;
}

/** An event the application wants to append (the store assigns positions). */
export interface NewEvent {
  event: WalletEvent;
  metadata?: EventMetadata;
  occurredAt: Date;
}
