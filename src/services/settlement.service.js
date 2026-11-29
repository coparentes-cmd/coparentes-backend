import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { writeAuditLog } from './audit_log.service.js';
import {
  FLAG_SETTLE_BATCH,
  isFeatureEnabledForWorkspace
} from './feature_flags.service.js';
import {
  applySettleToExpense,
  assertActorMaySettleExpense
} from './finances.js';

const UNDO_WINDOW_MS = 60 * 60 * 1000;

function roundMoney(amount) {
  return Math.round(Number(amount) * 100) / 100;
}

function conflict(conflictingIds, message = 'settle_conflict') {
  const error = new Error(message);
  error.code = 'settle_conflict';
  error.conflictingIds = conflictingIds;
  error.status = 409;
  return error;
}

function gone(message = 'rozliczenie jest ostateczne') {
  const error = new Error(message);
  error.code = 'settlement_final';
  error.status = 410;
  return error;
}

function flagOff() {
  const error = new Error('not_found');
  error.code = 'not_found';
  error.status = 404;
  return error;
}

function snapshotExpense(row) {
  return {
    id: row.id,
    status: row.status,
    hash: row.hash,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt)
  };
}

function serializeSettlement(row) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    expenseIds: row.expenseIds,
    total: row.total,
    currency: row.currency,
    undoneAt: row.undoneAt ? row.undoneAt.toISOString() : null,
    undoneById: row.undoneById ?? null,
    undoExpiresAt: new Date(row.createdAt.getTime() + UNDO_WINDOW_MS).toISOString()
  };
}

async function assertFlagOn(workspaceId) {
  const on = await isFeatureEnabledForWorkspace(FLAG_SETTLE_BATCH, workspaceId);
  if (!on) throw flagOff();
}

/**
 * POST settle-batch. Payer-only for every expense (same FSM as legacy settle).
 */
export async function settleBatch({
  workspaceId,
  actorUserId,
  expenseIds,
  idempotencyKey
}) {
  await assertFlagOn(workspaceId);

  const uniqueIds = [...new Set((expenseIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    const error = new Error('invalid_request');
    error.code = 'invalid_request';
    error.status = 400;
    throw error;
  }

  if (idempotencyKey) {
    const existing = await prisma.settlement.findUnique({
      where: { idempotencyKey }
    });
    if (existing) {
      if (existing.workspaceId !== workspaceId) {
        throw conflict([idempotencyKey], 'idempotency_key_conflict');
      }
      return { settlement: serializeSettlement(existing), replayed: true };
    }
  }

  try {
    const settlement = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw`
        SELECT id, status, "paidById", hash, "updatedAt", amount, currency
        FROM "Expense"
        WHERE "workspaceId" = ${workspaceId}
          AND id IN (${Prisma.join(uniqueIds)})
        FOR UPDATE
      `;

      if (locked.length !== uniqueIds.length) {
        const found = new Set(locked.map((r) => r.id));
        const missing = uniqueIds.filter((id) => !found.has(id));
        throw conflict(missing, 'expense_not_found');
      }

      const conflicting = [];
      for (const row of locked) {
        if (row.status !== 'accepted') {
          conflicting.push(row.id);
          continue;
        }
        try {
          assertActorMaySettleExpense(row, actorUserId);
        } catch {
          conflicting.push(row.id);
        }
      }
      if (conflicting.length > 0) {
        throw conflict(conflicting);
      }

      const preSettleSnapshot = locked.map(snapshotExpense);
      const currency = locked[0].currency || 'PLN';
      const total = roundMoney(locked.reduce((sum, r) => sum + Number(r.amount), 0));

      for (const row of locked) {
        await applySettleToExpense(row.id, tx);
      }

      const key =
        idempotencyKey ||
        `auto:${workspaceId}:${uniqueIds.slice().sort().join(',')}:${Date.now()}:${Math.random()}`;

      const created = await tx.settlement.create({
        data: {
          workspaceId,
          createdById: actorUserId,
          expenseIds: uniqueIds,
          total,
          currency,
          idempotencyKey: key,
          preSettleSnapshot
        }
      });

      await writeAuditLog(
        {
          workspaceId,
          actorUserId,
          action: 'settle_batch',
          entityType: 'Settlement',
          entityId: created.id,
          meta: { expenseIds: uniqueIds, total, currency }
        },
        tx
      );

      return created;
    });

    return { settlement: serializeSettlement(settlement), replayed: false };
  } catch (error) {
    if (error?.code === 'P2002' && idempotencyKey) {
      const existing = await prisma.settlement.findUnique({
        where: { idempotencyKey }
      });
      if (existing && existing.workspaceId === workspaceId) {
        return { settlement: serializeSettlement(existing), replayed: true };
      }
    }
    throw error;
  }
}

