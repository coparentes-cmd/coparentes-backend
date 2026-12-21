import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireParentRole } from '../middleware/rbac.js';
import {
  FLAG_AI_ASSISTANT,
  getAiAssistantState,
  requestLooksLikeBrowser,
  rewriteDraftForUser,
  setAiAssistantConsent
} from '../services/ai_assistant.service.js';
import { isFeatureEnabledForWorkspace } from '../services/feature_flags.service.js';

const router = express.Router();

router.use(requireAuth);

async function flagOr404(req, res) {
  const workspaceId = req.user?.workspaceId;
  if (!workspaceId) {
    res.status(404).json({ error: 'not_found' });
    return false;
  }
  const enabled = await isFeatureEnabledForWorkspace(FLAG_AI_ASSISTANT, workspaceId);
  if (!enabled) {
    res.status(404).json({ error: 'not_found' });
    return false;
  }
  return true;
}

function mobileParentOrReject(req, res) {
  if (requestLooksLikeBrowser(req)) {
    res.status(403).json({ error: 'ai_mobile_only' });
    return false;
  }
  const platform = String(req.headers['x-client-platform'] || '')
    .trim()
    .toLowerCase();
  if (platform !== 'ios' && platform !== 'android') {
    res.status(403).json({ error: 'ai_mobile_only' });
    return false;
  }
  if (req.user.role !== 'parentA' && req.user.role !== 'parentB') {
    res.status(403).json({ error: 'forbidden' });
    return false;
  }
  return true;
}

router.get('/assistant', async (req, res, next) => {
  try {
    if (!(await flagOr404(req, res))) {
      return;
    }
    if (!mobileParentOrReject(req, res)) {
      return;
    }
    const state = await getAiAssistantState(req.user.id);
    return res.json(state);
  } catch (error) {
    return next(error);
  }
});

router.patch('/assistant', requireParentRole, async (req, res, next) => {
  try {
    if (!(await flagOr404(req, res))) {
      return;
    }
    if (!mobileParentOrReject(req, res)) {
      return;
    }
    const data = z.object({ granted: z.boolean() }).parse(req.body);
    const state = await setAiAssistantConsent({
      userId: req.user.id,
      granted: data.granted
    });
    return res.json(state);
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/rewrite', requireParentRole, async (req, res, next) => {
  try {
    const data = z
      .object({
        text: z.string().max(8000)
      })
      .parse(req.body);
    const result = await rewriteDraftForUser({
      user: req.user,
      text: data.text,
      req
    });
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ suggestion: result.suggestion });
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

export default router;
