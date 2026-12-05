import { createHash } from 'node:crypto';
import { ConcurrencyError, DomainError } from '../domain/errors';
import { NewEvent, StoredEvent, WalletEvent } from '../domain/events';
import * as wallet from '../domain/wallet';
import { WalletState, emptyWallet, rehydrate } from '../domain/wallet';
import { Clock, EventStore, IdGenerator, SnapshotStore } from './ports';

export interface WalletServiceOptions {
  /** A snapshot is written whenever a command moves a stream across a multiple of this. */
  snapshotEvery: number;
  /** How often a command is re-decided after losing an optimistic-concurrency race. */
  maxRetries: number;
}

export const DEFAULT_OPTIONS: WalletServiceOptions = { snapshotEvery: 50, maxRetries: 25 };

export interface CommandResult {
  walletId: string;
  version: number;
  balance: number;
  status: WalletState['status'];
  eventsAppended: number;
  /** True when the commandId had already been processed and nothing was written. */
  replayed: boolean;
}

export interface CommandContext {
  /** Idempotency: a repeated commandId on the same stream is a no-op that returns the first result. */
  commandId?: string;
}

export interface TransferResult {
  transferId: string;
  from: CommandResult;
  to: CommandResult;
}

const BACKOFF_BASE_MS = 2;
const BACKOFF_CAP_MS = 40;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (attempt: number) =>
  Math.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);

/** Command side of CQRS: load aggregate -> decide -> append, retrying on optimistic-concurrency conflicts. */
export class WalletService {
  constructor(
    private readonly events: EventStore,
    private readonly snapshots: SnapshotStore,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly options: WalletServiceOptions = DEFAULT_OPTIONS,
  ) {}

  // ---- commands

  async openWallet(ownerName: string, currency: string, ctx: CommandContext = {}) {
    // A retried open (same commandId) must land on the same stream, so the id is derived from it.
    const walletId = ctx.commandId ? idFromCommand(ctx.commandId) : this.ids.next();
    return this.execute(walletId, ctx, (s) => wallet.open(s, ownerName, currency));
  }

  deposit(walletId: string, amount: number, reference: string | null, ctx: CommandContext = {}) {
    return this.execute(walletId, ctx, (s) => wallet.deposit(s, amount, reference));
  }

  withdraw(walletId: string, amount: number, reference: string | null, ctx: CommandContext = {}) {
    return this.execute(walletId, ctx, (s) => wallet.withdraw(s, amount, reference));
  }

  freeze(walletId: string, reason: string, ctx: CommandContext = {}) {
    return this.execute(walletId, ctx, (s) => wallet.freeze(s, reason));
  }

  unfreeze(walletId: string, ctx: CommandContext = {}) {
    return this.execute(walletId, ctx, (s) => wallet.unfreeze(s));
  }

  close(walletId: string, ctx: CommandContext = {}) {
    return this.execute(walletId, ctx, (s) => wallet.close(s));
  }

  /** Moves money between two wallets. Both streams are appended in one database transaction. */
  async transfer(
    fromId: string,
    toId: string,
    amount: number,
    reference: string | null,
    ctx: CommandContext = {},
  ): Promise<TransferResult> {
    const transferId = ctx.commandId ?? this.ids.next();
    const metadata = { commandId: transferId };
    for (let attempt = 0; ; attempt++) {
      if (ctx.commandId) {
        const prior = await this.events.findByCommandId(fromId, ctx.commandId);
        if (prior.length > 0) return this.replayedTransfer(transferId, fromId, toId);
      }
      const [from, to] = await Promise.all([this.load(fromId), this.load(toId)]);
      const decision = wallet.transfer(from, to, amount, transferId, reference);
      const now = this.clock.now();
      try {
        await this.events.append([
          {
            streamId: fromId,
            expectedVersion: from.version,
            events: stamp(decision.sent, now, metadata),
          },
          {
            streamId: toId,
            expectedVersion: to.version,
            events: stamp(decision.received, now, metadata),
          },
        ]);
      } catch (error) {
        if (error instanceof ConcurrencyError && attempt < this.options.maxRetries) {
          await sleep(jitter(attempt));
          continue;
        }
        throw error;
      }
      const fromAfter = rehydrate(fromId, decision.sent, from);
      const toAfter = rehydrate(toId, decision.received, to);
      await Promise.all([this.maybeSnapshot(from, fromAfter), this.maybeSnapshot(to, toAfter)]);
      return {
        transferId,
        from: toResult(fromAfter, decision.sent.length, false),
        to: toResult(toAfter, decision.received.length, false),
      };
    }
  }