/**
 * Undo within 60 minutes (server clock). Either parent of the workspace.
 * Restores byte-identical status/hash/updatedAt from preSettleSnapshot when unchanged since settle.
 */
export async function undoSettlement({
  workspaceId,
  actorUserId,
  settlementId,
  now = new Date()
}) {
  await assertFlagOn(workspaceId);

  const settlement = await prisma.settlement.findFirst({
    where: { id: settlementId, workspaceId }
  });
  if (!settlement) {
    throw flagOff();
  }

  if (settlement.undoneAt) {
    return { settlement: serializeSettlement(settlement), replayed: true };
  }

  if (now.getTime() - settlement.createdAt.getTime() > UNDO_WINDOW_MS) {
    throw gone();
  }

  const actor = await prisma.user.findFirst({
    where: { id: actorUserId, workspaceId, deletedAt: null }
  });
  if (!actor || (actor.role !== 'parentA' && actor.role !== 'parentB')) {
    const error = new Error('forbidden');
    error.code = 'forbidden';
    error.status = 403;
    throw error;
  }

  const updated = await prisma.$transaction(async (tx) => {
    const lockedSettlement = await tx.$queryRaw`
      SELECT id, "undoneAt", "expenseIds", "preSettleSnapshot", "createdAt"
      FROM "Settlement"
      WHERE id = ${settlementId} AND "workspaceId" = ${workspaceId}
      FOR UPDATE
    `;
    const row = lockedSettlement[0];
    if (!row) throw flagOff();
    if (row.undoneAt) {
      return tx.settlement.findUniqueOrThrow({ where: { id: settlementId } });
    }
    if (now.getTime() - new Date(row.createdAt).getTime() > UNDO_WINDOW_MS) {
      throw gone();
    }

    const expenseIds = row.expenseIds;
    const snapshot = row.preSettleSnapshot;
    const byId = new Map(
      (Array.isArray(snapshot) ? snapshot : []).map((s) => [s.id, s])
    );

    const locked = await tx.$queryRaw`
      SELECT id, status, hash, "updatedAt"
      FROM "Expense"
      WHERE "workspaceId" = ${workspaceId}
        AND id IN (${Prisma.join(expenseIds)})
      FOR UPDATE
    `;

    const conflicting = [];
    for (const exp of locked) {
      const snap = byId.get(exp.id);
      if (!snap) {
        conflicting.push(exp.id);
        continue;
      }
      // After settle the row should still be settled with the same hash.
      // updatedAt may advance on settle — compare post-settle identity via status+hash;
      // "changed since settle" = not settled OR hash differs from snapshot hash
      // (snapshot captured pre-settle hash; settle does not change hash).
      if (exp.status !== 'settled' || exp.hash !== snap.hash) {
        conflicting.push(exp.id);
      }
    }
    if (locked.length !== expenseIds.length) {
      const found = new Set(locked.map((e) => e.id));
      for (const id of expenseIds) {
        if (!found.has(id)) conflicting.push(id);
      }
    }
    if (conflicting.length > 0) {
      throw conflict([...new Set(conflicting)], 'undo_conflict');
    }

    for (const exp of locked) {
      const snap = byId.get(exp.id);
      await tx.$executeRaw`
        UPDATE "Expense"
        SET status = CAST(${snap.status} AS "ExpenseStatus"),
            hash = ${snap.hash},
            "updatedAt" = ${new Date(snap.updatedAt)}
        WHERE id = ${exp.id}
      `;
    }

    const undone = await tx.settlement.update({
      where: { id: settlementId },
      data: {
        undoneAt: now,
        undoneById: actorUserId
      }
    });

    await writeAuditLog(
      {
        workspaceId,
        actorUserId,
        action: 'settle_undo',
        entityType: 'Settlement',
        entityId: settlementId,
        meta: { expenseIds }
      },
      tx
    );

    return undone;
  });

  return { settlement: serializeSettlement(updated), replayed: false };
}

export async function listSettlements({ workspaceId }) {
  await assertFlagOn(workspaceId);
  const rows = await prisma.settlement.findMany({
    where: { workspaceId },
    orderBy: { createdAt: 'desc' }
  });
  return rows.map(serializeSettlement);
}

/** Pure balance helper for invariant tests: accepted ∪ settled, full amount signed for viewer. */
export function signedBalanceFromExpenses(expenses, viewerId) {
  let sum = 0;
  for (const e of expenses) {
    if (e.status !== 'accepted' && e.status !== 'settled') continue;
    sum += e.paidById === viewerId || e.paidBy === viewerId ? Number(e.amount) : -Number(e.amount);
  }
  return roundMoney(sum);
}

export { UNDO_WINDOW_MS, snapshotExpense, serializeSettlement };
