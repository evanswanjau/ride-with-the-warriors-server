/**
 * Payment reconciliation: a callback can get lost, so PENDING payments are checked with
 * the gateway and settled through the normal state machine (settlePayment).
 *
 * - Picks PENDING payments older than CHECK_AFTER_MS (2 min) that were not checked in the
 *   last RECHECK_AFTER_MS, oldest first, at most `limit` per run.
 * - Asks the gateway: DTB's transaction-status API (DTB_STATUS_URL), or Daraja STK Query
 *   for PAYMENT_PROVIDER=sandbox.
 * - PAID or FAILED answers go through settlePayment, exactly like a callback, so a run
 *   that overlaps a callback or another run changes nothing twice.
 * - PENDING, UNKNOWN and errors leave the payment alone; it is checked again next run,
 *   and expireStalePayments marks it EXPIRED after 30 minutes. A later success (callback
 *   or reconciliation) still pays an EXPIRED payment, so an EXPIRED payment without a final
 *   answer (PAID or FAILED) is still checked until STOP_CHECKING_AFTER_MS: a gateway outage
 *   longer than 30 minutes must not leave a paid prompt unmatched.
 * - Least recently checked first, so payments the gateway cannot answer for do not starve
 *   new ones.
 * - Every run is stored in ReconciliationRun; each payment keeps lastCheckedAt,
 *   checkCount and lastCheckResult. Admins see both (GET /api/v1/admin/payments/reconciliation).
 *
 * Runs from GET /api/cron/reconcile-payments (every 5 minutes) and on demand
 * (POST /api/v1/admin/payments/reconcile).
 */
import type { Payment, Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { dtbService, type GatewayStatus } from './dtbService.js';
import { darajaSandbox } from './darajaSandbox.js';
import { paymentProvider } from './paymentGateway.js';
import { settlePayment, expireStalePayments, type SettleResult } from './payments.js';

export const CHECK_AFTER_MS = 2 * 60_000;
export const RECHECK_AFTER_MS = 2 * 60_000;
/** Payments older than this are no longer queried (they were expired long ago). */
export const STOP_CHECKING_AFTER_MS = 24 * 3600_000;

/** EXPIRED with no final answer from the gateway yet: it may still turn out paid. */
export const unresolvedExpired: Prisma.PaymentWhereInput = {
    status: 'EXPIRED',
    OR: [{ lastCheckResult: null }, { lastCheckResult: { notIn: ['PAID', 'FAILED'] } }],
};

export type StatusQuery = (p: Payment) => Promise<GatewayStatus>;

/** Daraja STK Query: ResultCode 0 = paid, any other code = failed, no code = still pending. */
async function querySandbox(p: Payment): Promise<GatewayStatus> {
    const r = await darajaSandbox.query(p.checkoutRequestId!);
    if (!r) return { state: 'PENDING', reason: 'No result yet' };
    return String(r.ResultCode) === '0'
        ? { state: 'PAID', raw: r }
        : { state: 'FAILED', reason: r.ResultDesc ?? `ResultCode ${r.ResultCode}`, raw: r };
}

export function defaultStatusQuery(): StatusQuery {
    return paymentProvider() === 'sandbox'
        ? querySandbox
        : (p) => dtbService.queryTransactionStatus(p.checkoutRequestId!);
}

export type ReconcileDetail = {
    paymentId: string;
    ref: string;
    result: GatewayStatus['state'] | 'ERROR';
    settle?: SettleResult;
    error?: string;
};

export type ReconcileSummary = {
    runId: string;
    checked: number;
    paid: number;
    failed: number;
    stillPending: number;
    errors: number;
    expired: number;
    /** Gateway said paid, but amount or phone did not match: left for an admin. */
    flagged: number;
    skipped?: string;
    details: ReconcileDetail[];
};

/**
 * Asks the gateway about one payment, settles it when the answer is final, and keeps on the payment
 * when it was asked and what was said.
 */
export async function askGateway(
    p: Payment,
    opts: { query?: StatusQuery; now?: Date; timeoutMs?: number } = {},
): Promise<ReconcileDetail & { unsupported?: string }> {
    const query = opts.query ?? defaultStatusQuery();
    const ref = p.checkoutRequestId!;
    const detail: ReconcileDetail & { unsupported?: string } = { paymentId: p.id, ref, result: 'UNKNOWN' };
    try {
        const answer = query(p);
        const status = opts.timeoutMs ? await Promise.race([answer, giveUpAfter(opts.timeoutMs)]) : await answer;
        if (status.state === 'UNSUPPORTED') return { ...detail, unsupported: status.reason };
        detail.result = status.state;
        if (status.state === 'PAID') {
            detail.settle = await settlePayment({
                ref,
                success: true,
                receipt: status.receipt ?? null,
                mnoReference: status.receipt ?? null,
                cbsReference: status.cbsReference ?? null,
                amount: status.amount ?? null,
                phone: status.phone ?? null,
                source: 'reconciliation',
                details: { source: 'reconciliation', response: status.raw ?? null },
            });
        } else if (status.state === 'FAILED') {
            detail.settle = await settlePayment({
                ref,
                success: false,
                reason: status.reason ?? 'Payment was not completed.',
                details: { source: 'reconciliation', response: status.raw ?? null },
            });
        }
    } catch (err) {
        detail.result = 'ERROR';
        detail.error = String(err instanceof Error ? err.message : err).slice(0, 300);
    }
    await prisma.payment.update({
        where: { id: p.id },
        data: {
            lastCheckedAt: opts.now ?? new Date(),
            checkCount: { increment: 1 },
            lastCheckResult: detail.result === 'ERROR' ? `ERROR: ${detail.error}`.slice(0, 300) : detail.result,
        },
    });
    return detail;
}

const giveUpAfter = (ms: number) => new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms).unref();
});

