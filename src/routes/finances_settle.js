import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireParentRole } from '../middleware/rbac.js';
import { entityIdSchema, parseEntityId } from '../utils/ids.js';
import {
  listSettlements,
  settleBatch,
  undoSettlement
} from '../services/settlement.service.js';

const router = express.Router();

router.use(requireAuth);

function handleSettleError(error, res, next) {
  if (error?.status === 404 || error?.code === 'not_found') {
    return res.status(404).json({ error: 'not_found' });
  }
  if (error?.status === 409 || error?.code === 'settle_conflict') {
    return res.status(409).json({
      error: error.code || 'settle_conflict',
      conflictingIds: error.conflictingIds || []
    });
  }
  if (error?.status === 410 || error?.code === 'settlement_final') {
    return res.status(410).json({ error: 'settlement_final', message: error.message });
  }
  if (
    error?.status === 403 ||
    error?.code === 'forbidden' ||
    error?.code === 'forbidden_status_transition'
  ) {
    return res.status(403).json({
      error: error.code || 'forbidden'
    });
  }
  if (error?.status === 400 || error?.code === 'invalid_request' || error?.name === 'ZodError') {
    return res.status(400).json({ error: 'invalid_request' });
  }
  return next(error);
}

router.post('/settle-batch', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      expenseIds: z.array(entityIdSchema).min(1).max(200)
    });
    const data = schema.parse(req.body);
    const idempotencyKey = req.get('Idempotency-Key')?.trim() || null;

    const result = await settleBatch({
      workspaceId: req.user.workspaceId,
      actorUserId: req.user.id,
      expenseIds: data.expenseIds,
      idempotencyKey
    });

    return res.status(200).json(result.settlement);
  } catch (error) {
    return handleSettleError(error, res, next);
  }
});

router.post('/settlements/:settlementId/undo', requireParentRole, async (req, res, next) => {
  try {
    const settlementId = parseEntityId(req.params.settlementId, 'settlementId');
    const result = await undoSettlement({
      workspaceId: req.user.workspaceId,
      actorUserId: req.user.id,
      settlementId
    });
    return res.status(200).json(result.settlement);
  } catch (error) {
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return handleSettleError(error, res, next);
  }
});

router.get('/settlements', requireParentRole, async (req, res, next) => {
  try {
    const settlements = await listSettlements({
      workspaceId: req.user.workspaceId
    });
    return res.json({ settlements });
  } catch (error) {
    return handleSettleError(error, res, next);
  }
});

export default router;