  // ---- queries on the write side (authoritative, always consistent)

  /** Current state folded from snapshot + tail. Throws NOT_FOUND for unknown wallets. */
  async getState(walletId: string): Promise<WalletState> {
    const state = await this.load(walletId);
    if (!state.exists) throw new DomainError('NOT_FOUND', `Wallet ${walletId} does not exist`);
    return state;
  }

  /** Time travel: the wallet as it was at a version or at a point in time. */
  async getStateAt(walletId: string, point: { version?: number; at?: Date }): Promise<WalletState> {
    const stored = await this.events.loadUntil(walletId, point);
    const state = rehydrate(walletId, stored.map(toDomain));
    if (!state.exists) {
      throw new DomainError('NOT_FOUND', `Wallet ${walletId} did not exist at that point`);
    }
    return state;
  }

  async getEvents(walletId: string): Promise<StoredEvent[]> {
    const stored = await this.events.load(walletId);
    if (stored.length === 0)
      throw new DomainError('NOT_FOUND', `Wallet ${walletId} does not exist`);
    return stored;
  }

  // ---- internals

  private async load(streamId: string): Promise<WalletState> {
    const snapshot = await this.snapshots.latest(streamId);
    const from = snapshot?.state ?? emptyWallet(streamId);
    const tail = await this.events.load(streamId, from.version + 1);
    return rehydrate(streamId, tail.map(toDomain), from);
  }

  private async execute(
    walletId: string,
    ctx: CommandContext,
    decide: (state: WalletState) => WalletEvent[],
  ): Promise<CommandResult> {
    for (let attempt = 0; ; attempt++) {
      if (ctx.commandId) {
        const prior = await this.events.findByCommandId(walletId, ctx.commandId);
        if (prior.length > 0) return toResult(await this.load(walletId), 0, true);
      }
      const state = await this.load(walletId);
      const produced = decide(state);
      if (produced.length === 0) return toResult(state, 0, false);
      const metadata = ctx.commandId ? { commandId: ctx.commandId } : {};
      try {
        await this.events.append([
          {
            streamId: walletId,
            expectedVersion: state.version,
            events: stamp(produced, this.clock.now(), metadata),
          },
        ]);
      } catch (error) {
        if (error instanceof ConcurrencyError && attempt < this.options.maxRetries) {
          await sleep(jitter(attempt));
          continue;
        }
        throw error;
      }
      const after = rehydrate(walletId, produced, state);
      await this.maybeSnapshot(state, after);
      return toResult(after, produced.length, false);
    }
  }

  private async maybeSnapshot(before: WalletState, after: WalletState): Promise<void> {
    const every = this.options.snapshotEvery;
    if (Math.floor(after.version / every) > Math.floor(before.version / every)) {
      await this.snapshots.save({ streamId: after.id, version: after.version, state: after });
    }
  }

  private async replayedTransfer(
    transferId: string,
    fromId: string,
    toId: string,
  ): Promise<TransferResult> {
    const [from, to] = await Promise.all([this.load(fromId), this.load(toId)]);
    return { transferId, from: toResult(from, 0, true), to: toResult(to, 0, true) };
  }
}

function stamp(
  events: WalletEvent[],
  occurredAt: Date,
  metadata: { commandId?: string },
): NewEvent[] {
  return events.map((event) => ({ event, metadata, occurredAt }));
}

export function toDomain(stored: StoredEvent): WalletEvent {
  return { type: stored.type, data: stored.data } as WalletEvent;
}

function toResult(state: WalletState, appended: number, replayed: boolean): CommandResult {
  return {
    walletId: state.id,
    version: state.version,
    balance: state.balance,
    status: state.status,
    eventsAppended: appended,
    replayed,
  };
}

/** Deterministic UUID (v5-style, SHA-1) so the same command always addresses the same stream. */
export function idFromCommand(commandId: string): string {
  const h = createHash('sha1').update(`walletstream:${commandId}`).digest('hex');
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}
