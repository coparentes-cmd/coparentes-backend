import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import authRoutes from './routes/auth.js';
import consentRoutes from './routes/consents.js';
import inviteRoutes from './routes/invite.js';
import threadRoutes from './routes/threads.js';
import exportRoutes from './routes/exports.js';
import calendarRoutes from './routes/calendar.js';
import financeRoutes from './routes/finances.js';
import financeSettleRoutes from './routes/finances_settle.js';
import adminFlagRoutes from './routes/admin_flags.js';
import documentRoutes from './routes/documents.js';
import workspaceRoutes from './routes/workspace.js';
import userRoutes from './routes/user.js';
import accountRoutes from './routes/account.js';
import billingRoutes from './routes/billing.js';
import aiRoutes from './routes/ai.js';
import { stripeWebhookHandler } from './routes/billingWebhook.js';
import internalRoutes from './routes/internal.js';
import { createCorsMiddleware } from './middleware/cors.js';
import mongoSanitize from 'express-mongo-sanitize';
import {
  applySecurityHeaders,
  enforceHttps,
  rejectInsecureApi
} from './middleware/security.js';
import { env } from './utils/env.js';
import { getEmailFromSummary, isEmailDeliveryConfigured } from './utils/mailer.js';
import { prisma } from './lib/prisma.js';

/**
 * Express app factory (Stack A — Prisma/PostgreSQL).
 * Mounted paths match Flutter AppApiClient (baseUrl ends with /api).
 */
export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(enforceHttps);
  app.use(rejectInsecureApi);
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: false,
      hsts: false,
      frameguard: false,
      xContentTypeOptions: false,
      xXssProtection: false
    })
  );
  app.use(applySecurityHeaders);
  app.use(createCorsMiddleware());

  // Stripe webhooks need the raw body — mount before express.json().
  app.post(
    '/api/billing/webhook',
    express.raw({ type: 'application/json' }),
    stripeWebhookHandler
  );

  // Documents allow up to 5 MB binary (~6.7 MB base64); 8mb covers JSON envelope.
  app.use(express.json({ limit: '8mb' }));
  // Strip MongoDB / query-operator keys ($gt, $ne, …) from body, query, params.
  app.use(
    mongoSanitize({
      replaceWith: '_',
      allowDots: false
    })
  );
  app.use(morgan(env.nodeEnv === 'production' ? 'combined' : 'dev'));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'coparentes-backend',
      environment: env.nodeEnv,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/ready', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({
        status: 'ready',
        database: 'ok',
        environment: env.nodeEnv,
        emailDelivery: isEmailDeliveryConfigured() ? 'configured' : 'missing',
        emailFrom: getEmailFromSummary()
      });
    } catch (error) {
      console.error(error);
      res.status(503).json({ status: 'not_ready', database: 'error' });
    }
  });

  // Flutter: AuthRepository (limiter tylko na register/join/login w routes/auth.js)
  app.use('/api/auth', authRoutes);
  app.use('/api/consents', consentRoutes);

  // E2E: public key + opaque private-key envelope
  app.use('/api/user', userRoutes);

  // Soft-delete own account
  app.use('/api/account', accountRoutes);

  // F3: mobile trial / entitlement (web never gated by these routes' semantics)
  app.use('/api/billing', billingRoutes);

  // F4: AI assistant rewrite (flag ai_assistant; 404 when OFF)
  app.use('/api/ai', aiRoutes);

  // Ops cron (weekly stats mail) — CRON_SECRET, not user session
  app.use('/api/internal', internalRoutes);

  // Flutter: optional email invites
  app.use('/api/invite', inviteRoutes);

  // Flutter: workspace graph
  app.use('/api/workspace', workspaceRoutes);

  // Flutter: MessagingRepository
  app.use('/api/threads', threadRoutes);

  // Flutter: ExportRepository
  app.use('/api/exports', exportRoutes);

  // Flutter: CalendarRepository
  app.use('/api/calendar', calendarRoutes);

  // Flutter: FinanceRepository
  app.use('/api/finances', financeRoutes);
  // Stage 5e: settle-batch / settlements (flag settle_batch; 404 when OFF)
  app.use('/api/finances', financeSettleRoutes);

  // Stage 5e: admin feature flags (ADMIN_FLAG_TOKEN)
  app.use('/api/admin', adminFlagRoutes);

  // Flutter: DocumentsRepository
  app.use('/api/documents', documentRoutes);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((error, _req, res, _next) => {
    if (error?.message === 'user_missing_workspace') {
      return res.status(403).json({ error: 'user_missing_workspace' });
    }

    if (
      typeof error?.message === 'string' &&
      error.message.startsWith('Missing encryption key:')
    ) {
      return res.status(503).json({ error: 'encryption_not_configured' });
    }

    if (error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }

    if (error?.name === 'ZodError') {
      return res.status(400).json({
        error: 'invalid_request',
        details: typeof error.flatten === 'function' ? error.flatten() : undefined
      });
    }

    // express.json body limit (and similar) — do not mask as 500.
    if (
      error?.type === 'entity.too.large' ||
      error?.status === 413 ||
      error?.statusCode === 413
    ) {
      return res.status(413).json({ error: 'payload_too_large' });
    }

    console.error(error);
    res.status(500).json({
      error: 'internal_server_error',
      ...(env.nodeEnv === 'production' ? {} : { message: error?.message ?? 'unknown_error' })
    });
  });

  return app;
}
