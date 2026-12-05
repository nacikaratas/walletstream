import { Kysely, Selectable } from 'kysely';
import { AppendRequest, EventStore } from '../../application/ports';
import { ConcurrencyError } from '../../domain/errors';
import { StoredEvent, WalletEvent } from '../../domain/events';
import { Database, EventsTable } from './schema';

const UNIQUE_VIOLATION = '23505';
const CONSTRAINTS_MEANING_LOST_RACE = new Set(['events_stream_version_uq', 'events_command_uq']);

const COLUMNS = [
  'global_position',
  'event_id',
  'stream_id',
  'version',
  'type',
  'data',
  'metadata',
  'occurred_at',
] as const;

export function toStoredEvent(
  row: Pick<Selectable<EventsTable>, (typeof COLUMNS)[number]>,
): StoredEvent {
  return {
    globalPosition: row.global_position,
    eventId: row.event_id,
    streamId: row.stream_id,
    version: row.version,
    type: row.type as StoredEvent['type'],
    data: row.data as WalletEvent['data'],
    metadata: row.metadata,
    occurredAt: row.occurred_at,
  };
}

export class PgEventStore implements EventStore {
  constructor(private readonly db: Kysely<Database>) {}

  async load(streamId: string, fromVersion = 1): Promise<StoredEvent[]> {
    const rows = await this.db
      .selectFrom('events')
      .select(COLUMNS)
      .where('stream_id', '=', streamId)
      .where('version', '>=', fromVersion)
      .orderBy('version')
      .execute();
    return rows.map(toStoredEvent);
  }

  async loadUntil(
    streamId: string,
    limit: { version?: number; at?: Date },
  ): Promise<StoredEvent[]> {
    let query = this.db.selectFrom('events').select(COLUMNS).where('stream_id', '=', streamId);
    if (limit.version !== undefined) query = query.where('version', '<=', limit.version);
    if (limit.at !== undefined) query = query.where('occurred_at', '<=', limit.at);
    return (await query.orderBy('version').execute()).map(toStoredEvent);
  }

  async findByCommandId(streamId: string, commandId: string): Promise<StoredEvent[]> {
    const rows = await this.db
      .selectFrom('events')
      .select(COLUMNS)
      .where('stream_id', '=', streamId)
      // Hits the partial unique index events_command_uq (an equality implies IS NOT NULL).
      .where((eb) => eb(eb.ref('metadata', '->>').key('commandId'), '=', commandId))
      .orderBy('version')
      .execute();
    return rows.map(toStoredEvent);
  }

  /**
   * One transaction for all streams. Streams are written in a fixed (sorted) order so two transfers
   * between the same wallets in opposite directions take row-level locks in the same order: no deadlocks.
   */
  async append(requests: AppendRequest[]): Promise<StoredEvent[]> {
    const ordered = [...requests].sort((a, b) => a.streamId.localeCompare(b.streamId));
    try {
      return await this.db.transaction().execute(async (trx) => {
        const stored: StoredEvent[] = [];
        for (const request of ordered) {
          if (request.events.length === 0) continue;
          const rows = await trx
            .insertInto('events')
            .values(
              request.events.map((e, i) => ({
                stream_id: request.streamId,
                version: request.expectedVersion + i + 1,
                type: e.event.type,
                data: JSON.stringify(e.event.data),
                metadata: JSON.stringify(e.metadata ?? {}),
                occurred_at: e.occurredAt,
              })),
            )
            .returning(COLUMNS)
            .execute();
          stored.push(...rows.map(toStoredEvent));
        }
        return stored;
      });
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === UNIQUE_VIOLATION && CONSTRAINTS_MEANING_LOST_RACE.has(pg.constraint ?? '')) {
        // Version collision, or a duplicate commandId that a concurrent twin committed first.
        // Either way the handler reloads: the next pass sees the new state / the prior command.
        const first = ordered[0];
        throw new ConcurrencyError(first?.streamId ?? '', first?.expectedVersion ?? 0);
      }
      throw error;
    }
  }
}
