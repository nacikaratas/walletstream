export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

export interface WalletView {
  walletId: string;
  ownerName: string;
  currency: string;
  balance: number;
  status: 'open' | 'frozen' | 'closed';
  version: number;
  openedAt: string;
  updatedAt: string;
  source?: string;
}

export interface Tx {
  position: number;
  type: 'deposit' | 'withdrawal' | 'transfer_out' | 'transfer_in';
  amount: number;
  balanceAfter: number;
  counterpartyWalletId: string | null;
  reference: string | null;
  occurredAt: string;
}

export interface StoredEvent {
  globalPosition: number;
  streamId: string;
  version: number;
  type: string;
  data: Record<string, unknown>;
  occurredAt: string;
}

export interface WalletState {
  walletId: string;
  ownerName: string;
  currency: string;
  balance: number;
  status: string;
  version: number;
}

export interface ProjectionStatus {
  name: string;
  checkpointPosition: number;
  headPosition: number;
  lag: number;
  eventsApplied: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(method === 'POST' ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const e = json?.error;
    throw new ApiError(res.status, e?.code ?? 'ERROR', e?.message ?? res.statusText);
  }
  return json as T;
}

export const money = (minor: number, currency: string): string =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);

/** Signed effect of an event on the balance, in minor units. */
export function delta(e: StoredEvent): number {
  const amount = typeof e.data.amount === 'number' ? e.data.amount : 0;
  if (e.type === 'MoneyDeposited' || e.type === 'TransferReceived') return amount;
  if (e.type === 'MoneyWithdrawn' || e.type === 'TransferSent') return -amount;
  return 0;
}
