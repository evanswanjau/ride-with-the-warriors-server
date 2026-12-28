import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import type { PaymentState } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { requireAdmin, type AuthenticatedRequest } from '../../middleware/auth.js';
import { reconcilePayments, unresolvedExpired } from '../../services/reconciliation.js';
import { resolveFlaggedPayment } from '../../services/payments.js';
import { MoneyError, recordHandPayment, resolveProblem, resolveUnmatched, unmatchedMoney } from '../../services/moneyTools.js';
import { currentEvent, yearParam } from '../../services/events.js';
import { pageOf } from '../../services/adminFilters.js';
import { approveReport, rejectReport, waitingReports } from '../../services/paymentReports/decide.js';
import { mpesaCode, wholeShillings as amountKes } from '../../validation/money.js';
import { paymentList, paymentYearWhere, ridersToPay } from '../../services/adminPayments.js';

export const adminPaymentsRouter = Router();

// Payments, newest first, with the numbers for the page's tabs and filters. Takes year, status,
// problem, purpose, search, dateFrom, dateTo (services/adminPayments.ts), page and limit.
adminPaymentsRouter.get('/', requireAdmin, async (req, res) => {
    try {
        const { skip, limit, answer } = pageOf(req.query, 50);
        const list = await paymentList(req.query, skip, limit);
        res.json({ ...list, pagination: answer(list.totals.count) });
    } catch (error) {
        console.error('[Admin Payments] Fetch error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch payments' } });
    }
});

// Finds a rider to record money or a refund note for, without opening Registrations.
adminPaymentsRouter.get('/riders', requireAdmin, async (req, res, next) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
        res.json({ riders: q.length < 2 ? [] : await ridersToPay(q, yearParam(req.query.year) ?? (await currentEvent()).year) });
    } catch (err) {
        next(err);
    }
});

// Payment statistics for dashboard
// ?year=2026 for one event's payments; every year by default.
adminPaymentsRouter.get('/stats/summary', requireAdmin, async (req, res) => {
    try {
        const inYear = paymentYearWhere(yearParam(req.query.year));
        const [byState, revenueResult] = await Promise.all([
            prisma.payment.groupBy({ by: ['state'], where: inYear, _count: true }),
            prisma.payment.aggregate({ where: { AND: [inYear, { state: 'PAID' }] }, _sum: { amountKes: true } }),
        ]);
        const n = (s: PaymentState) => byState.find(g => g.state === s)?._count ?? 0;
        const total = byState.reduce((sum, g) => sum + g._count, 0);
        const [paid, failed, pending, flagged] = [n('PAID'), n('FAILED'), n('PENDING'), n('FLAGGED')];
        const revenue = revenueResult._sum.amountKes ?? 0;
        res.json({
            summary: {
                total,
                paid,
                failed,
                pending,
                revenue,
                // Callbacks that did not match; waiting for an admin (GET /flags)
                flagged,
            },
        });
    } catch (error) {
        console.error('[Admin Payments] Stats error:', error);
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch payment stats' } });
    }
});

// Get payments for a specific registration
adminPaymentsRouter.get('/registration/:id', requireAdmin, async (req, res) => {
    try {
        const payments = await prisma.payment.findMany({
            where: { registrationId: req.params.id },
            orderBy: { createdAt: 'desc' },
        });
        res.json({ payments });
    } catch (error) {
        res.status(500).json({ error: { code: 'INTERNAL', message: 'Failed to fetch payments' } });
    }
});

// ─── Reconciliation (src/services/reconciliation.ts) ────────────────────────

/** Recent reconciliation runs, newest first. `?details=1` includes the per-payment results. */
adminPaymentsRouter.get('/reconciliation', requireAdmin, async (req, res, next) => {
    try {
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
        const runs = await prisma.reconciliationRun.findMany({
            orderBy: { startedAt: 'desc' },
            take: limit,
            ...(req.query.details ? {} : { omit: { details: true } }),
        });
        // Payments the gateway could not settle yet (still pending, unknown or errors),
        // including expired prompts that are still being checked.
        const unresolved = await prisma.payment.findMany({
            where: { checkCount: { gt: 0 }, OR: [{ status: 'PENDING' }, unresolvedExpired] },
            orderBy: { createdAt: 'asc' },
            take: 100,
            select: { id: true, status: true, purpose: true, amount: true, phone: true, checkoutRequestId: true, createdAt: true, lastCheckedAt: true, checkCount: true, lastCheckResult: true },
        });
        res.json({ runs, unresolved });
    } catch (err) {
        next(err);
    }
});

/** Runs reconciliation now (admin role). Safe to repeat. */
adminPaymentsRouter.post('/reconcile', requireAdmin, async (req: AuthenticatedRequest, res, next) => {
    try {
        res.json(await reconcilePayments({ trigger: `admin:${req.admin?.email ?? 'unknown'}` }));
    } catch (err) {
        next(err);
    }
});

// ─── Flagged payments (callback did not match; src/services/payments.ts) ────

