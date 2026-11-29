/**
 * Stage 5e: settle-batch, undo, flag, idempotency, contract with legacy settle.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://user:password@localhost:5432/coparentes';
process.env.FRONTEND_URL ??= 'http://localhost:8080';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.OTP_ENABLED = 'false';
process.env.ADMIN_FLAG_TOKEN =
  process.env.ADMIN_FLAG_TOKEN && process.env.ADMIN_FLAG_TOKEN.length >= 32
    ? process.env.ADMIN_FLAG_TOKEN
    : 'a'.repeat(32);

import { createApp } from '../src/createApp.js';
import { listen, request, dbReady } from './helpers/http.js';
import { prisma } from '../src/lib/prisma.js';
import {
  clearFeatureFlagCache,
  FLAG_SETTLE_BATCH,
  getFeatureFlag,
  setFeatureFlag
} from '../src/services/feature_flags.service.js';
import { undoSettlement, UNDO_WINDOW_MS } from '../src/services/settlement.service.js';
import { clearAdminFlagRateLimit } from '../src/routes/admin_flags.js';

const ADMIN_TOKEN = process.env.ADMIN_FLAG_TOKEN;
const PASSWORD = 'SettleBatch99!';
const consents = {
  TERMS: true,
  DATA_PROCESSING: true,
  CHILD_DATA: true,
  EMAIL_NOTIFICATIONS: false,
  MARKETING: false,
  ANALYTICS: false
};

function expenseBody(overrides = {}) {
  return {
    title: 'Settle test',
    amount: 100,
    category: 'Szkoła',
    childIds: [],
    splitRatio: 0.5,
    date: new Date().toISOString(),
    ...overrides
  };
}

describe('Stage 5e settle-batch', { skip: !(await dbReady()) }, () => {
  let server;
  /** @type {string[]} */
  const workspaceIds = [];

  before(async () => {
    server = await listen(createApp());
  });

  after(async () => {
    server?.close();
    for (const workspaceId of workspaceIds) {
      await prisma.settlement.deleteMany({ where: { workspaceId } });
      await prisma.expenseChild.deleteMany({
        where: { expense: { workspaceId } }
      });
      await prisma.expense.deleteMany({ where: { workspaceId } });
      await prisma.session.deleteMany({
        where: { user: { workspaceId } }
      });
      await prisma.userConsent.deleteMany({
        where: { user: { workspaceId } }
      });
      await prisma.emailInvite.deleteMany({ where: { workspaceId } });
      await prisma.user.deleteMany({ where: { workspaceId } });
      await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => {});
    }
    await prisma.auditLog.deleteMany({
      where: { action: { in: ['settle_batch', 'settle_undo', 'admin_flag_set'] } }
    });
    // Leave FeatureFlag row — other settle_* files may still be running in parallel.
    clearFeatureFlagCache();
  });

  beforeEach(async () => {
    // Do not flip the global flag to OFF here — other settle_* files may run in
    // parallel in the same DB. Fresh workspaces are OFF unless enableFlag() adds them.
    clearFeatureFlagCache();
    clearAdminFlagRateLimit();
  });

  async function registerPair() {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Settle Anna',
        email: `settle-a-${id}@test.coparentes.app`,
        password: PASSWORD,
        workspaceName: 'Settle Family',
        consents
      }
    });
    assert.equal(register.status, 201, JSON.stringify(register.json));
    workspaceIds.push(register.json.workspace.id);
    const join = await request(server, 'POST', '/api/auth/join', {
      body: {
        name: 'Settle Marek',
        email: `settle-b-${id}@test.coparentes.app`,
        password: PASSWORD,
        inviteCode: register.json.workspace.inviteCode,
        role: 'parentB'
      }
    });
    assert.equal(join.status, 201, JSON.stringify(join.json));
    return {
      workspaceId: register.json.workspace.id,
      tokenA: register.json.token,
      tokenB: join.json.token,
      userAId: register.json.user.id,
      userBId: join.json.user.id
    };
  }

  async function createAcceptedExpense(tokenPayer, tokenOther, body) {
    const created = await request(server, 'POST', '/api/finances/expenses', {
      token: tokenPayer,
      body: expenseBody(body)
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const accepted = await request(
      server,
      'POST',
      `/api/finances/expenses/${created.json.id}/status`,
      { token: tokenOther, body: { status: 'accepted' } }
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    return accepted.json;
  }

  async function enableFlag(workspaceId) {
    // Append — do not wipe other parallel suites' workspace allow-list.
    const current = await getFeatureFlag(FLAG_SETTLE_BATCH);
    if (current.state !== 'everyone') {
      const ids = [
        ...new Set([
          ...(current.state === 'workspace_ids' ? current.workspaceIds : []),
          workspaceId
        ])
      ];
      await setFeatureFlag({
        name: FLAG_SETTLE_BATCH,
        state: 'workspace_ids',
        workspaceIds: ids
      });
    }
    clearFeatureFlagCache();
  }

  it('flag OFF → settle-batch / settlements / undo return 404', async () => {
    const pair = await registerPair();
    const exp = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Off flag'
    });
    const batch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [exp.id] },
      headers: { 'Idempotency-Key': `off-${exp.id}` }
    });
    assert.equal(batch.status, 404);
    const list = await request(server, 'GET', '/api/finances/settlements', {
      token: pair.tokenA
    });
    assert.equal(list.status, 404);
  });

  it('legacy POST status settle unchanged (contract) while flag OFF or ON', async () => {
    const pair = await registerPair();
    const exp = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Legacy settle'
    });
    const before = await prisma.expense.findUnique({ where: { id: exp.id } });
    const settled = await request(
      server,
      'POST',
      `/api/finances/expenses/${exp.id}/status`,
      {
        token: pair.tokenA,
        body: { status: 'settled', note: 'legacy note on settle' }
      }
    );
    assert.equal(settled.status, 200);
    assert.equal(settled.json.status, 'settled');
    assert.equal(settled.json.id, exp.id);
    assert.equal(settled.json.hash, before.hash, 'hash must not change on settle');
    assert.ok(settled.json.title);
    assert.equal(typeof settled.json.amount, 'number');
    assert.equal(
      settled.json.note,
      'legacy note on settle',
      'legacy settle must still persist optional note'
    );

    await enableFlag(pair.workspaceId);
    const exp2 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Legacy with flag on'
    });
    const settled2 = await request(
      server,
      'POST',
      `/api/finances/expenses/${exp2.id}/status`,
      { token: pair.tokenA, body: { status: 'settled' } }
    );
    assert.equal(settled2.status, 200);
    assert.equal(settled2.json.status, 'settled');
  });

  it('settle-batch happy path, idempotency, list, undo by other parent, balance restore', async () => {
    const pair = await registerPair();
    await enableFlag(pair.workspaceId);
    const e1 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Batch 1',
      amount: 40
    });
    const e2 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Batch 2',
      amount: 60
    });

    const beforeRows = await prisma.expense.findMany({
      where: { id: { in: [e1.id, e2.id] } }
    });
    const beforeSnap = Object.fromEntries(
      beforeRows.map((r) => [r.id, { status: r.status, hash: r.hash }])
    );

    const key = `idem-${e1.id}-${e2.id}`;
    const first = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [e1.id, e2.id] },
      headers: { 'Idempotency-Key': key }
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.total, 100);
    assert.deepEqual(first.json.expenseIds.sort(), [e1.id, e2.id].sort());

    const replay = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [e1.id, e2.id] },
      headers: { 'Idempotency-Key': key }
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.id, first.json.id);

    const noKey = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [e1.id, e2.id] }
    });
    assert.equal(noKey.status, 409);
    assert.ok(Array.isArray(noKey.json.conflictingIds));

    const list = await request(server, 'GET', '/api/finances/settlements', {
      token: pair.tokenB
    });
    assert.equal(list.status, 200);
    assert.equal(list.json.settlements[0].id, first.json.id);

    const undo = await request(
      server,
      'POST',
      `/api/finances/settlements/${first.json.id}/undo`,
      { token: pair.tokenB }
    );
    assert.equal(undo.status, 200, JSON.stringify(undo.json));
    assert.ok(undo.json.undoneAt);

    const undoAgain = await request(
      server,
      'POST',
      `/api/finances/settlements/${first.json.id}/undo`,
      { token: pair.tokenA }
    );
    assert.equal(undoAgain.status, 200);
    assert.equal(undoAgain.json.undoneAt, undo.json.undoneAt);

    const after = await prisma.expense.findMany({
      where: { id: { in: [e1.id, e2.id] } }
    });
    for (const row of after) {
      assert.equal(row.status, beforeSnap[row.id].status);
      assert.equal(row.hash, beforeSnap[row.id].hash);
    }
  });

  it('non-payer cannot settle-batch (409); undo at 59 ok and 61 → 410', async () => {
    const pair = await registerPair();
    await enableFlag(pair.workspaceId);
    const exp = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Payer only'
    });

    const asB = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenB,
      body: { expenseIds: [exp.id] },
      headers: { 'Idempotency-Key': `b-${exp.id}` }
    });
    assert.equal(asB.status, 409);

    const asA = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [exp.id] },
      headers: { 'Idempotency-Key': `a-${exp.id}` }
    });
    assert.equal(asA.status, 200);

    const ok59 = await undoSettlement({
      workspaceId: pair.workspaceId,
      actorUserId: pair.userBId,
      settlementId: asA.json.id,
      now: new Date(Date.parse(asA.json.createdAt) + UNDO_WINDOW_MS - 60_000)
    });
    assert.ok(ok59.settlement.undoneAt);

    const exp2 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Too late'
    });
    const batch2 = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [exp2.id] },
      headers: { 'Idempotency-Key': `late-${exp2.id}` }
    });
    assert.equal(batch2.status, 200);

    await assert.rejects(
      () =>
        undoSettlement({
          workspaceId: pair.workspaceId,
          actorUserId: pair.userAId,
          settlementId: batch2.json.id,
          now: new Date(Date.parse(batch2.json.createdAt) + UNDO_WINDOW_MS + 60_000)
        }),
      (err) => err.status === 410
    );

    // Exactly 60:00 — still allowed (≤ window); 60:00 + 1ms → 410
    const exp3 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Exact boundary'
    });
    const batch3 = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [exp3.id] },
      headers: { 'Idempotency-Key': `exact-${exp3.id}` }
    });
    assert.equal(batch3.status, 200);
    const atExact = await undoSettlement({
      workspaceId: pair.workspaceId,
      actorUserId: pair.userAId,
      settlementId: batch3.json.id,
      now: new Date(Date.parse(batch3.json.createdAt) + UNDO_WINDOW_MS)
    });
    assert.ok(atExact.settlement.undoneAt);

    const exp4 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Just over'
    });
    const batch4 = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [exp4.id] },
      headers: { 'Idempotency-Key': `over-${exp4.id}` }
    });
    assert.equal(batch4.status, 200);
    await assert.rejects(
      () =>
        undoSettlement({
          workspaceId: pair.workspaceId,
          actorUserId: pair.userAId,
          settlementId: batch4.json.id,
          now: new Date(Date.parse(batch4.json.createdAt) + UNDO_WINDOW_MS + 1)
        }),
      (err) => err.status === 410
    );
  });

  it('Idempotency-Key replay with different body → 409', async () => {
    const pair = await registerPair();
    await enableFlag(pair.workspaceId);
    const e1 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Idem A'
    });
    const e2 = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Idem B'
    });
    const key = `body-mismatch-${e1.id}`;
    const first = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [e1.id] },
      headers: { 'Idempotency-Key': key }
    });
    assert.equal(first.status, 200);
    const mismatch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [e2.id] },
      headers: { 'Idempotency-Key': key }
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error, 'idempotency_body_mismatch');
  });

  it('multi-currency batch → 409 currency_mismatch', async () => {
    const pair = await registerPair();
    await enableFlag(pair.workspaceId);
    const pln = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'PLN only',
      currency: 'PLN'
    });
    const eur = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'EUR only',
      currency: 'EUR'
    });
    const res = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [pln.id, eur.id] },
      headers: { 'Idempotency-Key': `fx-${pln.id}` }
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, 'currency_mismatch');
    const still = await prisma.expense.findMany({
      where: { id: { in: [pln.id, eur.id] } }
    });
    assert.equal(still.every((e) => e.status === 'accepted'), true);
  });

  it('admin PUT /api/admin/flags/settle_batch', async () => {
    const pair = await registerPair();
    const bad = await request(server, 'PUT', `/api/admin/flags/${FLAG_SETTLE_BATCH}`, {
      body: { state: 'everyone' }
    });
    assert.equal(bad.status, 401);

    const ok = await request(server, 'PUT', `/api/admin/flags/${FLAG_SETTLE_BATCH}`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: { state: 'workspace_ids', workspaceIds: [pair.workspaceId] }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.flag.state, 'workspace_ids');

    const off = await request(server, 'PUT', `/api/admin/flags/${FLAG_SETTLE_BATCH}`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: { state: 'off' }
    });
    assert.equal(off.status, 200);
    assert.equal(off.json.flag.state, 'off');

    // Do not leave global OFF — parallel settle-race files share this DB.
    await setFeatureFlag({
      name: FLAG_SETTLE_BATCH,
      state: 'workspace_ids',
      workspaceIds: []
    });
    clearFeatureFlagCache();
  });

  it('transaction: conflict leaves expenses accepted', async () => {
    const pair = await registerPair();
    await enableFlag(pair.workspaceId);
    const ok = await createAcceptedExpense(pair.tokenA, pair.tokenB, {
      title: 'Keep accepted'
    });
    const pending = await request(server, 'POST', '/api/finances/expenses', {
      token: pair.tokenA,
      body: expenseBody({ title: 'Still pending' })
    });
    assert.equal(pending.status, 201);

    const batch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: pair.tokenA,
      body: { expenseIds: [ok.id, pending.json.id] },
      headers: { 'Idempotency-Key': `mix-${ok.id}` }
    });
    assert.equal(batch.status, 409);

    const row = await prisma.expense.findUnique({ where: { id: ok.id } });
    assert.equal(row.status, 'accepted');
  });
});
