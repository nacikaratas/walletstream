import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp } from '../../src/create-app';
import { TestDb, startTestDb } from '../support/env';

describe('HTTP API', () => {
  let t: TestDb;
  let app: INestApplication;
  const api = () => request(app.getHttpServer());

  async function newWallet(ownerName = 'Ada', currency = 'EUR'): Promise<string> {
    const res = await api().post('/wallets').send({ ownerName, currency }).expect(201);
    return res.body.walletId as string;
  }

  beforeAll(async () => {
    t = await startTestDb();
    app = await createApp({ config: t.config, db: t.db, services: t, logger: false });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await t.stop();
  });

  it('opens a wallet, deposits and withdraws', async () => {
    const id = await newWallet();
    const dep = await api()
      .post(`/wallets/${id}/deposit`)
      .send({ amount: 10_000, reference: 'salary' })
      .expect(200);
    expect(dep.body).toMatchObject({ balance: 10_000, version: 2, replayed: false });
    const wd = await api().post(`/wallets/${id}/withdraw`).send({ amount: 2_500 }).expect(200);
    expect(wd.body.balance).toBe(7_500);
  });

  it('maps domain errors to statuses with one error shape', async () => {
    const id = await newWallet();
    const overdraft = await api().post(`/wallets/${id}/withdraw`).send({ amount: 1 }).expect(422);
    expect(overdraft.body.error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await api().post(`/wallets/${id}/deposit`).send({ amount: -5 }).expect(400);
    await api().post(`/wallets/${id}/deposit`).send({ amount: 1.5 }).expect(400);
    await api().post('/wallets').send({ ownerName: 'X', currency: 'euro' }).expect(400);
    await api().get('/wallets/not-a-uuid').expect(400);
    await api()
      .post('/wallets/00000000-0000-4000-8000-000000000000/deposit')
      .send({ amount: 5 })
      .expect(404);
    await api().post(`/wallets/${id}/freeze`).send({ reason: 'review' }).expect(200);
    const frozen = await api().post(`/wallets/${id}/deposit`).send({ amount: 5 }).expect(409);
    expect(frozen.body.error.code).toBe('WALLET_NOT_OPERABLE');
  });

  it('Idempotency-Key makes retries safe', async () => {
    const id = await newWallet();
    const first = await api()
      .post(`/wallets/${id}/deposit`)
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 700 })
      .expect(200);
    const retry = await api()
      .post(`/wallets/${id}/deposit`)
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 700 })
      .expect(200);
    expect(first.body.replayed).toBe(false);
    expect(retry.body).toMatchObject({ replayed: true, balance: 700 });
    const events = await api().get(`/wallets/${id}/events`).expect(200);
    expect(events.body.filter((e: { type: string }) => e.type === 'MoneyDeposited')).toHaveLength(
      1,
    );
  });

  it('transfers between wallets atomically', async () => {
    const a = await newWallet('Ada');
    const b = await newWallet('Bob');
    await api().post(`/wallets/${a}/deposit`).send({ amount: 5_000 }).expect(200);
    const res = await api()
      .post('/transfers')
      .send({ fromWalletId: a, toWalletId: b, amount: 1_200, reference: 'rent' })
      .expect(200);
    expect(res.body.from.balance).toBe(3_800);
    expect(res.body.to.balance).toBe(1_200);
    const c = await newWallet('Cem', 'TRY');
    const mismatch = await api()
      .post('/transfers')
      .send({ fromWalletId: a, toWalletId: c, amount: 1 })
      .expect(422);
    expect(mismatch.body.error.code).toBe('CURRENCY_MISMATCH');
  });

  it('serves reads from the projection, or from the event store with ?consistent=true', async () => {
    const id = await newWallet();
    await api().post(`/wallets/${id}/deposit`).send({ amount: 900 }).expect(200);

    // CQRS: the projection has not run yet, the event store already knows
    const consistent = await api().get(`/wallets/${id}?consistent=true`).expect(200);
    expect(consistent.body).toMatchObject({ balance: 900, source: 'event-store' });
    await api().get(`/wallets/${id}`).expect(404);

    await t.projector.drain();
    const eventual = await api().get(`/wallets/${id}`).expect(200);
    expect(eventual.body).toMatchObject({ balance: 900, source: 'projection' });

    const txs = await api().get(`/wallets/${id}/transactions`).expect(200);
    expect(txs.body).toHaveLength(1);
    expect(txs.body[0]).toMatchObject({ type: 'deposit', amount: 900, balanceAfter: 900 });
    const list = await api().get('/wallets?limit=5').expect(200);
    expect(list.body.length).toBeGreaterThan(0);
  });

  it('time travel by version and by timestamp', async () => {
    const id = await newWallet();
    await api().post(`/wallets/${id}/deposit`).send({ amount: 1_000 }).expect(200);
    await new Promise((r) => setTimeout(r, 30));
    const between = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 30));
    await api().post(`/wallets/${id}/withdraw`).send({ amount: 400 }).expect(200);

    expect((await api().get(`/wallets/${id}/at?version=2`).expect(200)).body.balance).toBe(1_000);
    expect((await api().get(`/wallets/${id}/at?version=3`).expect(200)).body.balance).toBe(600);
    expect((await api().get(`/wallets/${id}/at?at=${between}`).expect(200)).body.balance).toBe(
      1_000,
    );
    await api().get(`/wallets/${id}/at`).expect(400);
    await api().get(`/wallets/${id}/at?at=${between}&version=2`).expect(400);
    await api().get(`/wallets/${id}/at?at=2001-01-01T00:00:00Z`).expect(404);
  });

  it('exposes projection status and an admin rebuild', async () => {
    await t.projector.drain();
    const status = await api().get('/admin/projections').expect(200);
    expect(status.body).toMatchObject({ name: 'wallets', lag: 0 });
    const rebuilt = await api().post('/admin/projections/rebuild').expect(200);
    expect(rebuilt.body.eventsReplayed).toBe(status.body.eventsApplied);
    await api().get('/health').expect(200);
  });
});
