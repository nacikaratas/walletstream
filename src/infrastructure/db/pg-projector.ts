import { Kysely, Transaction, sql } from 'kysely';
import { Client } from 'pg';
import { ProjectionControl, ProjectionStatus, RebuildResult } from '../../application/ports';
import { toReadModelChange } from '../../application/projection';
import { StoredEvent } from '../../domain/events';
import { toStoredEvent } from './pg-event-store';
import { Database } from './schema';

export const PROJECTION_NAME = 'wallets';
export const NOTIFY_CHANNEL = 'wallet_events';
const RECONNECT_DELAY_MS = 1_000;

export interface ProjectorOptions {
  batchSize: number;
  /** Safety-net poll in case a NOTIFY is missed (listener reconnecting, notifier outage). */
  pollIntervalMs: number;
  log?: (message: string, error?: unknown) => void;
}

interface Checkpoint {
  txId: string;
  position: number;
}

/**
 * Builds the read model from the event log.
 *
 * Reading rule (ADR 0002): consume events ordered by (tx_id, global_position) and only those whose
 * tx_id is below the oldest still-running transaction (pg_snapshot_xmin). A bigint identity column alone
 * can commit out of order, and a reader that remembers "I have seen position 7" would skip position 6
 * if its transaction commits a moment later. Each batch applies events AND advances the checkpoint in one
 * transaction, so every event takes effect exactly once.
 */
