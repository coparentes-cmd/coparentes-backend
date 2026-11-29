#!/usr/bin/env node
/**
 * Read-only integrity report (Stage 5e).
 * Prints ONLY mismatch counts — no names, no amounts per family. Never writes.
 *
 * Usage: npm run integrity:report
 *
 * Hash recompute: create-time HMAC includes a JS `createdAt` string that is not
 * identical to Prisma's column, and receiptUrl may be rewritten after hash.
 * We therefore:
 *  - always count empty/corrupt hashes
 *  - recompute create-shaped hash only for pending expenses without receipt blob
 *    (best-effort; receipt / post-create URL updates are excluded)
 *  - always check Settlement totals and post/undo status consistency
 *  - always check signed balances are finite
 */
import { prisma } from '../src/lib/prisma.js';
import { createIntegrityHash } from '../src/utils/security.js';
import { CRYPTO_KEYS, decryptOptionalSafe } from '../src/services/crypto.service.js';
import {
  recomputeExpenseCreateHash,
  signedBalanceFromExpenses,
  parseSnapshot
} from '../src/services/settlement.service.js';

function roundMoney(amount) {
  return Math.round(Number(amount) * 100) / 100;
}

async function main() {
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL || '').hostname || '(unknown)';
    } catch {
      return '(invalid DATABASE_URL)';
    }
  })();
  console.log(`integrity:report host=${host} (read-only)`);

  let expenseHashMismatches = 0;
  let expenseHashRecomputeMismatches = 0;
  let settlementTotalMismatches = 0;
  let settlementStatusMismatches = 0;
  let balanceAnomalies = 0;
  let workspacesChecked = 0;

  const workspaces = await prisma.workspace.findMany({ select: { id: true } });
  workspacesChecked = workspaces.length;

  for (const ws of workspaces) {
    const expenses = await prisma.expense.findMany({
      where: { workspaceId: ws.id },
      include: { children: true }
    });

    for (const row of expenses) {
      if (!row.hash || typeof row.hash !== 'string' || row.hash.length < 8) {
        expenseHashMismatches += 1;
        continue;
      }

      const canRecompute =
        row.status === 'pending' && !row.receiptContentBase64;
      if (canRecompute) {
        const childIds = row.children.map((c) => c.childId);
        const recomputed = recomputeExpenseCreateHash(
          {
            ...row,
            // create used client date string → Date; ISO of stored date is closest
            date: row.date,
            createdAt: row.createdAt
          },
          childIds,
          createIntegrityHash,
          (t) => decryptOptionalSafe(t, CRYPTO_KEYS.KEY_FINANCE, ''),
          (n) => decryptOptionalSafe(n, CRYPTO_KEYS.KEY_FINANCE, null)
        );
        if (recomputed !== row.hash) {
          expenseHashRecomputeMismatches += 1;
        }
      }
    }

    const parents = await prisma.user.findMany({
      where: {
        workspaceId: ws.id,
        deletedAt: null,
        role: { in: ['parentA', 'parentB'] }
      },
      select: { id: true }
    });
    for (const p of parents) {
      const bal = signedBalanceFromExpenses(
        expenses.map((e) => ({
          status: e.status,
          amount: e.amount,
          paidById: e.paidById
        })),
        p.id
      );
      if (!Number.isFinite(bal)) balanceAnomalies += 1;
    }
    for (const e of expenses) {
      if (!Number.isFinite(Number(e.amount))) balanceAnomalies += 1;
    }

    const settlements = await prisma.settlement.findMany({
      where: { workspaceId: ws.id }
    });
    for (const s of settlements) {
      const byId = await prisma.expense.findMany({
        where: { id: { in: s.expenseIds }, workspaceId: ws.id }
      });
      const sum = roundMoney(byId.reduce((acc, e) => acc + Number(e.amount), 0));
      if (byId.length !== s.expenseIds.length || sum !== roundMoney(s.total)) {
        settlementTotalMismatches += 1;
      }

      const { pre } = parseSnapshot(s.preSettleSnapshot);
      const preById = new Map(pre.map((x) => [x.id, x]));
      if (!s.undoneAt) {
        if (byId.some((e) => e.status !== 'settled')) {
          settlementStatusMismatches += 1;
        }
      } else if (
        byId.some((e) => {
          const snap = preById.get(e.id);
          return !snap || e.status !== snap.status || e.hash !== snap.hash;
        })
      ) {
        settlementStatusMismatches += 1;
      }
    }
  }

  console.log(
    JSON.stringify({
      workspacesChecked,
      expenseHashMismatches,
      expenseHashRecomputeMismatches,
      settlementTotalMismatches,
      settlementStatusMismatches,
      balanceAnomalies
    })
  );
}

main()
  .catch((error) => {
    console.error('integrity:report failed', error?.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
