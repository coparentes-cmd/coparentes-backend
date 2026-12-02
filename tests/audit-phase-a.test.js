/**
 * Audit phase A: payload 413, child invite redaction, atomic swap respond.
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

const PASSWORD = 'AuditPhaseA99!';

const consents = {
  TERMS: true,
  DATA_PROCESSING: true,
  CHILD_DATA: true,
  EMAIL_NOTIFICATIONS: false,
  MARKETING: false,
  ANALYTICS: false
};

describe('Audit phase A', { skip: !(await dbReady()) }, () => {
  /** @type {import('node:http').Server} */
  let server;
  /** @type {string | null} */
  let testWorkspaceId = null;

  before(async () => {
    server = await listen(createApp());
  });

  after(async () => {
    server?.close();
    if (testWorkspaceId) {
      await prisma.swapRequest.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.custodySlot.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.custodySchedule.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.expense.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.session.deleteMany({
        where: { user: { workspaceId: testWorkspaceId } }
      });
      await prisma.userConsent.deleteMany({
        where: { user: { workspaceId: testWorkspaceId } }
      });
      await prisma.child.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.user.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.workspace.delete({ where: { id: testWorkspaceId } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  it('oversized JSON body returns 413 payload_too_large', async () => {
    const huge = 'x'.repeat(9 * 1024 * 1024);
    const res = await request(server, 'POST', '/api/documents', {
      body: { title: 'too-big', category: 'Shared', contentBase64: huge },
      // no token — body parser runs first
    });
    assert.equal(res.status, 413, JSON.stringify(res.json));
    assert.equal(res.json?.error, 'payload_too_large');
  });

  it('child session and /workspace/current redact invite codes', async () => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const emailA = `phase-a-a-${id}@test.coparentes.app`;

    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Phase A Anna',
        email: emailA,
        password: PASSWORD,
        workspaceName: 'Rodzina Phase A',
        consents
      }
    });
    assert.equal(register.status, 201, JSON.stringify(register.json));
    testWorkspaceId = register.json.workspace.id;
    const tokenA = register.json.token;
    assert.ok(register.json.workspace.inviteCode);

    const addChild = await request(server, 'POST', '/api/workspace/children', {
      token: tokenA,
      body: {
        name: 'Zosia PhaseA',
        dateOfBirth: '2015-06-15T12:00:00.000Z'
      }
    });
    assert.equal(addChild.status, 201, JSON.stringify(addChild.json));
    const childInvite = addChild.json.inviteCode;
    assert.ok(childInvite);

    const childJoin = await request(server, 'POST', '/api/auth/child/access', {
      body: {
        childInviteCode: childInvite,
        dateOfBirth: '2015-06-15T12:00:00.000Z',
        password: 'ChildPhaseA99!',
        name: 'Zosia PhaseA'
      }
    });
    assert.equal(childJoin.status, 201, JSON.stringify(childJoin.json));
    const childToken = childJoin.json.token;
    assert.ok(childToken);

    assert.equal(childJoin.json.workspace.inviteCode, null);
    assert.equal(childJoin.json.workspace.childInviteCode, null);
    assert.equal(childJoin.json.workspace.inviteCodeExpiresAt, null);
    for (const child of childJoin.json.workspace.children ?? []) {
      assert.equal(child.inviteCode, null);
    }

    const current = await request(server, 'GET', '/api/workspace/current', {
      token: childToken
    });
    assert.equal(current.status, 200, JSON.stringify(current.json));
    assert.equal(current.json.inviteCode, null);
    assert.equal(current.json.childInviteCode, null);

    const parentCurrent = await request(server, 'GET', '/api/workspace/current', {
      token: tokenA
    });
    assert.equal(parentCurrent.status, 200);
    assert.ok(parentCurrent.json.inviteCode);
  });

  it('parallel swap accept: one 200, one 409, slots swapped once', async () => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const emailA = `swap-a-${id}@test.coparentes.app`;
    const emailB = `swap-b-${id}@test.coparentes.app`;

    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Swap Anna',
        email: emailA,
        password: PASSWORD,
        workspaceName: 'Rodzina Swap Atomic',
        consents
      }
    });
    assert.equal(register.status, 201, JSON.stringify(register.json));
    testWorkspaceId = register.json.workspace.id;
    const tokenA = register.json.token;

    const join = await request(server, 'POST', '/api/auth/join', {
      body: {
        name: 'Swap Marek',
        email: emailB,
        password: PASSWORD,
        inviteCode: register.json.workspace.inviteCode
      }
    });
    assert.equal(join.status, 201, JSON.stringify(join.json));
    const tokenB = join.json.token;

    const schedule = await request(server, 'POST', '/api/calendar/schedules', {
      token: tokenA,
      body: {
        patternType: 'weekAlternating',
        startDate: '2026-06-01T12:00:00.000Z',
        weekA: {
          monday: 'parentA',
          tuesday: 'parentA',
          wednesday: 'parentA',
          thursday: 'parentA',
          friday: 'parentA',
          saturday: 'parentA',
          sunday: 'parentA'
        },
        weekB: {
          monday: 'parentB',
          tuesday: 'parentB',
          wednesday: 'parentB',
          thursday: 'parentB',
          friday: 'parentB',
          saturday: 'parentB',
          sunday: 'parentB'
        }
      }
    });
    assert.equal(schedule.status, 201, JSON.stringify(schedule.json));

    const approve = await request(
      server,
      'POST',
      `/api/calendar/schedules/${schedule.json.id}/respond`,
      { token: tokenB, body: { approve: true } }
    );
    assert.equal(approve.status, 200, JSON.stringify(approve.json));

    // 2026-06-07 = Sunday week A (parentA); 2026-06-08 = Monday week B (parentB)
    const originalDate = '2026-06-07T12:00:00.000Z';
    const proposedDate = '2026-06-08T12:00:00.000Z';
    const swap = await request(server, 'POST', '/api/calendar/swaps', {
      token: tokenA,
      body: { originalDate, proposedDate, reason: 'test' }
    });
    assert.equal(swap.status, 201, JSON.stringify(swap.json));
    const swapId = swap.json.id;

    const calBefore = await request(server, 'GET', '/api/calendar', {
      token: tokenA
    });
    const slotBefore = (calBefore.json.custodySlots ?? []).find(
      (s) => s.date.startsWith('2026-06-07')
    );
    assert.ok(slotBefore, 'expected custody slot for original date');
    assert.equal(slotBefore.custodian, 'parentA');

    const [r1, r2] = await Promise.all([
      request(server, 'POST', `/api/calendar/swaps/${swapId}/respond`, {
        token: tokenB,
        body: { status: 'accepted' }
      }),
      request(server, 'POST', `/api/calendar/swaps/${swapId}/respond`, {
        token: tokenB,
        body: { status: 'accepted' }
      })
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409], JSON.stringify({ r1: r1.json, r2: r2.json }));
    const conflict = r1.status === 409 ? r1 : r2;
    assert.equal(conflict.json.error, 'swap_not_pending');

    const calAfter = await request(server, 'GET', '/api/calendar', {
      token: tokenA
    });
    const slotAfter = (calAfter.json.custodySlots ?? []).find(
      (s) => s.date.startsWith('2026-06-07')
    );
    assert.ok(slotAfter, 'expected custody slot after swap');
    assert.equal(slotAfter.custodian, 'parentB');
    assert.notEqual(slotAfter.custodian, slotBefore.custodian);

    const third = await request(server, 'POST', `/api/calendar/swaps/${swapId}/respond`, {
      token: tokenB,
      body: { status: 'rejected' }
    });
    assert.equal(third.status, 409);
  });

  it('createExpense with same clientExpenseId is idempotent', async () => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const email = `exp-idemp-${id}@test.coparentes.app`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Idemp Parent',
        email,
        password: PASSWORD,
        workspaceName: 'Rodzina Idemp',
        consents
      }
    });
    assert.equal(register.status, 201);
    testWorkspaceId = register.json.workspace.id;
    const token = register.json.token;
    const clientExpenseId = `local_exp_${id}`;

    const body = {
      title: 'Test idemp',
      amount: 42.5,
      currency: 'PLN',
      category: 'Szkoła',
      childIds: [],
      splitRatio: 0.5,
      date: '2026-06-01T12:00:00.000Z',
      clientExpenseId
    };
    const first = await request(server, 'POST', '/api/finances/expenses', {
      token,
      body
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.id, clientExpenseId);

    const second = await request(server, 'POST', '/api/finances/expenses', {
      token,
      body
    });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.equal(second.json.id, clientExpenseId);

    const count = await prisma.expense.count({
      where: { workspaceId: testWorkspaceId, id: clientExpenseId }
    });
    assert.equal(count, 1);
  });
});
