import { prisma } from '../lib/prisma.js';
import { createIntegrityHash } from '../utils/security.js';
import { requireEntityId } from '../utils/ids.js';
import { CRYPTO_KEYS, decryptOptionalSafe, encryptOptional } from './crypto.service.js';
import { serializeThread } from './serializers.js';
import { listParentUserIds } from './workspace.js';
import { notifyParentsOfNewMessage } from './push.service.js';
import {
  normalizeAttachments,
  parseStoredAttachments,
  serializeAttachmentsForClient
} from './messageAttachments.js';

// UWAGA: każda nowa kategoria dodana tutaj domyślnie wymaga E2E threadKeys.
// Jeśli nowa kategoria ma być kanałem systemowym (powiadomienia backendu + czat rodziców,
// bez E2E — jak SYSTEM_SCHEDULE_CATEGORY), musi zostać jawnie dodana do
// isSystemCategory() poniżej, inaczej automatyczne wiadomości do niej będą
// cicho failować w notifyXxx (błąd łapany w catch, nie widoczny bez sprawdzenia logów).
export const CATEGORY_CHANNELS = [
  'Wszystkie',
  'Szkoła',
  'Zdrowie',
  'Finanse',
  'Zmiana grafiku'
];

export const FAMILY_CATEGORY = 'Rodzina';
/** Non-E2E channel: system schedule/swap notices + parent discussion. */
export const SYSTEM_SCHEDULE_CATEGORY = 'Zmiana grafiku';

export const MESSAGE_TYPE_USER = 'user';
export const MESSAGE_TYPE_SYSTEM = 'system';

function isSystemCategory(category) {
  return category === SYSTEM_SCHEDULE_CATEGORY;
}

function threadWhereForRole(userRole) {
  if (userRole === 'child') {
    return { audience: 'family' };
  }
  return {};
}

export function canUserAccessThread(userRole, thread) {
  if (!thread) {
    return false;
  }
  if (userRole === 'child') {
    return thread.audience === 'family';
  }
  return true;
}

export function canUserSendMessage(userRole, thread) {
  if (!canUserAccessThread(userRole, thread)) {
    return false;
  }
  // System channel (Zmiana grafiku): parents may chat; children cannot.
  // Automated notices still use addSystemMessageToThread.
  if (thread.isSystemChannel) {
    return userRole === 'parentA' || userRole === 'parentB';
  }
  if (userRole === 'child') {
    return thread.audience === 'family';
  }
  return userRole === 'parentA' || userRole === 'parentB';
}

function throwInvalidThreadKeys() {
  const error = new Error('invalid_thread_keys');
  error.code = 'invalid_thread_keys';
  throw error;
}

/**
 * threadKeys must be exactly the current parentA/parentB set in the workspace (1:1).
 */
export async function assertValidParentThreadKeys(workspaceId, threadKeys) {
  if (!Array.isArray(threadKeys) || threadKeys.length === 0) {
    throwInvalidThreadKeys();
  }

  const requiredIds = await listParentUserIds(workspaceId);
  const providedIds = threadKeys.map((entry) => entry.userId);

  if (new Set(providedIds).size !== providedIds.length) {
    throwInvalidThreadKeys();
  }

  if (providedIds.length !== requiredIds.length) {
    throwInvalidThreadKeys();
  }

  const required = new Set(requiredIds);
  for (const userId of providedIds) {
    if (!required.has(userId)) {
      throwInvalidThreadKeys();
    }
  }
}

function throwThreadKeysRequired() {
  const error = new Error('thread_keys_required');
  error.code = 'thread_keys_required';
  throw error;
}

function requireThreadKeys(threadKeys) {
  if (!Array.isArray(threadKeys) || threadKeys.length === 0) {
    throwThreadKeysRequired();
  }
}

async function createThreadKeysInTx(tx, threadId, threadKeys) {
  if (!threadKeys?.length) {
    return;
  }
  await tx.threadKey.createMany({
    data: threadKeys.map((entry) => ({
      threadId,
      userId: entry.userId,
      encryptedKey: entry.encryptedKey
    }))
  });
}

export async function listThreads(workspaceId, viewerUserId, userRole = 'parentA') {
  const threads = await prisma.thread.findMany({
    where: {
      workspaceId,
      ...threadWhereForRole(userRole)
    },
    orderBy: { lastActivity: 'desc' },
    include: {
      messages: { orderBy: { sentAt: 'asc' } }
    }
  });

  return threads.map((thread) =>
    serializeThread(thread, thread.messages, viewerUserId)
  );
}

