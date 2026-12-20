/**
 * Scheduled jobs, called by Vercel Cron (see vercel.json). Vercel sends
 * `Authorization: Bearer $CRON_SECRET`; anything else is refused.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { expireStalePayments } from '../services/payments.js';
import { cleanupExpiredLogins } from '../services/cleanup.js';
import { processOutbox, cleanupNotifications } from '../services/outbox.js';
import { finishPaidEntries } from '../services/payments.js';
import { reconcilePayments } from '../services/reconciliation.js';
import { smsService } from '../services/smsService.js';
import { runScheduledTasks } from '../services/reminderScheduler.js';
import { messagingDisabled } from '../utils/messaging.js';

export const cronRouter = Router();

function requireCronSecret(req: Request, res: Response, next: NextFunction) {
    const secret = process.env.CRON_SECRET;
    const given = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${secret ?? ''}`);
    if (!secret || given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } });
    }
    next();
}

/**
 * The daily job (vercel.json): expires unanswered M-Pesa prompts, deletes expired
 * login codes and sessions, and warns the organisers when the SMS credit is low.
 */
cronRouter.get('/daily', requireCronSecret, async (_req, res, next) => {
    try {
        const expired = await expireStalePayments();
        const cleaned = await cleanupExpiredLogins();
        const notifications = await cleanupNotifications();
        const smsCredit = await smsService.checkCredit();
        // Safety net in case the every-minute outbox job is not scheduled.
        const finishedEntries = await finishPaidEntries();
        const outbox = await processOutbox();
        console.log(`[Cron] daily: expired ${expired} payment prompt(s); removed ${cleaned.otpCodes} code(s), ${cleaned.userSessions} rider session(s), ${cleaned.adminSessions} admin session(s), ${notifications} old notification(s)`);
        res.json({ expired, ...cleaned, notificationsRemoved: notifications, smsCredit, finishedEntries, outbox });
    } catch (err) {
        next(err);
    }
});

/** Deletes expired login codes and sessions. */
cronRouter.get('/cleanup', requireCronSecret, async (_req, res, next) => {
    try {
        res.json(await cleanupExpiredLogins());
    } catch (err) {
        next(err);
    }
});

/** Marks M-Pesa prompts nobody answered within 30 minutes as EXPIRED. */
cronRouter.get('/expire-payments', requireCronSecret, async (_req, res, next) => {
    try {
        const expired = await expireStalePayments();
        if (expired > 0) console.log(`[Cron] Expired ${expired} unanswered payment prompt(s)`);
        res.json({ expired });
    } catch (err) {
        next(err);
    }
});

/**
 * Notification outbox worker: sends queued email and SMS (src/services/outbox.ts).
 * Meant to run every minute, called by cron-job.org (docs/STAGING.md): Vercel's free plan
 * only runs jobs once a day.
 */
cronRouter.get('/notifications', requireCronSecret, async (_req, res, next) => {
    try {
        // A paid entry left unpaid by a settle that stopped half way is finished first.
        const finishedEntries = await finishPaidEntries();
        // cron-job.org stops waiting after 30 seconds; what is left goes out a minute later.
        res.json({ ...await processOutbox({ budgetMs: 20_000 }), finishedEntries });
    } catch (err) {
        next(err);
    }
});

/**
 * Checks PENDING payments with the gateway and settles them; also expires old prompts.
 * Meant to run every 5 minutes on Vercel Cron. Safe to repeat.
 */
cronRouter.get('/reconcile-payments', requireCronSecret, async (_req, res, next) => {
    try {
        const { details: _details, ...summary } = await reconcilePayments({ trigger: 'cron' });
        res.json(summary);
    } catch (err) {
        next(err);
    }
});

/**
 * Payment, raffle and event reminders (replaces the node-cron jobs, which do
 * not run on Vercel). Reminders only go out when CRON_REMINDERS_ENABLED=true,
 * so an environment opts in on purpose; staging also applies MESSAGING_ALLOWLIST.
 */
cronRouter.get('/reminders', requireCronSecret, async (_req, res, next) => {
    try {
        if (process.env.CRON_REMINDERS_ENABLED !== 'true') {
            return res.json({ skipped: 'CRON_REMINDERS_ENABLED is not true' });
        }
        if (messagingDisabled()) {
            return res.json({ skipped: 'MESSAGING_DISABLED' });
        }
        await runScheduledTasks();
        res.json({ ran: true });
    } catch (err) {
        next(err);
    }
});