/** Open flags (`?all=1` includes resolved ones), newest first, with their payment. */
adminPaymentsRouter.get('/flags', requireAdmin, async (req, res, next) => {
    try {
        const flags = await prisma.paymentFlag.findMany({
            where: req.query.all ? {} : { resolvedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 200,
        });
        const payments = await prisma.payment.findMany({
            where: { id: { in: [...new Set(flags.map(f => f.paymentId))] } },
            select: { id: true, purpose: true, status: true, amount: true, phone: true, checkoutRequestId: true, registrationId: true, raffleTicketIds: true, donationId: true, bikeHireId: true, createdAt: true, flagReason: true },
        });
        const byId = new Map(payments.map(p => [p.id, p]));
        res.json({ flags: flags.map(f => ({ ...f, payment: byId.get(f.paymentId) ?? null })) });
    } catch (err) {
        next(err);
    }
});

/** Accept (pay) or reject (fail) a FLAGGED payment. Body: { action: 'accept' | 'reject', note? }. */
adminPaymentsRouter.post('/:id/resolve', requireAdmin, async (req: AuthenticatedRequest, res, next) => {
    try {
        const action = req.body?.action;
        if (action !== 'accept' && action !== 'reject') {
            return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: "action must be 'accept' or 'reject'" } });
        }
        const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : undefined;
        const result = await resolveFlaggedPayment(req.params.id, action, req.admin?.email ?? 'unknown', note);
        if (result === 'not-flagged') {
            return res.status(409).json({ error: { code: 'NOT_FLAGGED', message: 'This payment is not waiting for review' } });
        }
        res.json({ ok: true, payment: await prisma.payment.findUnique({ where: { id: req.params.id } }) });
    } catch (err) {
        next(err);
    }
});

// ─── Money outside the prompts (src/services/moneyTools.ts) ─────────────────

const note = z.string().trim().min(3, 'Write a short note').max(500);
/** One of the four: what the money is for. */
const item = {
    registrationId: z.string().trim().min(1).optional(),
    raffleTicketIds: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
    donationId: z.string().trim().min(1).optional(),
    bikeHireId: z.string().trim().min(1).optional(),
};
const oneItem = (v: { registrationId?: string; raffleTicketIds?: string[]; donationId?: string; bikeHireId?: string }) =>
    [v.registrationId, v.raffleTicketIds, v.donationId, v.bikeHireId].filter(Boolean).length === 1;
const ONE_ITEM = 'Say what the money is for: one entry, raffle tickets, a donation or a bike hire';
const matchSchema = z.object({ ...item, mpesaCode, amountKes, note }).strict().refine(oneItem, ONE_ITEM);
const recordSchema = z.object({ ...item, method: z.enum(['CASH', 'BANK']), reference: z.string().trim().max(60).optional(), amountKes, note }).strict().refine(oneItem, ONE_ITEM);
const problemSchema = z.object({ action: z.enum(['refunded', 'ok']), note, amountKes: amountKes.optional() }).strict();

const moneyAction = <T extends z.ZodTypeAny>(schema: T, run: (body: z.infer<T>, req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        try {
            const body = schema.safeParse(req.body ?? {});
            if (!body.success) return res.status(400).json({ error: { code: 'VALIDATION', message: body.error.issues[0]?.message ?? 'Invalid details' } });
            await run(body.data, req, res);
        } catch (err) {
            if (err instanceof MoneyError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
            next(err);
        }
    };

/** M-Pesa money we never heard about: the payer has the code. Pays the item with its confirmations. */
adminPaymentsRouter.post('/match', requireAdmin, moneyAction(matchSchema, async ({ mpesaCode, ...body }, req, res) => {
    res.status(201).json({ payment: await recordHandPayment({ ...body, method: 'MPESA', receipt: mpesaCode }, req.admin!.email) });
}));

/** Cash or a bank transfer. */
adminPaymentsRouter.post('/record', requireAdmin, moneyAction(recordSchema, async ({ reference, ...body }, req, res) => {
    res.status(201).json({ payment: await recordHandPayment({ ...body, receipt: reference || null }, req.admin!.email) });
}));

/** Closes a payment that was paid twice, for something cancelled or gone, or with the wrong amount. */
adminPaymentsRouter.post('/:id/problem', requireAdmin, moneyAction(problemSchema, async (body, req, res) => {
    res.json({ payment: await resolveProblem(req.params.id, body.action, req.admin!.email, body.note, body.amountKes) });
}));

/** Money that came in for a reference we do not know (`?all=1` includes closed ones). */
adminPaymentsRouter.get('/unmatched', requireAdmin, async (req, res, next) => {
    try {
        res.json({ unmatched: await unmatchedMoney(!!req.query.all) });
    } catch (err) {
        next(err);
    }
});

adminPaymentsRouter.post('/unmatched/:id/close', requireAdmin, moneyAction(z.object({ note }).strict(), async (body, req, res) => {
    if (!await resolveUnmatched(req.params.id, req.admin!.email, body.note)) throw new MoneyError(404, 'NOT_FOUND', 'Not found, or already closed');
    res.json({ ok: true });
}));

// ─── "I paid, but got no confirmation" (src/services/paymentReports) ────────

/** What riders reported and nobody decided on yet, oldest first. */
adminPaymentsRouter.get('/reports', requireAdmin, async (_req, res, next) => {
    try {
        res.json({ reports: await waitingReports() });
    } catch (err) {
        next(err);
    }
});

/** Pays the item, with the code and amount from the statement when they differ. */
adminPaymentsRouter.post('/reports/:id/approve', requireAdmin, moneyAction(z.object({ mpesaCode: mpesaCode.optional(), amountKes: amountKes.optional() }).strict(), async (body, req, res) => {
    res.status(201).json({ payment: await approveReport(req.params.id, req.admin!.email, body) });
}));

/** The rider is sent the reason. */
const reason = z.string({ required_error: 'Write a short reason' }).trim().min(3, 'Write a short reason').max(300, 'Keep the reason under 300 letters');
adminPaymentsRouter.post('/reports/:id/reject', requireAdmin, moneyAction(z.object({ reason }).strict(), async (body, req, res) => {
    await rejectReport(req.params.id, req.admin!.email, body.reason);
    res.json({ ok: true });
}));