export class PgProjector implements ProjectionControl {
  private listener: Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private draining = false;
  private dirty = false;
  private reconnect: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly databaseUrl: string,
    private readonly options: ProjectorOptions,
  ) {}

  // ---- lifecycle: LISTEN/NOTIFY + poll fallback

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.connectListener();
    this.timer = setInterval(() => this.kick(), this.options.pollIntervalMs);
    this.kick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.reconnect) clearTimeout(this.reconnect);
    const listener = this.listener;
    this.listener = null;
    if (listener) await listener.end().catch(() => undefined);
    while (this.draining) await new Promise((r) => setTimeout(r, 10));
  }

  private async connectListener(): Promise<void> {
    if (!this.running) return;
    const client = new Client({ connectionString: this.databaseUrl });
    try {
      await client.connect();
      client.on('notification', () => this.kick());
      client.on('error', (error) => this.onListenerLost(client, error));
      client.on('end', () => this.onListenerLost(client));
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.listener = client;
      this.kick(); // anything committed while we were not listening
    } catch (error) {
      await client.end().catch(() => undefined);
      this.onListenerLost(client, error);
    }
  }

  private onListenerLost(client: Client, error?: unknown): void {
    if (this.listener === client) this.listener = null;
    if (error) this.options.log?.('projector listener lost', error);
    if (this.running && !this.reconnect) {
      this.reconnect = setTimeout(() => {
        this.reconnect = null;
        void this.connectListener();
      }, RECONNECT_DELAY_MS);
    }
  }

  /** Coalesces any number of wake-ups into at most one extra drain pass. */
  private kick(): void {
    if (this.draining) {
      this.dirty = true;
      return;
    }
    void this.drainLoop();
  }

  private async drainLoop(): Promise<void> {
    this.draining = true;
    try {
      do {
        this.dirty = false;
        while ((await this.drainOnce()) > 0) {
          /* keep going until the log is exhausted */
        }
      } while (this.dirty && this.running);
    } catch (error) {
      this.options.log?.('projection batch failed', error);
    } finally {
      this.draining = false;
    }
  }

  // ---- projection

  /** Applies one batch. Returns the number of events applied (0 = caught up or another worker has the lock). */
  async drainOnce(): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const checkpoint = await this.lockCheckpoint(trx, true);
      if (!checkpoint) return 0; // another projector instance is working
      return this.applyBatch(trx, checkpoint);
    });
  }

  /** Test/ops helper: apply batches until nothing visible is left. */
  async drain(): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await this.drainOnce();
      if (n === 0) return total;
      total += n;
    }
  }

  async status(): Promise<ProjectionStatus> {
    const result = await sql<{
      checkpoint: number;
      applied: number;
      head: number;
      lag: number;
    }>`
      SELECT c.global_position AS checkpoint,
             c.events_applied  AS applied,
             (SELECT coalesce(max(global_position), 0) FROM events) AS head,
             (SELECT count(*) FROM events e
               WHERE (e.tx_id, e.global_position) > (c.tx_id, c.global_position)) AS lag
        FROM projection_checkpoints c
       WHERE c.name = ${PROJECTION_NAME}`.execute(this.db);
    const row = result.rows[0];
    if (!row) throw new Error('projection checkpoint row is missing');
    return {
      name: PROJECTION_NAME,
      checkpointPosition: Number(row.checkpoint),
      headPosition: Number(row.head),
      lag: Number(row.lag),
      eventsApplied: Number(row.applied),
    };
  }

  /**
   * Replays the entire log into an empty read model, in a single transaction. Readers of the read model
   * block on the TRUNCATE until the rebuild commits (they never observe a half-built projection).
   */
  async rebuild(): Promise<RebuildResult> {
    const started = Date.now();
    const replayed = await this.db.transaction().execute(async (trx) => {
      await this.lockCheckpoint(trx, false); // waits for any in-flight batch, then excludes new ones
      await sql`TRUNCATE wallet_transactions, wallet_balances`.execute(trx);
      await sql`UPDATE projection_checkpoints
                   SET tx_id = '0'::xid8, global_position = 0, events_applied = 0
                 WHERE name = ${PROJECTION_NAME}`.execute(trx);
      let total = 0;
      let checkpoint: Checkpoint = { txId: '0', position: 0 };
      for (;;) {
        const applied = await this.applyBatch(trx, checkpoint);
        if (applied === 0) return total;
        total += applied;
        checkpoint = await this.readCheckpoint(trx);
      }
    });
    return { eventsReplayed: replayed, durationMs: Date.now() - started };
  }

  private async lockCheckpoint(
    trx: Transaction<Database>,
    skipLocked: boolean,
  ): Promise<Checkpoint | null> {
    const result = skipLocked
      ? await sql<{ tx_id: string; position: number }>`
          SELECT tx_id::text AS tx_id, global_position AS position
            FROM projection_checkpoints WHERE name = ${PROJECTION_NAME}
             FOR UPDATE SKIP LOCKED`.execute(trx)
      : await sql<{ tx_id: string; position: number }>`
          SELECT tx_id::text AS tx_id, global_position AS position
            FROM projection_checkpoints WHERE name = ${PROJECTION_NAME}
             FOR UPDATE`.execute(trx);
    const row = result.rows[0];
    return row ? { txId: row.tx_id, position: Number(row.position) } : null;
  }

  private async readCheckpoint(trx: Transaction<Database>): Promise<Checkpoint> {
    const result = await sql<{ tx_id: string; position: number }>`
      SELECT tx_id::text AS tx_id, global_position AS position
        FROM projection_checkpoints WHERE name = ${PROJECTION_NAME}`.execute(trx);
    const row = result.rows[0];
    if (!row) throw new Error('projection checkpoint row is missing');
    return { txId: row.tx_id, position: Number(row.position) };
  }

  private async applyBatch(trx: Transaction<Database>, checkpoint: Checkpoint): Promise<number> {
    const result = await sql<{
      global_position: number;
      event_id: string;
      stream_id: string;
      version: number;
      type: string;
      data: Record<string, unknown>;
      metadata: Record<string, unknown>;
      occurred_at: Date;
      tx_text: string;
    }>`
      SELECT global_position, event_id, stream_id, version, type, data, metadata, occurred_at,
             tx_id::text AS tx_text
        FROM events
       WHERE (tx_id, global_position) > (${checkpoint.txId}::text::xid8, ${checkpoint.position}::bigint)
         AND tx_id < pg_snapshot_xmin(pg_current_snapshot())
       -- qualified on purpose: a bare 	x_id would resolve to a text output column and sort lexicographically
       ORDER BY events.tx_id, events.global_position
       LIMIT ${this.options.batchSize}`.execute(trx);
    const rows = result.rows;
    const last = rows[rows.length - 1];
    if (!last) return 0;

    for (const row of rows) await this.apply(trx, toStoredEvent(row as never));

    await sql`UPDATE projection_checkpoints
                 SET tx_id = ${last.tx_text}::text::xid8,
                     global_position = ${last.global_position}::bigint,
                     events_applied = events_applied + ${rows.length}
               WHERE name = ${PROJECTION_NAME}`.execute(trx);
    return rows.length;
  }

  private async apply(trx: Transaction<Database>, event: StoredEvent): Promise<void> {
    const change = toReadModelChange(event);
    switch (change.kind) {
      case 'open':
        await trx
          .insertInto('wallet_balances')
          .values({
            wallet_id: change.walletId,
            owner_name: change.ownerName,
            currency: change.currency,
            balance: 0,
            status: 'open',
            version: event.version,
            opened_at: event.occurredAt,
            updated_at: event.occurredAt,
          })
          .execute();
        return;
      case 'balance': {
        const updated = await trx
          .updateTable('wallet_balances')
          .set({
            balance: sql<number>`balance + ${change.delta}`,
            version: event.version,
            updated_at: event.occurredAt,
          })
          .where('wallet_id', '=', change.walletId)
          .returning('balance')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('wallet_transactions')
          .values({
            position: event.globalPosition,
            wallet_id: change.walletId,
            type: change.transactionType,
            amount: Math.abs(change.delta),
            balance_after: updated.balance,
            counterparty_wallet_id: change.counterpartyWalletId,
            reference: change.reference,
            occurred_at: event.occurredAt,
          })
          .onConflict((oc) => oc.column('position').doNothing())
          .execute();
        return;
      }
      case 'status':
        await trx
          .updateTable('wallet_balances')
          .set({ status: change.status, version: event.version, updated_at: event.occurredAt })
          .where('wallet_id', '=', change.walletId)
          .execute();
        return;
    }
  }
}
