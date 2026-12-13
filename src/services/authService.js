import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma.js';
import {
  buildAuthPayload,
  createWorkspace,
  findWorkspaceByChildInviteCode,
  findChildByInviteCode,
  findWorkspaceByInviteCode,
  assertParentInviteJoinAllowed,
  getChildJoinPreview,
  listParentEmails
} from './workspace.js';
import { createSessionForUser, deleteAllSessionsForUser, deleteSession } from './session.js';
import {
  createLoginOtpChallenge,
  maskEmail,
  requiresEmailOtp,
  resendLoginOtpChallenge,
  verifyLoginOtpChallenge,
  invalidateUserSecurityArtifacts
} from './otp.service.js';
import {
  isTrustedDeviceValid,
  readTrustedDeviceToken
} from './trustedDevice.service.js';
import {
  saveRegistrationConsents,
  validateRequiredConsents
} from './consent.service.js';
import { sendPasswordResetLinkEmail } from '../utils/mailer.js';
import {
  CRYPTO_KEYS,
  decryptOptionalSafe,
  encryptOptional
} from './crypto.service.js';
import { isValidX25519PublicKeyBase64 } from '../utils/x25519PublicKey.js';
import { createToken, hashPasswordResetToken } from '../utils/security.js';
import { env } from '../utils/env.js';
import crypto from 'node:crypto';
import {
  isSameCalendarDay,
  normalizeDateOfBirth
} from '../utils/dateOfBirth.js';

function parseDateOfBirth(value) {
  return normalizeDateOfBirth(value);
}

function childAccountEmail(childProfileId) {
  return `child+${childProfileId}@accounts.coparentes.internal`;
}

async function findChildByDateOfBirth(workspaceId, dateOfBirth) {
  const children = await prisma.child.findMany({
    where: { workspaceId, deletedAt: null },
    include: { linkedAccount: true }
  });

  return children.filter((child) => isSameCalendarDay(child.dateOfBirth, dateOfBirth));
}

export async function buildSessionPayload(user) {
  if (user.role === 'observer') {
    const error = new Error('role_not_supported');
    error.code = 'role_not_supported';
    throw error;
  }
  const token = await createSessionForUser(user.id);
  const { user: serializedUser, workspace } = await buildAuthPayload(user);
  return { token, user: serializedUser, workspace };
}

