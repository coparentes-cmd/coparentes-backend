import { prisma } from '../lib/prisma.js';

const CACHE_TTL_MS = 60_000;

/** @type {Map<string, { expiresAt: number, value: { state: string, workspaceIds: string[] } }>} */
const cache = new Map();

export const FLAG_SETTLE_BATCH = 'settle_batch';

export function clearFeatureFlagCache() {
  cache.clear();
}

/**
 * @returns {Promise<{ state: 'off' | 'workspace_ids' | 'everyone', workspaceIds: string[] }>}
 */
export async function getFeatureFlag(name) {
  const now = Date.now();
  const hit = cache.get(name);
  if (hit && hit.expiresAt > now) {
    return hit.value;
  }

  const row = await prisma.featureFlag.findUnique({ where: { name } });
  const value = row
    ? {
        state: normalizeState(row.state),
        workspaceIds: Array.isArray(row.workspaceIds) ? row.workspaceIds : []
      }
    : { state: 'off', workspaceIds: [] };

  cache.set(name, { expiresAt: now + CACHE_TTL_MS, value });
  return value;
}

export async function isFeatureEnabledForWorkspace(name, workspaceId) {
  const flag = await getFeatureFlag(name);
  if (flag.state === 'everyone') return true;
  if (flag.state === 'workspace_ids') {
    return flag.workspaceIds.includes(workspaceId);
  }
  return false;
}

function normalizeState(state) {
  if (state === 'everyone' || state === 'workspace_ids' || state === 'off') {
    return state;
  }
  return 'off';
}

/**
 * Admin-only upsert. Invalidates cache for this name.
 */
export async function setFeatureFlag({ name, state, workspaceIds = [] }) {
  const normalized = normalizeState(state);
  const ids =
    normalized === 'workspace_ids'
      ? [...new Set((workspaceIds || []).filter((id) => typeof id === 'string' && id.length > 0))]
      : [];

  const row = await prisma.featureFlag.upsert({
    where: { name },
    create: {
      name,
      state: normalized,
      workspaceIds: ids
    },
    update: {
      state: normalized,
      workspaceIds: ids
    }
  });

  cache.delete(name);
  return {
    name: row.name,
    state: normalizeState(row.state),
    workspaceIds: row.workspaceIds
  };
}
