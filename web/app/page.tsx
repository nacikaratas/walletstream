'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  delta,
  money,
  ProjectionStatus,
  StoredEvent,
  Tx,
  WalletState,
  WalletView,
} from '../lib/api';

const CURRENCIES = ['EUR', 'USD', 'TRY'];
const toMinor = (v: string) => Math.round(parseFloat(v) * 100);

function BalanceChart({ events, version }: { events: StoredEvent[]; version: number }) {
  const w = 460;
  const h = 130;
  const pad = 8;
  const points = useMemo(() => {
    let b = 0;
    return events.map((e) => (b += delta(e)));
  }, [events]);
  if (points.length < 2) return <div className="muted">Not enough events to draw a curve yet.</div>;
  const max = Math.max(...points, 1);
  const x = (i: number) => pad + (i * (w - 2 * pad)) / (points.length - 1);
  const y = (v: number) => h - pad - (v * (h - 2 * pad)) / max;
  const line = points.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const cur = Math.min(Math.max(version, 1), points.length) - 1;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" role="img" aria-label="Balance over event versions">
      <path d={`${line} L${x(points.length - 1)},${h - pad} L${x(0)},${h - pad} Z`} fill="#1f6feb22" />
      <path d={line} fill="none" stroke="#58a6ff" strokeWidth="2" />
      <line x1={x(cur)} x2={x(cur)} y1={pad} y2={h - pad} stroke="#d29922" strokeDasharray="4 3" />
      <circle cx={x(cur)} cy={y(points[cur] ?? 0)} r="5" fill="#d29922" />
    </svg>
  );
}