export async function registerUser({ name, email, password, workspaceName, consents, ipAddress }) {
  const consentCheck = validateRequiredConsents(consents);
  if (!consentCheck.ok) {
    return { error: consentCheck.error, status: 400 };
  }

  const existing = await prisma.user.findUnique({
    where: { email }
  });
  if (existing) {
    return { error: 'email_in_use', status: 409 };
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const user = await prisma.$transaction(async (tx) => {
    const workspace = await createWorkspace({ name: workspaceName, client: tx });
    const createdUser = await tx.user.create({
      data: {
        workspaceId: workspace.id,
        name,
        email,
        passwordHash,
        role: 'parentA',
        twoFactorEnabled: false,
        highConflictMode: false
      }
    });

    await saveRegistrationConsents({
      userId: createdUser.id,
      consents,
      ipAddress,
      client: tx
    });

    return createdUser;
  });

  return { user, status: 201 };
}

export async function fetchChildJoinPreview(childInviteCode) {
  const preview = await getChildJoinPreview(childInviteCode);
  if (!preview) {
    return { error: 'invalid_invite', status: 404 };
  }
  return { preview };
}

async function resolveChildProfileForAccess(childInviteCode, dateOfBirth) {
  const code = String(childInviteCode ?? '').trim().toUpperCase();

  // Preferred path: unique per-child invite code.
  const byCode = await findChildByInviteCode(code);
  if (byCode) {
    if (!isSameCalendarDay(byCode.dateOfBirth, dateOfBirth)) {
      return { error: 'child_dob_mismatch', status: 400 };
    }
    return { childProfile: byCode, workspaceId: byCode.workspaceId };
  }

  // Legacy: workspace-wide childInviteCode + DOB disambiguation.
  const workspace = await findWorkspaceByChildInviteCode(code);
  if (!workspace) {
    return { error: 'invalid_invite', status: 404 };
  }

  const matches = await findChildByDateOfBirth(workspace.id, dateOfBirth);
  if (matches.length === 0) {
    return { error: 'child_dob_mismatch', status: 400 };
  }
  if (matches.length > 1) {
    return { error: 'ambiguous_child_profile', status: 409 };
  }

  return { childProfile: matches[0], workspaceId: workspace.id };
}

export async function authenticateChildAccess({
  childInviteCode,
  dateOfBirth: dateOfBirthRaw,
  password,
  name
}) {
  const dateOfBirth = parseDateOfBirth(dateOfBirthRaw);
  if (!dateOfBirth) {
    return { error: 'invalid_date_of_birth', status: 400 };
  }

  const resolved = await resolveChildProfileForAccess(childInviteCode, dateOfBirth);
  if (resolved.error) {
    return { error: resolved.error, status: resolved.status };
  }

  const childProfile = resolved.childProfile;

  if (childProfile.linkedAccount) {
    const user = childProfile.linkedAccount;
    if (user.deletedAt) {
      return { error: 'invalid_credentials', status: 401 };
    }
    if (!(await bcrypt.compare(password, user.passwordHash))) {
      return { error: 'invalid_credentials', status: 401 };
    }

    return { user, status: 200 };
  }

  if (!name) {
    return { error: 'child_name_required', status: 400 };
  }

  const email = childAccountEmail(childProfile.id);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return { error: 'child_profile_taken', status: 409 };
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await prisma.user.create({
    data: {
      workspaceId: resolved.workspaceId,
      name,
      email,
      passwordHash,
      role: 'child',
      childProfileId: childProfile.id,
      twoFactorEnabled: false,
      highConflictMode: false
    }
  });

  return { user, status: 201 };
}

/**
 * Returning child login: display name (login) + password + date of birth.
 * No e-mail. Name is not required to match the parent's Child.name.
 */
export async function authenticateChildLogin({
  login,
  dateOfBirth: dateOfBirthRaw,
  password
}) {
  const dateOfBirth = parseDateOfBirth(dateOfBirthRaw);
  if (!dateOfBirth) {
    return { error: 'invalid_date_of_birth', status: 400 };
  }

  const loginName = String(login ?? '').trim();
  if (loginName.length < 2) {
    return { error: 'invalid_request', status: 400 };
  }

  // Narrow by UTC calendar day in SQL first; only then decrypt names (names are encrypted).
  const dayStart = new Date(
    Date.UTC(
      dateOfBirth.getUTCFullYear(),
      dateOfBirth.getUTCMonth(),
      dateOfBirth.getUTCDate(),
      0, 0, 0, 0
    )
  );
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  const candidates = await prisma.child.findMany({
    where: {
      deletedAt: null,
      dateOfBirth: { gte: dayStart, lt: dayEnd },
      linkedAccount: {
        is: { role: 'child', deletedAt: null }
      }
    },
    include: { linkedAccount: true }
  });

  const matches = candidates.filter((child) => {
    if (!isSameCalendarDay(child.dateOfBirth, dateOfBirth)) {
      return false;
    }
    const accountName = decryptOptionalSafe(
      child.linkedAccount.name,
      CRYPTO_KEYS.KEY_GENERAL,
      ''
    );
    return accountName.trim().toLowerCase() === loginName.toLowerCase();
  });

  if (matches.length === 0) {
    return { error: 'invalid_credentials', status: 401 };
  }
  if (matches.length > 1) {
    return { error: 'ambiguous_child_login', status: 409 };
  }

  const user = matches[0].linkedAccount;
  if (!(await bcrypt.compare(password, user.passwordHash))) {
    return { error: 'invalid_credentials', status: 401 };
  }

  return { user, status: 200 };
}

export async function joinWorkspace({
  inviteCode,
  childInviteCode,
  name,
  email,
  password,
  childProfileId,
  dateOfBirth: dateOfBirthRaw
}) {
  const existing = await prisma.user.findUnique({
    where: { email }
  });
  if (existing) {
    return { error: 'email_in_use', status: 409 };
  }

  const isChildJoin = Boolean(childInviteCode);
  let childJoinDateOfBirth = null;
  if (isChildJoin) {
    childJoinDateOfBirth = parseDateOfBirth(dateOfBirthRaw);
    if (!childJoinDateOfBirth) {
      return { error: 'invalid_date_of_birth', status: 400 };
    }
  }
  const workspace = isChildJoin
    ? await findWorkspaceByChildInviteCode(childInviteCode)
    : await findWorkspaceByInviteCode(inviteCode);

  if (!workspace) {
    return { error: 'workspace_not_found', status: 404 };
  }

  if (!isChildJoin) {
    const inviteCheck = await assertParentInviteJoinAllowed(workspace);
    if (!inviteCheck.ok) {
      const status = inviteCheck.error === 'workspace_not_found' ? 404 : 400;
      return { error: inviteCheck.error, status };
    }
  }

  if (isChildJoin) {
    if (!childProfileId) {
      return { error: 'child_profile_required', status: 400 };
    }

    const childProfile = await prisma.child.findFirst({
      where: { id: childProfileId, workspaceId: workspace.id, deletedAt: null },
      include: { linkedAccount: true }
    });

    if (!childProfile) {
      return { error: 'child_not_found', status: 400 };
    }

    // Same DOB gate as resolveChildProfileForAccess (invite code alone is not enough).
    if (!isSameCalendarDay(childProfile.dateOfBirth, childJoinDateOfBirth)) {
      return { error: 'child_dob_mismatch', status: 400 };
    }

    if (childProfile.linkedAccount) {
      return { error: 'child_profile_taken', status: 409 };
    }
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await prisma.user.create({
    data: {
      workspaceId: workspace.id,
      name,
      email,
      passwordHash,
      role: isChildJoin ? 'child' : 'parentB',
      childProfileId: isChildJoin ? childProfileId : null,
      twoFactorEnabled: false,
      highConflictMode: false
    }
  });

  return { user, status: 201 };
}

export async function loginUser({ email, password, req }) {
  const user = await prisma.user.findUnique({
    where: { email }
  });

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return { error: 'invalid_credentials', status: 401 };
  }

  if (!user.workspaceId) {
    return { error: 'user_missing_workspace', status: 403 };
  }

  // Observer product path retired — enum value may still exist in DB.
  if (user.role === 'observer') {
    return { error: 'role_not_supported', status: 403 };
  }

  const trustedToken = readTrustedDeviceToken(req);
  if (
    requiresEmailOtp(user) &&
    !(await isTrustedDeviceValid(user.id, trustedToken))
  ) {
    // Challenge is created by the /login route after OTP-issue rate limit.
    return { requiresOtp: true, user, status: 200 };
  }

  return { user, status: 200 };
}

/** Create + email a login OTP after the route has passed the issue rate limit. */
export async function issueLoginOtp(user) {
  try {
    const { challenge, expiresAt, resendAvailableAt } =
      await createLoginOtpChallenge(user);
    return {
      challengeId: challenge.id,
      email: maskEmail(user.email),
      expiresAt: expiresAt.toISOString(),
      resendAvailableAt: resendAvailableAt.toISOString(),
      status: 200
    };
  } catch (error) {
    if (
      error?.code === 'email_not_configured' ||
      error?.code === 'email_send_failed'
    ) {
      return { error: 'otp_email_failed', status: 503 };
    }
    throw error;
  }
}

export async function verifyLoginOtp({ challengeId, code, trustDevice }) {
  const result = await verifyLoginOtpChallenge({
    challengeId,
    code,
    trustDevice: trustDevice === true
  });

  if (result.error) {
    if (result.error === 'invalid_otp') {
      return {
        error: 'invalid_otp',
        status: 401,
        attemptsRemaining: result.attemptsRemaining ?? 0,
        locked: result.locked === true
      };
    }
    if (result.error === 'otp_expired') {
      return { error: 'otp_expired', status: 410 };
    }
    if (result.error === 'otp_locked') {
      return { error: 'otp_locked', status: 429 };
    }
    return { error: result.error, status: 400 };
  }

  return {
    user: result.user,
    trustedDeviceToken: result.trustedDeviceToken,
    status: 200
  };
}

export async function resendLoginOtp(challengeId) {
  let result;
  try {
    result = await resendLoginOtpChallenge(challengeId);
  } catch (error) {
    if (
      error?.code === 'email_not_configured' ||
      error?.code === 'email_send_failed'
    ) {
      return { error: 'otp_email_failed', status: 503 };
    }
    throw error;
  }

  if (result.error) {
    if (result.error === 'resend_cooldown') {
      return {
        error: 'resend_cooldown',
        status: 429,
        resendAvailableAt: result.resendAvailableAt.toISOString()
      };
    }
    return { error: result.error, status: 400 };
  }

  return {
    challengeId: result.challenge.id,
    email: maskEmail(result.challenge.user?.email ?? ''),
    expiresAt: result.expiresAt.toISOString(),
    resendAvailableAt: result.resendAvailableAt.toISOString(),
    status: 200
  };
}

export async function getSessionPayload(user, sessionToken) {
  const { user: serializedUser, workspace } = await buildAuthPayload(user);
  return {
    token: sessionToken,
    user: serializedUser,
    workspace
  };
}

export async function logoutUser(sessionToken) {
  await deleteSession(sessionToken);
}

export async function updateUserProfile(userId, sessionToken, data) {
  const updates = {};

  if (data.name !== undefined) {
    updates.name = data.name;
  }
  if (data.highConflictMode !== undefined) {
    updates.highConflictMode = data.highConflictMode;
  }
  // 2FA / login OTP retired — ignore client toggles; keep column for compatibility.
  if (data.twoFactorEnabled !== undefined) {
    updates.twoFactorEnabled = false;
  }
  if (data.themeMode !== undefined) {
    updates.themeMode = data.themeMode;
  }
  if (data.colorScheme !== undefined) {
    updates.colorScheme = data.colorScheme;
  }

  if (Object.keys(updates).length === 0) {
    return { error: 'invalid_request', status: 400 };
  }

  const user = await prisma.user.update({
    where: { id: userId },
    data: updates
  });

  const { user: serializedUser, workspace } = await buildAuthPayload(user);

  return {
    token: sessionToken,
    user: serializedUser,
    workspace,
    status: 200
  };
}

export async function changeUserPassword(
  userId,
  { currentPassword, newPassword, newPrivateKeyEnvelope, newPublicKey }
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      passwordHash: true,
      privateKeyEnvelope: true
    }
  });

  if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    return { error: 'invalid_credentials', status: 401 };
  }

  const hasNewPublicKey =
    typeof newPublicKey === 'string' && newPublicKey.length > 0;
  const hasNewEnvelope =
    typeof newPrivateKeyEnvelope === 'string' &&
    newPrivateKeyEnvelope.length >= 1 &&
    newPrivateKeyEnvelope.length <= 4000;

  // Optional legacy E2E key replacement (no longer required for chat).
  if (hasNewPublicKey) {
    if (!isValidX25519PublicKeyBase64(newPublicKey)) {
      return { error: 'invalid_public_key', status: 400 };
    }
    if (!hasNewEnvelope) {
      return { error: 'private_key_envelope_required', status: 400 };
    }
  }

  const passwordHash = await bcrypt.hash(newPassword, 12);

  if (hasNewEnvelope) {
    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        privateKeyEnvelope: newPrivateKeyEnvelope,
        ...(hasNewPublicKey ? { publicKey: newPublicKey } : {}),
        mustChangePassword: false
      }
    });
  } else {
    // Clear abandoned client-E2E material so password change never blocks on it.
    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        mustChangePassword: false,
        publicKey: null,
        privateKeyEnvelope: null,
        recoveryKeyEnvelope: null
      }
    });
  }

  await deleteAllSessionsForUser(user.id);
  await invalidateUserSecurityArtifacts(user.id);

  // Re-issue a session for the caller so the current device stays signed in
  // (other devices remain logged out). Additive fields: token/user/workspace.
  const freshUser = await prisma.user.findUnique({ where: { id: user.id } });
  if (!freshUser) {
    return { error: 'invalid_session', status: 401 };
  }

  let sessionPayload;
  try {
    sessionPayload = await buildSessionPayload(freshUser);
  } catch (error) {
    if (error?.code === 'role_not_supported') {
      return { error: 'role_not_supported', status: 403 };
    }
    throw error;
  }

  return {
    success: true,
    status: 200,
    token: sessionPayload.token,
    user: sessionPayload.user,
    workspace: sessionPayload.workspace
  };
}

