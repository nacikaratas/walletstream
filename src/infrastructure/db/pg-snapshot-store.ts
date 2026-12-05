import { Kysely } from 'kysely';
import { Snapshot, SnapshotStore } from '../../application/ports';
import { WalletState } from '../../domain/wallet';
import { Database } from './schema';

export class PgSnapshotStore implements SnapshotStore {
  constructor(private readonly db: Kysely<Database>) {}

  async latest(streamId: string): Promise<Snapshot | null> {
    // Walks the (stream_id, version) primary key backwards: one index probe.
    const row = await this.db
      .selectFrom('snapshots')
      .select(['stream_id', 'version', 'state'])
      .where('stream_id', '=', streamId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row
      ? {
          streamId: row.stream_id,
          version: row.version,
          state: row.state as unknown as WalletState,
        }
      : null;
  }

  async save(snapshot: Snapshot): Promise<void> {
    await this.db
      .insertInto('snapshots')
      .values({
        stream_id: snapshot.streamId,
        version: snapshot.version,
        state: JSON.stringify(snapshot.state),
      })
      .onConflict((oc) => oc.columns(['stream_id', 'version']).doNothing())
      .execute();
  }
}