export async function getThreadById(
  workspaceId,
  threadId,
  viewerUserId,
  userRole = 'parentA'
) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');
  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId },
    include: {
      messages: { orderBy: { sentAt: 'asc' } }
    }
  });

  if (!thread || !canUserAccessThread(userRole, thread)) {
    return null;
  }

  return serializeThread(thread, thread.messages, viewerUserId);
}

/**
 * Serialize find-or-create per (workspace, channel) inside a transaction.
 * No unique constraint exists on Thread(category/subject), so a Postgres
 * advisory xact lock + re-check after acquiring it prevents duplicate channels
 * on concurrent first requests (no destructive migration needed).
 */
async function lockThreadChannel(tx, workspaceId, channelKey) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`thread:${workspaceId}:${channelKey}`}))`;
}

export async function getOrCreateFamilyThread({
  workspaceId,
  createdById,
  threadKeys = null,
  viewerRole = 'parentA'
}) {
  const existing = await prisma.thread.findFirst({
    where: {
      workspaceId,
      category: FAMILY_CATEGORY,
      subject: FAMILY_CATEGORY,
      audience: 'family'
    },
    orderBy: { createdAt: 'asc' }
  });

  if (existing) {
    return getThreadById(workspaceId, existing.id, createdById, viewerRole);
  }

  // threadKeys optional (legacy E2E); ignored for new KEY_MESSAGES-only chat.
  if (threadKeys?.length) {
    await assertValidParentThreadKeys(workspaceId, threadKeys);
  }

  const thread = await prisma.$transaction(async (tx) => {
    await lockThreadChannel(tx, workspaceId, `${FAMILY_CATEGORY}:family`);
    const raced = await tx.thread.findFirst({
      where: {
        workspaceId,
        category: FAMILY_CATEGORY,
        subject: FAMILY_CATEGORY,
        audience: 'family'
      },
      orderBy: { createdAt: 'asc' }
    });
    if (raced) {
      return raced;
    }
    const created = await tx.thread.create({
      data: {
        workspaceId,
        subject: FAMILY_CATEGORY,
        category: FAMILY_CATEGORY,
        childId: null,
        createdById,
        audience: 'family',
        lastActivity: new Date()
      }
    });
    await createThreadKeysInTx(tx, created.id, threadKeys);
    return created;
  });

  return getThreadById(workspaceId, thread.id, createdById, viewerRole);
}

export async function createThread({
  workspaceId,
  createdBy,
  subject,
  category,
  childId,
  threadKeys
}) {
  if (subject === category && category === FAMILY_CATEGORY) {
    return getOrCreateFamilyThread({
      workspaceId,
      createdById: createdBy.id,
      threadKeys
    });
  }

  if (subject === category && CATEGORY_CHANNELS.includes(category)) {
    return getOrCreateCategoryThread({
      workspaceId,
      createdBy,
      category,
      threadKeys
    });
  }

  if (threadKeys?.length) {
    await assertValidParentThreadKeys(workspaceId, threadKeys);
  }

  let safeChildId = null;
  if (childId) {
    safeChildId = requireEntityId(childId, 'childId');
    const child = await prisma.child.findFirst({
      where: { id: safeChildId, workspaceId, deletedAt: null }
    });
    if (!child) {
      const error = new Error('child_not_found');
      error.code = 'child_not_found';
      throw error;
    }
  }

  const thread = await prisma.$transaction(async (tx) => {
    const created = await tx.thread.create({
      data: {
        workspaceId,
        subject,
        category,
        childId: safeChildId,
        createdById: createdBy.id,
        audience: 'parents',
        lastActivity: new Date()
      }
    });
    await createThreadKeysInTx(tx, created.id, threadKeys);
    return created;
  });

  return getThreadById(workspaceId, thread.id, createdBy.id, createdBy.role);
}

export async function getOrCreateCategoryThread({
  workspaceId,
  createdBy,
  category,
  threadKeys = null
}) {
  if (!CATEGORY_CHANNELS.includes(category)) {
    const error = new Error('invalid_category');
    error.code = 'invalid_category';
    throw error;
  }

  const systemChannel = isSystemCategory(category);

  const existing = await prisma.thread.findFirst({
    where: { workspaceId, category, subject: category, audience: 'parents' },
    orderBy: { createdAt: 'asc' }
  });

  if (existing) {
    return getThreadById(workspaceId, existing.id, createdBy.id, createdBy.role);
  }

  if (!systemChannel && threadKeys?.length) {
    await assertValidParentThreadKeys(workspaceId, threadKeys);
  }

  const thread = await prisma.$transaction(async (tx) => {
    await lockThreadChannel(tx, workspaceId, `${category}:parents`);
    const raced = await tx.thread.findFirst({
      where: { workspaceId, category, subject: category, audience: 'parents' },
      orderBy: { createdAt: 'asc' }
    });
    if (raced) {
      return raced;
    }
    const created = await tx.thread.create({
      data: {
        workspaceId,
        subject: category,
        category,
        childId: null,
        createdById: createdBy.id,
        audience: 'parents',
        isSystemChannel: systemChannel,
        lastActivity: new Date()
      }
    });
    if (!systemChannel) {
      await createThreadKeysInTx(tx, created.id, threadKeys);
    }
    return created;
  });

  return getThreadById(workspaceId, thread.id, createdBy.id, createdBy.role);
}

export async function getMyThreadKey({ workspaceId, threadId, user }) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread || !canUserAccessThread(user.role, thread)) {
    return { error: 'thread_not_found', status: 404 };
  }

  const row = await prisma.threadKey.findUnique({
    where: {
      threadId_userId: {
        threadId: safeThreadId,
        userId: user.id
      }
    }
  });

  if (!row) {
    return { error: 'thread_key_not_found', status: 404 };
  }

  return { encryptedKey: row.encryptedKey };
}

export async function syncFamilyThreadKey({
  workspaceId,
  threadId,
  userId,
  encryptedKey
}) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');
  const safeUserId = requireEntityId(userId, 'userId');

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread) {
    return { error: 'thread_not_found', status: 404 };
  }

  if (thread.audience !== 'family') {
    return { error: 'invalid_thread_audience', status: 400 };
  }

  const target = await prisma.user.findFirst({
    where: {
      id: safeUserId,
      workspaceId: safeWorkspaceId,
      role: 'child'
    }
  });

  if (!target) {
    return { error: 'invalid_thread_keys', status: 400 };
  }

  const existing = await prisma.threadKey.findUnique({
    where: {
      threadId_userId: {
        threadId: safeThreadId,
        userId: safeUserId
      }
    }
  });

  if (existing) {
    return { error: 'already_exists', status: 409 };
  }

  const row = await prisma.threadKey.create({
    data: {
      threadId: safeThreadId,
      userId: safeUserId,
      encryptedKey
    }
  });

  return { threadKey: { userId: row.userId, encryptedKey: row.encryptedKey } };
}

export async function markThreadAsRead({
  workspaceId,
  threadId,
  userId,
  userRole = 'parentA'
}) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');
  const safeUserId = requireEntityId(userId, 'userId');

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread || !canUserAccessThread(userRole, thread)) {
    return null;
  }

  // isRead is a single shared flag (not per-user): a child opening a family
  // thread must not mark parents' messages as read for the other parent.
  if (userRole === 'child') {
    return getThreadById(safeWorkspaceId, safeThreadId, safeUserId, userRole);
  }

  await prisma.message.updateMany({
    where: {
      threadId: safeThreadId,
      workspaceId: safeWorkspaceId,
      senderId: { not: safeUserId },
      isRead: false
    },
    data: { isRead: true }
  });

  return getThreadById(safeWorkspaceId, safeThreadId, safeUserId, userRole);
}

/**
 * User chat: plaintext → KEY_MESSAGES (same at-rest model as system messages).
 * Client E2E (ciphertext/nonce) is no longer accepted.
 */
export async function addMessageToThread({
  workspaceId,
  threadId,
  sender,
  content,
  tone = 'neutral',
  attachments = [],
  clientMessageId
}) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');

  if (clientMessageId) {
    const existing = await prisma.message.findFirst({
      where: {
        id: clientMessageId,
        workspaceId: safeWorkspaceId,
        threadId: safeThreadId
      },
      select: { id: true }
    });
    if (existing) {
      return getThreadById(workspaceId, threadId, sender.id, sender.role);
    }
  }

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread || !canUserSendMessage(sender.role, thread)) {
    return null;
  }

  const normalizedAttachments = normalizeAttachments(attachments);
  const safeContent = String(content ?? '').trim();
  if (!safeContent && normalizedAttachments.length === 0) {
    const error = new Error('message_empty');
    error.code = 'message_empty';
    throw error;
  }

  const sentAt = new Date();
  const senderDisplayName =
    decryptOptionalSafe(sender.name, CRYPTO_KEYS.KEY_GENERAL, '') ||
    sender.name ||
    'Użytkownik';
  const senderName = senderDisplayName.split(' ')[0] || senderDisplayName;
  const encryptedContent = encryptOptional(safeContent, CRYPTO_KEYS.KEY_MESSAGES);
  const encryptedAttachments =
    normalizedAttachments.length > 0
      ? encryptOptional(JSON.stringify(normalizedAttachments), CRYPTO_KEYS.KEY_MESSAGES)
      : null;
  const payload = {
    threadId: thread.id,
    senderId: sender.id,
    content: safeContent,
    sentAt: sentAt.toISOString(),
    attachmentIds: normalizedAttachments.map((item) => item.id)
  };

  await prisma.$transaction([
    prisma.message.create({
      data: {
        ...(clientMessageId ? { id: clientMessageId } : {}),
        threadId: thread.id,
        workspaceId,
        senderId: sender.id,
        senderName,
        content: encryptedContent,
        messageType: MESSAGE_TYPE_USER,
        tone,
        sentAt,
        isDelivered: true,
        isRead: false,
        hash: createIntegrityHash(payload),
        attachmentsJson: encryptedAttachments
      }
    }),
    prisma.thread.update({
      where: { id: thread.id },
      data: { lastActivity: sentAt }
    })
  ]);

  // Fire-and-forget: never block/fail the message response on push.
  void notifyParentsOfNewMessage({
    workspaceId: safeWorkspaceId,
    senderId: sender.id,
    threadId: thread.id,
    body: `Nowa wiadomość od ${senderName}`,
    data: { messageType: MESSAGE_TYPE_USER }
  });

  return getThreadById(workspaceId, thread.id, sender.id, sender.role);
}

/**
 * Server-authored plaintext message for isSystemChannel threads (no E2E).
 * sender = initiating user (FK); does not use canUserSendMessage.
 */
export async function addSystemMessageToThread({
  workspaceId,
  threadId,
  sender,
  content,
  tone = 'neutral'
}) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread || !thread.isSystemChannel) {
    const error = new Error('not_system_channel');
    error.code = 'not_system_channel';
    throw error;
  }

  const trimmedContent = String(content ?? '').trim();
  if (!trimmedContent) {
    const error = new Error('message_empty');
    error.code = 'message_empty';
    throw error;
  }

  const sentAt = new Date();
  const senderDisplayName =
    decryptOptionalSafe(sender.name, CRYPTO_KEYS.KEY_GENERAL, '') ||
    sender.name ||
    'System';
  const senderName = senderDisplayName.split(' ')[0] || senderDisplayName;
  const encryptedContent = encryptOptional(
    trimmedContent,
    CRYPTO_KEYS.KEY_MESSAGES
  );
  const payload = {
    threadId: thread.id,
    senderId: sender.id,
    content: trimmedContent,
    messageType: MESSAGE_TYPE_SYSTEM,
    sentAt: sentAt.toISOString()
  };

  await prisma.$transaction([
    prisma.message.create({
      data: {
        threadId: thread.id,
        workspaceId: safeWorkspaceId,
        senderId: sender.id,
        senderName,
        content: encryptedContent,
        messageType: MESSAGE_TYPE_SYSTEM,
        tone,
        sentAt,
        isDelivered: true,
        isRead: false,
        hash: createIntegrityHash(payload),
        attachmentsJson: null
      }
    }),
    prisma.thread.update({
      where: { id: thread.id },
      data: { lastActivity: sentAt }
    })
  ]);

  const preview =
    trimmedContent.length > 120
      ? `${trimmedContent.slice(0, 117)}…`
      : trimmedContent;
  void notifyParentsOfNewMessage({
    workspaceId: safeWorkspaceId,
    senderId: sender.id,
    threadId: thread.id,
    body: preview || 'Nowe powiadomienie',
    data: { messageType: MESSAGE_TYPE_SYSTEM }
  });

  return getThreadById(safeWorkspaceId, thread.id, sender.id, sender.role);
}

export async function getMessageAttachmentDownload({
  workspaceId,
  threadId,
  messageId,
  attachmentId,
  userRole = 'parentA'
}) {
  const safeThreadId = requireEntityId(threadId, 'threadId');
  const safeWorkspaceId = requireEntityId(workspaceId, 'workspaceId');
  const safeMessageId = requireEntityId(messageId, 'messageId');
  const safeAttachmentId = requireEntityId(attachmentId, 'attachmentId');

  const thread = await prisma.thread.findFirst({
    where: { id: safeThreadId, workspaceId: safeWorkspaceId }
  });

  if (!thread || !canUserAccessThread(userRole, thread)) {
    return null;
  }

  const message = await prisma.message.findFirst({
    where: {
      id: safeMessageId,
      threadId: safeThreadId,
      workspaceId: safeWorkspaceId
    }
  });

  if (!message) {
    return null;
  }

  const attachments = parseStoredAttachments(
    decryptOptionalSafe(message.attachmentsJson, CRYPTO_KEYS.KEY_MESSAGES, '[]')
  );
  const attachment = attachments.find((item) => item.id === safeAttachmentId);
  if (!attachment?.contentBase64) {
    return null;
  }

  return serializeAttachmentsForClient([attachment], { includeContent: true })[0];
}