/**
 * Issue a one-time password-reset link by e-mail.
 * Does not change passwordHash. Always returns a generic success payload
 * when the account is missing (no account enumeration).
 */
export async function requestPasswordReset(email) {
  const normalized = String(email || '').trim().toLowerCase();
  const generic = {
    success: true,
    status: 200,
    message: 'If an account exists, a temporary password was sent.'
  };

  const user = await prisma.user.findUnique({ where: { email: normalized } });
  if (!user || user.deletedAt != null) {
    return generic;
  }

  const token = createToken();
  const tokenHash = hashPasswordResetToken(token);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

  const created = await prisma.passwordResetToken.create({
    data: {
      tokenHash,
      userId: user.id,
      expiresAt
    }
  });

  // Invalidate older unused reset links for this user (keep the one just created).
  await prisma.passwordResetToken.deleteMany({
    where: { userId: user.id, usedAt: null, id: { not: created.id } }
  });

  const base = String(env.frontendUrl || '').replace(/\/+$/, '');
  const resetUrl = `${base}/reset-password?token=${encodeURIComponent(token)}`;

  const emailResult = await sendPasswordResetLinkEmail({
    to: user.email,
    resetUrl
  });

  if (emailResult.emailSent !== true) {
    const code = emailResult.error || 'otp_email_failed';
    const providerMessage =
      emailResult.details?.message ||
      emailResult.message ||
      null;
    console.error(
      '[auth] password reset e-mail failed:',
      code,
      providerMessage,
      'userId=',
      user.id
    );

    await prisma.passwordResetToken.delete({ where: { id: created.id } }).catch(() => {});

    return {
      error:
        code === 'email_not_configured' || code === 'email_send_timeout'
          ? code
          : 'otp_email_failed',
      status: 503,
      reason: providerMessage
        ? String(providerMessage).slice(0, 240)
        : undefined
    };
  }

  return generic;
}

