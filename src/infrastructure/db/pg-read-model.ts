import { Kysely } from 'kysely';
import { ReadModel, TransactionView, WalletView } from '../../application/ports';
import { Database } from './schema';

/** Query side of CQRS: plain reads from the denormalised projection tables. Eventually consistent. */
export class PgReadModel implements ReadModel {
  constructor(private readonly db: Kysely<Database>) {}

  async listWallets(limit: number): Promise<WalletView[]> {
    const rows = await this.db
      .selectFrom('wallet_balances')
      .selectAll()
      .orderBy('opened_at', 'desc')
      .limit(limit)
      .execute();
    return rows.map(toWalletView);
  }

  async getWallet(walletId: string): Promise<WalletView | null> {
    const row = await this.db
      .selectFrom('wallet_balances')
      .selectAll()
      .where('wallet_id', '=', walletId)
      .executeTakeFirst();
    return row ? toWalletView(row) : null;
  }

  async transactions(walletId: string, limit: number): Promise<TransactionView[]> {
    const rows = await this.db
      .selectFrom('wallet_transactions')
      .selectAll()
      .where('wallet_id', '=', walletId)
      .orderBy('position', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      position: r.position,
      walletId: r.wallet_id,
      type: r.type,
      amount: r.amount,
      balanceAfter: r.balance_after,
      counterpartyWalletId: r.counterparty_wallet_id,
      reference: r.reference,
      occurredAt: r.occurred_at,
    }));
  }
}

function toWalletView(r: {
  wallet_id: string;
  owner_name: string;
  currency: string;
  balance: number;
  status: 'open' | 'frozen' | 'closed';
  version: number;
  opened_at: Date;
  updated_at: Date;
}): WalletView {
  return {
    walletId: r.wallet_id,
    ownerName: r.owner_name,
    currency: r.currency,
    balance: r.balance,
    status: r.status,
    version: r.version,
    openedAt: r.opened_at,
    updatedAt: r.updated_at,
  };
}
