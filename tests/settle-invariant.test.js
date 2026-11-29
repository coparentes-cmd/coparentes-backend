/**
 * Stage 5e property-based: 500 random add/accept/dispute/settle/undo sequences.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://user:password@localhost:5432/coparentes';
process.env.FRONTEND_URL ??= 'http://localhost:8080';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.OTP_ENABLED = 'false';

import { createApp } from '../src/createApp.js';
import { listen, request, dbReady } from './helpers/http.js';
import { prisma } from '../src/lib/prisma.js';
import {
  clearFeatureFlagCache,
  FLAG_SETTLE_BATCH,
  getFeatureFlag,
  setFeatureFlag
} from '../src/services/feature_flags.service.js';
import { signedBalanceFromExpenses } from '../src/services/settlement.service.js';

const PASSWORD = 'SettleInv99!';
const STEPS = 500;
const consents = {
  TERMS: true,
  DATA_PROCESSING: true,
  CHILD_DATA: true,
  EMAIL_NOTIFICATIONS: false,
  MARKETING: false,
  ANALYTICS: false
};

function mulberry32(a) {
  return function rand() {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Stage 5e settle invariant', { skip: !(await dbReady()) }, () => {
  let server;
  let workspaceId;

  before(async () => {
    server = await listen(createApp());
  });

  after(async () => {
    server?.close();
    if (workspaceId) {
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

  it('500 random sequences: undo restores balance and snapshot', async () => {
    const id = `${Date.now()}_inv`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Inv Anna',
        email: `inv-a-${id}@test.coparentes.app`,
        password: PASSWORD,
        workspaceName: 'Inv Family',
        consents
      }
    });
    assert.equal(register.status, 201);
    workspaceId = register.json.workspace.id;
    const join = await request(server, 'POST', '/api/auth/join', {
      body: {
        name: 'Inv Marek',
        email: `inv-b-${id}@test.coparentes.app`,
        password: PASSWORD,
        inviteCode: register.json.workspace.inviteCode,
        role: 'parentB'
      }
    });
    assert.equal(join.status, 201);
    const tokenA = register.json.token;
    const tokenB = join.json.token;
    const userAId = register.json.user.id;

    {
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

    const rand = mulberry32(42);
    /** @type {string[]} */
    let pending = [];
    /** @type {string[]} */
    let accepted = [];
    /** @type {string[]} */
    let openSettlements = [];

    for (let step = 0; step < STEPS; step += 1) {
      const roll = rand();
      if (roll < 0.35 || (pending.length === 0 && accepted.length === 0)) {
        const created = await request(server, 'POST', '/api/finances/expenses', {
          token: tokenA,
          body: {
            title: `inv-${step}`,
            amount: Math.round((rand() * 90 + 10) * 100) / 100,
            category: 'Szkoła',
            childIds: [],
            splitRatio: 0.5,
            date: new Date().toISOString()
          }
        });
        assert.equal(created.status, 201);
        pending.push(created.json.id);
        continue;
      }

      if (roll < 0.55 && pending.length > 0) {
        const expenseId = pending[Math.floor(rand() * pending.length)];
        if (rand() < 0.7) {
          const res = await request(
            server,
            'POST',
            `/api/finances/expenses/${expenseId}/status`,
            { token: tokenB, body: { status: 'accepted' } }
          );
          if (res.status === 200) {
            pending = pending.filter((id) => id !== expenseId);
            accepted.push(expenseId);
          }
        } else {
          const res = await request(
            server,
            'POST',
            `/api/finances/expenses/${expenseId}/status`,
            { token: tokenB, body: { status: 'disputed', note: 'spór' } }
          );
          if (res.status === 200) {
            pending = pending.filter((id) => id !== expenseId);
          }
        }
        continue;
      }

      if (roll < 0.8 && accepted.length > 0) {
        const n = 1 + Math.floor(rand() * Math.min(3, accepted.length));
        const ids = accepted.slice(0, n);
        const before = await prisma.expense.findMany({ where: { workspaceId } });
        const snaps = Object.fromEntries(
          before
            .filter((e) => ids.includes(e.id))
            .map((e) => [e.id, { status: e.status, hash: e.hash }])
        );

        const res = await request(server, 'POST', '/api/finances/settle-batch', {
          token: tokenA,
          body: { expenseIds: ids },
          headers: { 'Idempotency-Key': `inv-${step}-${ids.join('-')}` }
        });
        if (res.status === 200) {
          accepted = accepted.filter((id) => !ids.includes(id));
          openSettlements.push({
            id: res.json.id,
            ids,
            // Balance of ONLY the settled ids (workspace-wide balance drifts when
            // create/accept/dispute runs between settle and undo).
            balanceBefore: signedBalanceFromExpenses(
              before.filter((e) => ids.includes(e.id)),
              userAId
            ),
            snaps
          });
        }
        continue;
      }

      if (openSettlements.length > 0) {
        const entry = openSettlements[Math.floor(rand() * openSettlements.length)];
        const res = await request(
          server,
          'POST',
          `/api/finances/settlements/${entry.id}/undo`,
          { token: tokenB }
        );
        if (res.status === 200 && res.json.undoneAt) {
          const after = await prisma.expense.findMany({ where: { workspaceId } });
          const balanceAfter = signedBalanceFromExpenses(
            after.filter((e) => entry.ids.includes(e.id)),
            userAId
          );
          assert.equal(balanceAfter, entry.balanceBefore);
          for (const id of entry.ids) {
            const row = after.find((e) => e.id === id);
            assert.ok(row);
            assert.equal(row.status, entry.snaps[id].status);
            assert.equal(row.hash, entry.snaps[id].hash);
            if (!accepted.includes(id) && row.status === 'accepted') {
              accepted.push(id);
            }
          }
          openSettlements = openSettlements.filter((s) => s.id !== entry.id);
        }
      }
    }

    // Final integrity: every expense has a non-empty hash
    const all = await prisma.expense.findMany({ where: { workspaceId } });
    for (const row of all) {
      assert.ok(row.hash && row.hash.length >= 8);
    }
  });
});