/**
 * Parent-initiated login-password reset for a child account in the same workspace.
 * Token is bound to the child user; e-mail goes to parentA/parentB (not the
 * synthetic child@accounts.coparentes.internal address).
 *
 * Authenticated action — returns explicit errors (no anti-enumeration blur).
 */
export async function requestChildPasswordReset({ childUserId, workspaceId }) {
  const child = await prisma.user.findFirst({
    where: {
      id: childUserId,
      workspaceId,
      role: 'child',
      deletedAt: null
    },
    select: {
      id: true,
      name: true,
      workspaceId: true
    }
  });

  if (!child) {
    return { error: 'child_not_found', status: 404 };
  }

  const parentEmails = await listParentEmails(workspaceId);
  if (parentEmails.length === 0) {
    return { error: 'no_recovery_contact', status: 400 };
  }

  const childName =
    decryptOptionalSafe(child.name, CRYPTO_KEYS.KEY_GENERAL, '') || 'dziecko';

  const token = createToken();
  const tokenHash = hashPasswordResetToken(token);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

  const created = await prisma.passwordResetToken.create({
    data: {
      tokenHash,
      userId: child.id,
      expiresAt
    }
  });

  await prisma.passwordResetToken.deleteMany({
    where: { userId: child.id, usedAt: null, id: { not: created.id } }
  });

  const base = String(env.frontendUrl || '').replace(/\/+$/, '');
  const resetUrl = `${base}/reset-password?token=${encodeURIComponent(token)}`;

  const emailResult = await sendPasswordResetLinkEmail({
    to: parentEmails,
    resetUrl,
    childName
  });

  if (emailResult.emailSent !== true) {
    const code = emailResult.error || 'otp_email_failed';
    const providerMessage =
      emailResult.details?.message || emailResult.message || null;
    console.error(
      '[auth] child password reset e-mail failed:',
      code,
      providerMessage,
      'childUserId=',
      child.id
    );

    await prisma.passwordResetToken
      .delete({ where: { id: created.id } })
      .catch(() => {});

    return {
      error:
        code === 'email_not_configured' || code === 'email_send_timeout'
          ? code
          : 'otp_email_failed',
      status: 503,
      reason: providerMessage
        ? String(providerMessage).slice(0, 240)
        : undefined
    };
  }

  return { success: true, status: 200 };
}

