/**
 * AI assistant helpers + HTTP gates. Anthropic is always stubbed.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

process.env.DATABASE_URL ??= 'postgresql://user:password@localhost:5432/coparentes';
process.env.FRONTEND_URL ??= 'http://localhost:8080';
process.env.NODE_ENV = 'test';
process.env.OTP_ENABLED = 'false';
process.env.SEED_DEMO_DATA = 'false';
process.env.INTEGRITY_SECRET = 'test-integrity-secret';
process.env.ANTHROPIC_API_KEY = 'test-key-not-real';

const {
  warsawDayKey,
  requestLooksLikeBrowser,
  sanitizeRewrite,
  AI_REWRITE_MAX_CHARS,
  setRewriteClientForTests
} = await import('../src/services/ai_assistant.service.js');
const { createApp } = await import('../src/createApp.js');
const { listen, request, dbReady } = await import('./helpers/http.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createWorkspace } = await import('../src/services/workspace.js');
const { createSessionForUser } = await import('../src/services/session.js');
const { setFeatureFlag, clearFeatureFlagCache } = await import(
  '../src/services/feature_flags.service.js'
);

describe('ai assistant helpers', () => {
  it('formats Europe/Warsaw calendar day as YYYY-MM-DD', () => {
    const key = warsawDayKey(new Date('2026-12-21T23:30:00.000Z'));
    assert.match(key, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('treats Origin header as a browser request', () => {
    assert.equal(requestLooksLikeBrowser({ headers: { origin: 'https://getcoparentes.app' } }), true);
    assert.equal(requestLooksLikeBrowser({ headers: {} }), false);
  });

  it('rejects empty or commentary model output', () => {
    assert.equal(sanitizeRewrite(''), null);
    assert.equal(sanitizeRewrite('Jako AI proponuję: cześć'), null);
    assert.equal(sanitizeRewrite('Proszę o odbiór o 16.'), 'Proszę o odbiór o 16.');
  });

  it('caps draft length', () => {
    assert.equal(AI_REWRITE_MAX_CHARS > 0, true);
  });
});

describe('AI assistant API', { skip: !(await dbReady()) }, () => {
  /** @type {import('node:http').Server} */
  let server;
  let workspaceId;
  let parentToken;
  let childToken;
  let parentId;

  before(async () => {
    setRewriteClientForTests(async () => 'Czy możemy ustalić odbiór o 16?');
    server = await listen(createApp());
    const passwordHash = await bcrypt.hash('Password1234!', 12);
    const workspace = await createWorkspace({ name: 'AI Family' });
    workspaceId = workspace.id;

    const parent = await prisma.user.create({
      data: {
        workspaceId,
        name: 'Parent AI',
        email: `ai-parent-${Date.now()}@example.com`,
        passwordHash,
        role: 'parentA',
        billingStatus: 'trialing',
        trialStartedAt: new Date(),
        trialEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000)
      }
    });
    parentId = parent.id;
    parentToken = await createSessionForUser(parent.id);

    const child = await prisma.user.create({
      data: {
        workspaceId,
        name: 'Child AI',
        email: `ai-child-${Date.now()}@example.com`,
        passwordHash,
        role: 'child'
      }
    });
    childToken = await createSessionForUser(child.id);

    await setFeatureFlag({ name: 'ai_assistant', state: 'everyone' });
    clearFeatureFlagCache();
  });

  after(async () => {
    setRewriteClientForTests(null);
    server?.close();
    await prisma.aiRewriteUsage.deleteMany({ where: { userId: parentId } }).catch(() => {});
    await prisma.aiAssistantConsent.deleteMany({ where: { userId: parentId } }).catch(() => {});
    await prisma.session.deleteMany({ where: { user: { workspaceId } } });
    await prisma.user.deleteMany({ where: { workspaceId } });
    await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => {});
    await setFeatureFlag({ name: 'ai_assistant', state: 'off' });
    clearFeatureFlagCache();
    await prisma.$disconnect();
  });

  const mobileHeaders = { 'X-Client-Platform': 'ios' };

  it('flag OFF returns 404', async () => {
    await setFeatureFlag({ name: 'ai_assistant', state: 'off' });
    clearFeatureFlagCache();
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Oddaj dziecko' }
    });
    assert.equal(res.status, 404);
    await setFeatureFlag({ name: 'ai_assistant', state: 'everyone' });
    clearFeatureFlagCache();
  });

  it('rejects browser Origin even with ios header', async () => {
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: { ...mobileHeaders, Origin: 'https://getcoparentes.app' },
      body: { text: 'Oddaj dziecko' }
    });
    assert.equal(res.status, 403);
  });

  it('rejects missing mobile platform header', async () => {
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      body: { text: 'Oddaj dziecko' }
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'ai_mobile_only');
  });

  it('rejects child', async () => {
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: childToken,
      headers: mobileHeaders,
      body: { text: 'Hej' }
    });
    assert.equal(res.status, 403);
  });

  it('rejects rewrite without consent', async () => {
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Oddaj dziecko natychmiast' }
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'ai_consent_required');
  });

  it('grant stores grantedAt and rewrite returns stub text', async () => {
    const grant = await request(server, 'PATCH', '/api/ai/assistant', {
      token: parentToken,
      headers: mobileHeaders,
      body: { granted: true }
    });
    assert.equal(grant.status, 200);
    assert.equal(grant.json.enabled, true);
    assert.equal(typeof grant.json.grantedAt, 'string');

    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Oddaj dziecko natychmiast' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.suggestion, 'Czy możemy ustalić odbiór o 16?');
  });

  it('revoke stores revokedAt and blocks rewrite', async () => {
    const revoke = await request(server, 'PATCH', '/api/ai/assistant', {
      token: parentToken,
      headers: mobileHeaders,
      body: { granted: false }
    });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.json.enabled, false);
    assert.equal(typeof revoke.json.revokedAt, 'string');

    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Oddaj dziecko' }
    });
    assert.equal(res.status, 403);
  });

  it('starts trial when billingStatus is none then allows rewrite', async () => {
    await prisma.user.update({
      where: { id: parentId },
      data: { billingStatus: 'none', trialStartedAt: null, trialEndsAt: null }
    });
    await request(server, 'PATCH', '/api/ai/assistant', {
      token: parentToken,
      headers: mobileHeaders,
      body: { granted: true }
    });
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Możemy przesunąć odbiór?' }
    });
    assert.equal(res.status, 200);
    const user = await prisma.user.findUnique({ where: { id: parentId } });
    assert.equal(user.billingStatus, 'trialing');
  });

  it('rejects expired billing', async () => {
    await prisma.user.update({
      where: { id: parentId },
      data: { billingStatus: 'expired' }
    });
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Możemy przesunąć odbiór?' }
    });
    assert.equal(res.status, 403);
    await prisma.user.update({
      where: { id: parentId },
      data: {
        billingStatus: 'trialing',
        trialEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000)
      }
    });
  });

  it('rejects the 31st rewrite in a Warsaw calendar day', async () => {
    const dayKey = warsawDayKey();
    await prisma.aiRewriteUsage.upsert({
      where: { userId_dayKey: { userId: parentId, dayKey } },
      create: { userId: parentId, dayKey, count: 30 },
      update: { count: 30 }
    });
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'Możemy przesunąć odbiór?' }
    });
    assert.equal(res.status, 429);
    await prisma.aiRewriteUsage.deleteMany({ where: { userId: parentId } });
  });

  it('rejects overly long drafts', async () => {
    const res = await request(server, 'POST', '/api/ai/rewrite', {
      token: parentToken,
      headers: mobileHeaders,
      body: { text: 'a'.repeat(AI_REWRITE_MAX_CHARS + 1) }
    });
    assert.equal(res.status, 400);
  });
});
