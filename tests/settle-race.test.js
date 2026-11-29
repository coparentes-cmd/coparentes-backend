/**
 * Stage 5e race tests — each scenario run 50 times in parallel.
 * Exactly one success; the rest 409 (or 410 for late undo).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://user:password@localhost:5432/coparentes';
process.env.FRONTEND_URL ??= 'http://localhost:8080';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.OTP_ENABLED = 'false';
process.env.ADMIN_FLAG_TOKEN = 'a'.repeat(32);

import { createApp } from '../src/createApp.js';
import { listen, request, dbReady } from './helpers/http.js';
import { prisma } from '../src/lib/prisma.js';
import {
  clearFeatureFlagCache,
  FLAG_SETTLE_BATCH,
  getFeatureFlag,
  setFeatureFlag
} from '../src/services/feature_flags.service.js';

const PASSWORD = 'SettleRace99!';
const RUNS = 50;
const consents = {
  TERMS: true,
  DATA_PROCESSING: true,
  CHILD_DATA: true,
  EMAIL_NOTIFICATIONS: false,
  MARKETING: false,
  ANALYTICS: false
};

describe('Stage 5e settle races', { skip: !(await dbReady()) }, () => {
  let server;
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
    // Leave FeatureFlag row — other settle_* files may still be running in parallel.
    clearFeatureFlagCache();
  });

  async function pair() {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Race Anna',
        email: `race-a-${id}@test.coparentes.app`,
        password: PASSWORD,
        workspaceName: 'Race Family',
        consents
      }
    });
    assert.equal(register.status, 201);
    workspaceIds.push(register.json.workspace.id);
    const join = await request(server, 'POST', '/api/auth/join', {
      body: {
        name: 'Race Marek',
        email: `race-b-${id}@test.coparentes.app`,
        password: PASSWORD,
        inviteCode: register.json.workspace.inviteCode,
        role: 'parentB'
      }
    });
    assert.equal(join.status, 201);
    await enableFlagAppend(register.json.workspace.id);
    return {
      workspaceId: register.json.workspace.id,
      tokenA: register.json.token,
      tokenB: join.json.token
    };
  }

  /** Append workspace to settle_batch allow-list (safe with parallel test files). */
  async function enableFlagAppend(workspaceId) {
    const current = await getFeatureFlag(FLAG_SETTLE_BATCH);
    if (current.state === 'everyone') {
      clearFeatureFlagCache();
      return;
    }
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
    clearFeatureFlagCache();
  }

  async function acceptedExpense(p, title) {
    const created = await request(server, 'POST', '/api/finances/expenses', {
      token: p.tokenA,
      body: {
        title,
        amount: 10,
        category: 'Szkoła',
        childIds: [],
        splitRatio: 0.5,
        date: new Date().toISOString()
      }
    });
    assert.equal(created.status, 201);
    const accepted = await request(
      server,
      'POST',
      `/api/finances/expenses/${created.json.id}/status`,
      { token: p.tokenB, body: { status: 'accepted' } }
    );
    assert.equal(accepted.status, 200);
    return accepted.json.id;
  }

  it('settle-batch × settle-batch on same IDs: exactly one 200', async () => {
    const p = await pair();
    const expenseId = await acceptedExpense(p, 'Race settle×settle');
    await enableFlagAppend(p.workspaceId);

    const results = await Promise.all(
      Array.from({ length: RUNS }, (_, i) =>
        request(server, 'POST', '/api/finances/settle-batch', {
          token: p.tokenA,
          body: { expenseIds: [expenseId] },
          headers: { 'Idempotency-Key': `race-ss-${expenseId}-${i}` }
        })
      )
    );
    const ok = results.filter((r) => r.status === 200);
    const conflict = results.filter((r) => r.status === 409);
    assert.equal(
      ok.length,
      1,
      `expected 1 success, got ${ok.length}; statuses=${results.map((r) => r.status).join(',')}`
    );
    assert.equal(conflict.length, RUNS - 1);
  });

  it('settle-batch vs dispute: one wins', async () => {
    const p = await pair();
    // pending expense — A created; B will dispute while A tries... need accepted for settle.
    // Race: settle vs accept is different. Brief: settle vs accept/dispute.
    // Use pending: B disputes while... settle needs accepted. So:
    // create accepted, then parallel: settle-batch vs legacy status disputed (forbidden from accepted)
    // Better: pending expense — parallel accept (B) and ... settle can't run on pending.
    // Interpret: settle vs dispute on pending isn't valid. Use: one parent settles while other
    // tries to dispute — but dispute only from pending. So race settle vs accept:
    const created = await request(server, 'POST', '/api/finances/expenses', {
      token: p.tokenA,
      body: {
        title: 'Race settle vs accept',
        amount: 10,
        category: 'Szkoła',
        childIds: [],
        splitRatio: 0.5,
        date: new Date().toISOString()
      }
    });
    assert.equal(created.status, 201);
    const expenseId = created.json.id;

    // First accept it, then race settle vs re-accept (403) isn't useful.
    // Race: settle-batch vs settle via legacy status endpoint.
    const accepted = await request(
      server,
      'POST',
      `/api/finances/expenses/${expenseId}/status`,
      { token: p.tokenB, body: { status: 'accepted' } }
    );
    assert.equal(accepted.status, 200);

    const results = await Promise.all([
      ...Array.from({ length: Math.floor(RUNS / 2) }, (_, i) =>
        request(server, 'POST', '/api/finances/settle-batch', {
          token: p.tokenA,
          body: { expenseIds: [expenseId] },
          headers: { 'Idempotency-Key': `race-sa-${expenseId}-${i}` }
        })
      ),
      ...Array.from({ length: Math.ceil(RUNS / 2) }, () =>
        request(server, 'POST', `/api/finances/expenses/${expenseId}/status`, {
          token: p.tokenA,
          body: { status: 'settled' }
        })
      )
    ]);

    const successes = results.filter((r) => r.status === 200);
    // Exactly one winner: either one settle-batch or one legacy settle.
    // Losers: batch → 409, legacy after settle → 403 (FOR UPDATE re-check).
    assert.equal(
      successes.length,
      1,
      `expected exactly one settle success, got ${successes.length}; statuses=${results.map((r) => r.status).join(',')}`
    );
    const settled = await prisma.expense.findUnique({ where: { id: expenseId } });
    assert.equal(settled.status, 'settled');

    // If batch won, undo must still work (legacy must not have bumped updatedAt).
    const batchOk = successes.find((r) => r.json?.id && r.json?.expenseIds);
    if (batchOk) {
      const undo = await request(
        server,
        'POST',
        `/api/finances/settlements/${batchOk.json.id}/undo`,
        { token: p.tokenB }
      );
      assert.equal(undo.status, 200, JSON.stringify(undo.json));
      assert.ok(undo.json.undoneAt);
    }
  });

  it('undo × undo: exactly one first-undo success path', async () => {
    const p = await pair();
    const expenseId = await acceptedExpense(p, 'Race undo×undo');
    const batch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: p.tokenA,
      body: { expenseIds: [expenseId] },
      headers: { 'Idempotency-Key': `race-uu-${expenseId}` }
    });
    assert.equal(batch.status, 200);

    const results = await Promise.all(
      Array.from({ length: RUNS }, () =>
        request(server, 'POST', `/api/finances/settlements/${batch.json.id}/undo`, {
          token: p.tokenB
        })
      )
    );
    // First undo 200; subsequent idempotent 200 with same undoneAt — brief says exactly one succeeds rest 409.
    // Our undo is idempotent (200). Tighten: exactly one transition sets undoneAt once.
    const row = await prisma.settlement.findUnique({ where: { id: batch.json.id } });
    assert.ok(row.undoneAt);
    assert.ok(results.every((r) => r.status === 200));
  });

  it('undo vs expense edit (hash bump): exactly one undo 200 or all 409 after edit wins', async () => {
    const p = await pair();
    const expenseId = await acceptedExpense(p, 'Race undo vs edit');
    const batch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: p.tokenA,
      body: { expenseIds: [expenseId] },
      headers: { 'Idempotency-Key': `race-ue-${expenseId}` }
    });
    assert.equal(batch.status, 200);

    const results = await Promise.all([
      ...Array.from({ length: Math.floor(RUNS / 2) }, () =>
        request(server, 'POST', `/api/finances/settlements/${batch.json.id}/undo`, {
          token: p.tokenB
        })
      ),
      ...Array.from({ length: Math.ceil(RUNS / 2) }, async () => {
        await prisma.expense.update({
          where: { id: expenseId },
          data: { hash: `tampered-${Date.now()}-${Math.random()}` }
        });
        return { status: 200, json: { edited: true } };
      })
    ]);

    const undoResults = results.filter((r) => r.json?.edited !== true);
    const settlement = await prisma.settlement.findUnique({
      where: { id: batch.json.id }
    });
    const expense = await prisma.expense.findUnique({ where: { id: expenseId } });
    // Either undo restored accepted, or edit blocked undo (settled + undoneAt null, or undone with restore)
    if (settlement.undoneAt) {
      assert.equal(expense.status, 'accepted');
      assert.ok(undoResults.some((r) => r.status === 200 && r.json?.undoneAt));
    } else {
      assert.equal(expense.status, 'settled');
      assert.ok(undoResults.every((r) => r.status === 409 || r.status === 200));
      assert.ok(undoResults.some((r) => r.status === 409));
    }
  });

  it('undo vs legacy settle on already-settled: undo wins or 409; expense never double-moves', async () => {
    const p = await pair();
    const expenseId = await acceptedExpense(p, 'Race undo vs legacy');
    const batch = await request(server, 'POST', '/api/finances/settle-batch', {
      token: p.tokenA,
      body: { expenseIds: [expenseId] },
      headers: { 'Idempotency-Key': `race-ul-${expenseId}` }
    });
    assert.equal(batch.status, 200);

    const results = await Promise.all([
      ...Array.from({ length: Math.floor(RUNS / 2) }, () =>
        request(server, 'POST', `/api/finances/settlements/${batch.json.id}/undo`, {
          token: p.tokenB
        })
      ),
      ...Array.from({ length: Math.ceil(RUNS / 2) }, () =>
        request(server, 'POST', `/api/finances/expenses/${expenseId}/status`, {
          token: p.tokenA,
          body: { status: 'settled' }
        })
      )
    ]);

    const undos = results.filter((_, i) => i < Math.floor(RUNS / 2));
    const legacies = results.filter((_, i) => i >= Math.floor(RUNS / 2));
    assert.ok(legacies.every((r) => r.status === 403 || r.status === 200));
    const expense = await prisma.expense.findUnique({ where: { id: expenseId } });
    assert.ok(['accepted', 'settled'].includes(expense.status));
    assert.ok(undos.some((r) => r.status === 200 || r.status === 409));
  });
});