/**
 * Consume a password-reset link token and set a new password.
 * Token is claimed first via atomic updateMany (usedAt null → now) so only one
 * concurrent confirm can win the race and change the password.
 */
export async function confirmPasswordReset({ token, newPassword }) {
  const tokenHash = hashPasswordResetToken(String(token || ''));
  const now = new Date();
  const passwordHash = await bcrypt.hash(newPassword, 12);

  let userId;
  try {
    await prisma.$transaction(async (tx) => {
      const updated = await tx.passwordResetToken.updateMany({
        where: {
          tokenHash,
          usedAt: null,
          expiresAt: { gt: now }
        },
        data: { usedAt: now }
      });

      if (updated.count === 0) {
        const error = new Error('invalid_or_expired_token');
        error.code = 'invalid_or_expired_token';
        throw error;
      }

      const resetRow = await tx.passwordResetToken.findFirst({
        where: { tokenHash }
      });
      userId = resetRow.userId;

      await tx.user.update({
        where: { id: resetRow.userId },
        data: {
          passwordHash,
          mustChangePassword: false
        }
      });
    });
  } catch (error) {
    // Same convention as issueLoginOtp: map known error.code → { error, status }.
    if (error?.code === 'invalid_or_expired_token') {
      return { error: 'invalid_or_expired_token', status: 400 };
    }
    throw error;
  }

  await deleteAllSessionsForUser(userId);

  return { success: true, status: 200 };
}

