/**
 * Audit phase C: change-password re-issues session; wrong password stays 401
 * invalid_credentials without wiping unrelated sessions.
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

const PASSWORD = 'AuditPhaseC99!';
const NEW_PASSWORD = 'AuditPhaseCNew99!';

const consents = {
  TERMS: true,
  DATA_PROCESSING: true,
  CHILD_DATA: true,
  EMAIL_NOTIFICATIONS: false,
  MARKETING: false,
  ANALYTICS: false
};

describe('Audit phase C password session', { skip: !(await dbReady()) }, () => {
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
      await prisma.session.deleteMany({
        where: { user: { workspaceId: testWorkspaceId } }
      });
      await prisma.userConsent.deleteMany({
        where: { user: { workspaceId: testWorkspaceId } }
      });
      await prisma.user.deleteMany({ where: { workspaceId: testWorkspaceId } });
      await prisma.workspace.delete({ where: { id: testWorkspaceId } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  it('wrong current password returns 401 invalid_credentials', async () => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const email = `phase-c-bad-${id}@test.coparentes.app`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Phase C',
        email,
        password: PASSWORD,
        workspaceName: 'Rodzina Phase C',
        consents
      }
    });
    assert.equal(register.status, 201, JSON.stringify(register.json));
    testWorkspaceId = register.json.workspace.id;
    const token = register.json.token;

    const bad = await request(server, 'POST', '/api/auth/password', {
      headers: { Authorization: `Bearer ${token}` },
      body: {
        currentPassword: 'WrongPassword9!',
        newPassword: NEW_PASSWORD
      }
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.json?.error, 'invalid_credentials');

    const still = await request(server, 'GET', '/api/auth/session', {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(still.status, 200, JSON.stringify(still.json));
  });

  it('successful password change returns a usable new session token', async () => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const email = `phase-c-ok-${id}@test.coparentes.app`;
    const register = await request(server, 'POST', '/api/auth/register', {
      body: {
        name: 'Phase C Ok',
        email,
        password: PASSWORD,
        workspaceName: 'Rodzina Phase C Ok',
        consents
      }
    });
    assert.equal(register.status, 201, JSON.stringify(register.json));
    testWorkspaceId = register.json.workspace.id;
    const token = register.json.token;

    const changed = await request(server, 'POST', '/api/auth/password', {
      headers: { Authorization: `Bearer ${token}` },
      body: {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD
      }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.equal(changed.json.success, true);
    assert.ok(changed.json.token);
    assert.notEqual(changed.json.token, token);

    const withOld = await request(server, 'GET', '/api/auth/session', {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(withOld.status, 401);
    assert.equal(withOld.json?.error, 'invalid_session');

    const withNew = await request(server, 'GET', '/api/auth/session', {
      headers: { Authorization: `Bearer ${changed.json.token}` }
    });
    assert.equal(withNew.status, 200, JSON.stringify(withNew.json));
  });
});