export async function reconcilePayments(opts: {
    trigger?: string;
    limit?: number;
    now?: Date;
    query?: StatusQuery;
} = {}): Promise<ReconcileSummary> {
    const now = opts.now ?? new Date();
    const query = opts.query ?? defaultStatusQuery();
    const run = await prisma.reconciliationRun.create({ data: { trigger: opts.trigger ?? 'cron', startedAt: now } });
    const summary: ReconcileSummary = { runId: run.id, checked: 0, paid: 0, failed: 0, stillPending: 0, errors: 0, expired: 0, flagged: 0, details: [] };

    const due = await prisma.payment.findMany({
        where: {
            checkoutRequestId: { not: null },
            createdAt: { lt: new Date(now.getTime() - CHECK_AFTER_MS), gt: new Date(now.getTime() - STOP_CHECKING_AFTER_MS) },
            AND: [
                { OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now.getTime() - RECHECK_AFTER_MS) } }] },
                { OR: [{ status: 'PENDING' }, unresolvedExpired] },
            ],
        },
        orderBy: [{ lastCheckedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
        take: opts.limit ?? Number(process.env.RECONCILE_BATCH_SIZE || 25),
    });

    for (const p of due) {
        const detail = await askGateway(p, { query, now });
        if (detail.unsupported) {
            // Nothing can be checked (e.g. DTB_STATUS_URL not set): stop and just expire.
            summary.skipped = detail.unsupported;
            break;
        }
        summary.checked++;
        if (detail.settle === 'settled') summary[detail.result === 'PAID' ? 'paid' : 'failed']++;
        if (detail.settle === 'flagged') summary.flagged++;
        if (detail.result === 'PENDING' || detail.result === 'UNKNOWN') summary.stillPending++;
        if (detail.result === 'ERROR') summary.errors++;
        summary.details.push(detail);
    }

    summary.expired = await expireStalePayments(now);

    await prisma.reconciliationRun.update({
        where: { id: run.id },
        data: {
            finishedAt: new Date(),
            checked: summary.checked, paid: summary.paid, failed: summary.failed,
            stillPending: summary.stillPending, errors: summary.errors, expired: summary.expired,
            details: { skipped: summary.skipped ?? null, flagged: summary.flagged, payments: summary.details } as unknown as Prisma.InputJsonValue,
        },
    });
    if (summary.checked || summary.expired || summary.skipped) {
        console.log(`[Reconcile] checked ${summary.checked}: ${summary.paid} paid, ${summary.failed} failed, ${summary.stillPending} pending, ${summary.errors} error(s); expired ${summary.expired}${summary.skipped ? ` (skipped: ${summary.skipped})` : ''}`);
    }
    return summary;
}