/**
 * Soft-delete + anonymize the caller's account.
 * Releases parentA/parentB slot (via deletedAt filters elsewhere); keeps Message/Expense FKs.
 */
export async function deleteOwnAccount(userId, password) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, passwordHash: true, email: true, deletedAt: true }
  });

  if (!user || user.deletedAt != null) {
    return { error: 'invalid_session', status: 401 };
  }

  if (!(await bcrypt.compare(password, user.passwordHash))) {
    return { error: 'invalid_password', status: 401 };
  }

  const anonymizedName = encryptOptional(
    'Usunięty użytkownik',
    CRYPTO_KEYS.KEY_GENERAL
  );
  const passwordHash = await bcrypt.hash(crypto.randomUUID(), 12);
  const deletedAt = new Date();
  const placeholderEmail = `deleted-${user.id}@coparentes.internal`;

  await prisma.$transaction(async (tx) => {
    await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.loginOtpChallenge.deleteMany({ where: { userId: user.id } });
    await tx.trustedDevice.deleteMany({ where: { userId: user.id } });
    await tx.threadKey.deleteMany({ where: { userId: user.id } });
    await tx.userConsent.deleteMany({ where: { userId: user.id } });
    await tx.messageUserTag.deleteMany({ where: { userId: user.id } });
    await tx.emailInvite.updateMany({
      where: { inviterId: user.id, status: 'PENDING' },
      data: { status: 'EXPIRED' }
    });
    await tx.user.update({
      where: { id: user.id },
      data: {
        email: placeholderEmail,
        passwordHash,
        name: anonymizedName,
        publicKey: null,
        privateKeyEnvelope: null,
        deletedAt
      }
    });
  });

  return { success: true, status: 200 };
}
