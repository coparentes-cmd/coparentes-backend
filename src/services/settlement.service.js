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
  error.code = message;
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

function toIsoUtc(value) {
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString();
}

function sameUpdatedAt(a, b) {
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (Number.isNaN(ta) || Number.isNaN(tb)) return String(a) === String(b);
  // Postgres TIMESTAMP(3) vs JS: allow 1ms skew from round-trip
  return Math.abs(ta - tb) <= 1;
}

function snapshotExpense(row) {
  return {
    id: row.id,
    status: row.status,
    hash: row.hash,
    updatedAt: toIsoUtc(row.updatedAt)
  };
}

function sameIdSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((id, i) => id === right[i]);
}

function parseSnapshot(raw) {
  // Shape: { pre: ExpenseSnap[], post: ExpenseSnap[] } (Stage 5e B2)
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.pre)) {
    return {
      pre: raw.pre,
      post: Array.isArray(raw.post) ? raw.post : []
    };
  }
  // Legacy array-only (pre) — treat post as empty → undo will 409 unless migrated
  if (Array.isArray(raw)) {
    return { pre: raw, post: [] };
  }
  return { pre: [], post: [] };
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
      // Same key + different body → 409 (B2)
      if (!sameIdSet(existing.expenseIds, uniqueIds)) {
        throw conflict(uniqueIds, 'idempotency_body_mismatch');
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

      const currencies = new Set(locked.map((r) => r.currency || 'PLN'));
      if (currencies.size > 1) {
        throw conflict(
          locked.map((r) => r.id),
          'currency_mismatch'
        );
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

      const pre = locked.map(snapshotExpense);
      const currency = locked[0].currency || 'PLN';
      const total = roundMoney(locked.reduce((sum, r) => sum + Number(r.amount), 0));

      for (const row of locked) {
        try {
          await applySettleToExpense(row.id, tx);
        } catch (err) {
          if (err?.code === 'forbidden_status_transition') {
            throw conflict([row.id]);
          }
          throw err;
        }
      }

      // Post-settle identity for "unchanged since settle" (B2)
      const after = await tx.$queryRaw`
        SELECT id, status, hash, "updatedAt"
        FROM "Expense"
        WHERE "workspaceId" = ${workspaceId}
          AND id IN (${Prisma.join(uniqueIds)})
        FOR UPDATE
      `;
      const post = after.map(snapshotExpense);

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
          preSettleSnapshot: { pre, post }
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
        if (!sameIdSet(existing.expenseIds, uniqueIds)) {
          throw conflict(uniqueIds, 'idempotency_body_mismatch');
        }
        return { settlement: serializeSettlement(existing), replayed: true };
      }
    }
    throw error;
  }
}

/**
 * Undo within 60 minutes (server clock). Either parent of the workspace.
 * Allowed while now − createdAt ≤ 60 min (exactly 60:00 still OK; > 60 → 410).
 * Restores pre-settle snapshot only if current row still matches post-settle snapshot.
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
    const { pre, post } = parseSnapshot(row.preSettleSnapshot);
    const postById = new Map(post.map((s) => [s.id, s]));
    const preById = new Map(pre.map((s) => [s.id, s]));

    const locked = await tx.$queryRaw`
      SELECT id, status, hash, "updatedAt"
      FROM "Expense"
      WHERE "workspaceId" = ${workspaceId}
        AND id IN (${Prisma.join(expenseIds)})
      FOR UPDATE
    `;

    const conflicting = [];
    for (const exp of locked) {
      const postSnap = postById.get(exp.id);
      const preSnap = preById.get(exp.id);
      if (!postSnap || !preSnap) {
        conflicting.push(exp.id);
        continue;
      }
      // Unchanged since settle = still matches post-settle snapshot (status/hash/updatedAt)
      if (
        exp.status !== postSnap.status ||
        exp.hash !== postSnap.hash ||
        !sameUpdatedAt(exp.updatedAt, postSnap.updatedAt)
      ) {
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
      const snap = preById.get(exp.id);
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

/**
 * Pure balance helper (tests + reports): only `accepted`.
 * Effect = amount * splitRatio (other parent's share); viewer paid → +share.
 */
export function signedBalanceFromExpenses(expenses, viewerId) {
  let sum = 0;
  for (const e of expenses) {
    if (e.status !== 'accepted') continue;
    const share = roundMoney(Number(e.amount) * Number(e.splitRatio ?? 0.5));
    const paidBy = e.paidById ?? e.paidBy;
    sum += paidBy === viewerId ? share : -share;
  }
  return roundMoney(sum);
}

/**
 * Recompute create-shaped integrity hash for an expense row (read-only report).
 * Matches createExpense payload fields; uses stored createdAt ISO and current status
 * only when status is still pending (create-time). For accepted/settled/disputed,
 * verify against create-time shape with status forced to pending (settle does not
 * rewrite hash) — i.e. hash must equal createIntegrityHash of pending-shaped payload
 * rebuilt from current non-status fields + createdAt.
 */
export function recomputeExpenseCreateHash(row, childIds, createIntegrityHash, decryptTitle, decryptNote) {
  const payload = {
    workspaceId: row.workspaceId,
    title: decryptTitle(row.title),
    amount: roundMoney(row.amount),
    currency: row.currency ?? 'PLN',
    category: row.category,
    childIds,
    paidById: row.paidById,
    splitRatio: row.splitRatio,
    date: row.date instanceof Date ? row.date.toISOString() : String(row.date),
    receiptUrl: row.receiptUrl ?? null,
    status: 'pending',
    note: decryptNote(row.note),
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt)
  };
  return createIntegrityHash(payload);
}

export { UNDO_WINDOW_MS, snapshotExpense, serializeSettlement, sameIdSet, parseSnapshot };
