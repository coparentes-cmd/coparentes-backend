import express from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../utils/env.js';
import { writeAuditLog } from '../services/audit_log.service.js';
import { setFeatureFlag } from '../services/feature_flags.service.js';

const router = express.Router();

const adminFlagStore = new MemoryStore();

const adminFlagLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: adminFlagStore,
  message: { error: 'rate_limited' }
});

/** Test helper */
export function clearAdminFlagRateLimit() {
  adminFlagStore.resetAll();
}

function requireAdminFlagToken(req, res, next) {
  // Read live from process.env so tests/CI can set ADMIN_FLAG_TOKEN without reload.
  const token = (process.env.ADMIN_FLAG_TOKEN || env.adminFlagToken || '').trim();
  if (!token || token.length < 32) {
    return res.status(503).json({ error: 'admin_flags_unavailable' });
  }
  const header = req.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const provided = match?.[1]?.trim() || '';
  if (!provided || provided !== token) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  return next();
}

router.put('/flags/:name', adminFlagLimiter, requireAdminFlagToken, async (req, res, next) => {
  try {
    const nameSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/);
    const name = nameSchema.parse(req.params.name);
    const bodySchema = z.discriminatedUnion('state', [
      z.object({ state: z.literal('off') }),
      z.object({ state: z.literal('everyone') }),
      z.object({
        state: z.literal('workspace_ids'),
        workspaceIds: z.array(z.string().min(1)).min(1).max(100)
      })
    ]);
    const body = bodySchema.parse(req.body);

    const flag = await setFeatureFlag({
      name,
      state: body.state,
      workspaceIds: body.state === 'workspace_ids' ? body.workspaceIds : []
    });

    await writeAuditLog({
      workspaceId: null,
      actorUserId: null,
      action: 'admin_flag_set',
      entityType: 'FeatureFlag',
      entityId: name,
      meta: flag
    });

    return res.json({ ok: true, flag });
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

export default router;