export default function Page() {
  const [wallets, setWallets] = useState<WalletView[]>([]);
  const [status, setStatus] = useState<ProjectionStatus | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [txs, setTxs] = useState<Tx[]>([]);
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [consistent, setConsistent] = useState<WalletState | null>(null);
  const [travelVersion, setTravelVersion] = useState<number | null>(null);
  const [travelState, setTravelState] = useState<WalletState | null>(null);
  const [message, setMessage] = useState('');
  const [rebuilt, setRebuilt] = useState('');
  const [open, setOpen] = useState({ ownerName: '', currency: 'EUR' });
  const [amount, setAmount] = useState('50.00');
  const [transfer, setTransfer] = useState({ to: '', amount: '10.00' });

  const refresh = useCallback(async () => {
    try {
      const [w, s] = await Promise.all([
        api<WalletView[]>('GET', '/wallets?limit=100'),
        api<ProjectionStatus>('GET', '/admin/projections'),
      ]);
      setWallets(w);
      setStatus(s);
      if (selected) {
        const [t, e, c] = await Promise.all([
          api<Tx[]>('GET', `/wallets/${selected}/transactions?limit=30`),
          api<StoredEvent[]>('GET', `/wallets/${selected}/events`),
          api<WalletState>('GET', `/wallets/${selected}?consistent=true`),
        ]);
        setTxs(t);
        setEvents(e);
        setConsistent(c);
      }
      setMessage((m) => (m.startsWith('Cannot reach') ? '' : m));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return;
      setMessage(`Cannot reach the API: ${(e as Error).message}`);
    }
  }, [selected]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    setTravelVersion(null);
    setTravelState(null);
  }, [selected]);

  useEffect(() => {
    if (!selected || travelVersion === null) return;
    api<WalletState>('GET', `/wallets/${selected}/at?version=${travelVersion}`)
      .then(setTravelState)
      .catch(() => setTravelState(null));
  }, [selected, travelVersion]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMessage('');
      void refresh();
    } catch (e) {
      setMessage(`${label}: ${e instanceof ApiError ? `${e.code} — ${e.message}` : (e as Error).message}`);
    }
  };

  const sel = wallets.find((w) => w.walletId === selected);
  const currency = sel?.currency ?? consistent?.currency ?? 'EUR';
  const slider = travelVersion ?? events.length;
  const nameOf = (id: string | null) =>
    id ? (wallets.find((w) => w.walletId === id)?.ownerName ?? id.slice(0, 8)) : '';

  return (
    <main>
      <header>
        <h1>walletstream</h1>
        <span className="sub">event-sourced wallets · CQRS · replay · time travel</span>
        <div className="stats">
          <div className="stat">
            <b>{status?.headPosition ?? '–'}</b>
            <span>events in log</span>
          </div>
          <div className="stat">
            <b>{status?.eventsApplied ?? '–'}</b>
            <span>projected</span>
          </div>
          <div className={`stat ${status && status.lag > 0 ? 'warn' : ''}`}>
            <b>{status?.lag ?? '–'}</b>
            <span>projection lag</span>
          </div>
          <button
            onClick={() =>
              run('Rebuild', async () => {
                const r = await api<{ eventsReplayed: number; durationMs: number }>('POST', '/admin/projections/rebuild');
                setRebuilt(`Replayed ${r.eventsReplayed} events in ${r.durationMs} ms`);
              })
            }
          >
            Rebuild projections
          </button>
        </div>
      </header>
      {rebuilt && <div className="banner ok">{rebuilt}</div>}
      {message && <div className="banner">{message}</div>}

      <div className="grid">
        <section>
          <h2>Wallets (read model)</h2>
          <table>
            <thead>
              <tr>
                <th>Owner</th>
                <th>Balance</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {wallets.map((w) => (
                <tr key={w.walletId} className={w.walletId === selected ? 'sel' : ''} onClick={() => setSelected(w.walletId)}>
                  <td>{w.ownerName}</td>
                  <td className="mono">{money(w.balance, w.currency)}</td>
                  <td>
                    <span className={`badge ${w.status}`}>{w.status}</span>
                  </td>
                </tr>
              ))}
              {wallets.length === 0 && (
                <tr>
                  <td colSpan={3} className="muted">
                    No wallets yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <h3>Open a wallet</h3>
          <div className="form">
            <input style={{ width: 130 }} placeholder="Owner name" value={open.ownerName} onChange={(e) => setOpen({ ...open, ownerName: e.target.value })} />
            <select value={open.currency} onChange={(e) => setOpen({ ...open, currency: e.target.value })}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <button
              disabled={!open.ownerName}
              onClick={() =>
                run('Open', async () => {
                  const r = await api<{ walletId: string }>('POST', '/wallets', open);
                  setOpen({ ...open, ownerName: '' });
                  setSelected(r.walletId);
                })
              }
            >
              Open
            </button>
          </div>
        </section>

        <section>
          {!sel && !consistent ? (
            <p className="muted">Select a wallet to see its balance, history and event stream.</p>
          ) : (
            <>
              <div className="detail-head">
                <h2>{sel?.ownerName ?? consistent?.ownerName}</h2>
                <span className={`badge ${sel?.status ?? consistent?.status}`}>{sel?.status ?? consistent?.status}</span>
              </div>
              <div className="balances">
                <div>
                  <span className="muted">Projection (fast, eventually consistent)</span>
                  <div className="big mono">{sel ? money(sel.balance, currency) : '–'}</div>
                </div>
                <div>
                  <span className="muted">Event store (authoritative)</span>
                  <div className="big mono">{consistent ? money(consistent.balance, currency) : '–'}</div>
                </div>
              </div>
              <div className="form">
                <input value={amount} onChange={(e) => setAmount(e.target.value)} />
                <button onClick={() => run('Deposit', () => api('POST', `/wallets/${selected}/deposit`, { amount: toMinor(amount) }))}>Deposit</button>
                <button onClick={() => run('Withdraw', () => api('POST', `/wallets/${selected}/withdraw`, { amount: toMinor(amount) }))}>Withdraw</button>
              </div>
              <div className="form" style={{ marginTop: 8 }}>
                <select value={transfer.to} onChange={(e) => setTransfer({ ...transfer, to: e.target.value })}>
                  <option value="">transfer to…</option>
                  {wallets
                    .filter((w) => w.walletId !== selected && w.currency === currency)
                    .map((w) => (
                      <option key={w.walletId} value={w.walletId}>
                        {w.ownerName}
                      </option>
                    ))}
                </select>
                <input value={transfer.amount} onChange={(e) => setTransfer({ ...transfer, amount: e.target.value })} />
                <button
                  disabled={!transfer.to}
                  onClick={() => run('Transfer', () => api('POST', '/transfers', { fromWalletId: selected, toWalletId: transfer.to, amount: toMinor(transfer.amount) }))}
                >
                  Transfer
                </button>
                <button className="small" onClick={() => run('Freeze', () => api('POST', `/wallets/${selected}/freeze`, { reason: 'manual review' }))}>Freeze</button>
                <button className="small" onClick={() => run('Unfreeze', () => api('POST', `/wallets/${selected}/unfreeze`))}>Unfreeze</button>
              </div>
              <h3>Transaction history (projection)</h3>
              <table className="compact">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Type</th>
                    <th>Amount</th>
                    <th>Balance after</th>
                    <th>With</th>
                  </tr>
                </thead>
                <tbody>
                  {txs.map((t) => (
                    <tr key={t.position}>
                      <td className="mono muted">{t.position}</td>
                      <td>{t.type.replace('_', ' ')}</td>
                      <td className="mono">{money(t.amount, currency)}</td>
                      <td className="mono">{money(t.balanceAfter, currency)}</td>
                      <td>{nameOf(t.counterpartyWalletId) || t.reference || ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>

        <section>
          <h2>Event stream &amp; time travel</h2>
          {events.length === 0 ? (
            <p className="muted">The wallet&apos;s events appear here.</p>
          ) : (
            <>
              <BalanceChart events={events} version={slider} />
              <input
                type="range"
                min={1}
                max={events.length}
                value={slider}
                onChange={(e) => setTravelVersion(Number(e.target.value))}
                style={{ width: '100%' }}
                aria-label="Event version"
              />
              <div className="travel">
                <span className="muted">As of version {slider}</span>
                <b className="mono">{money(travelState?.balance ?? consistent?.balance ?? 0, currency)}</b>
                <span className="muted">{travelState?.status ?? ''}</span>
              </div>
              <ol className="timeline mono">
                {events.map((e) => (
                  <li key={e.version} className={e.version === slider ? 'cur' : ''} onClick={() => setTravelVersion(e.version)}>
                    <b>v{e.version}</b> {e.type}
                    {typeof e.data.amount === 'number' ? ` ${money(e.data.amount, currency)}` : ''}
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
