/**
 * The payment ledger: one Payment row per M-Pesa prompt, settled by callbacks.
 *
 * Rules
 * - Every prompt (registration, raffle, donation, bike hire) creates a PENDING Payment row
 *   with its `purpose`. Callbacks are matched on Payment.checkoutRequestId only.
 * - A success settles any payment that is not PAID yet (money was taken, even if the
 *   attempt was already marked FAILED or EXPIRED). A failure only settles a PENDING one.
 *   Both use a conditional update, so a repeated or late callback changes nothing and
 *   confirmations go out exactly once.
 * - The PENDING row is saved before M-Pesa is asked (beginAttempt), under a lock on the item.
 * - Only one prompt per item may be in flight: a new prompt is refused while a PENDING
 *   attempt is younger than IN_FLIGHT_MS. Older PENDING attempts are first checked with the
 *   bank (services/prompt.ts), then marked EXPIRED (a late success still pays them).
 * - Money that cannot do its job (paid twice, the item cancelled or gone, too little) is marked
 *   on the payment (`problem`) and shown to admins; it is never only logged.
 * - A failure only flags the item ("Payment failed" on the payment page) when it belongs
 *   to the newest attempt, so an old prompt cannot fail a newer one.
 * - A success that reports an amount or phone different from the Payment is never paid
 *   automatically: it is recorded in PaymentFlag and the payment becomes FLAGGED until an
 *   admin accepts or rejects it (resolveFlaggedPayment). A success without an amount or
 *   phone is accepted (DTB's callback may not carry them); reconciliation supplies them
 *   when the status API does. With PAYMENT_PROVIDER=sandbox the amount is the sandbox's
 *   SANDBOX_STK_AMOUNT and the phone is not checked (the sandbox reports a test number).
 */
import type { Payment, Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { applyFailure, applySuccess } from './paymentEffects.js';
import { sendRightAway } from './outbox.js';
import { eventOver, holdBikes, raffleOpen } from './events.js';
import { LOCKED_TX } from './numbering.js';
import { amountDue } from './registrations/amounts.js';
import { closePaidReports, hasOpenReport, reportsOf } from './paymentReports/open.js';

type Tx = Prisma.TransactionClient;

export type PaymentPurpose = 'REGISTRATION' | 'RAFFLE' | 'DONATION' | 'BIKE_HIRE';

export const IN_FLIGHT_MS = 90_000;
export const EXPIRE_AFTER_MS = 30 * 60_000;

/**
 * Which item(s) a payment is for; used to find other attempts for the same item. A
 * registration payment pays its whole entry (entryId); registrationId is the rider row it was
 * started from (kept on the Payment for older reports). `riderShare`: a team split payment that
 * pays registrationId's share only (services/registrations/splitPayment.ts).
 */
export type PaymentTarget =
    | { purpose: 'REGISTRATION'; entryId: string; registrationId: string; riderShare?: boolean }
    | { purpose: 'RAFFLE'; raffleTicketIds: string[] }
    | { purpose: 'DONATION'; donationId: string }
    | { purpose: 'BIKE_HIRE'; bikeHireId: string; registrationId: string };

function attemptsWhere(target: PaymentTarget): Prisma.PaymentWhereInput {
    switch (target.purpose) {
        case 'REGISTRATION': return target.riderShare
            ? { registrationId: target.registrationId, riderShare: true }
            : { registrationGroupId: target.entryId, bikeHireId: null, donationId: null, riderShare: false };
        case 'RAFFLE': return { raffleTicketIds: { hasSome: target.raffleTicketIds } };
        case 'DONATION': return { donationId: target.donationId };
        case 'BIKE_HIRE': return { bikeHireId: target.bikeHireId };
    }
}

/** Seconds until a prompt sent at `sentAt` no longer blocks a new one. */
export const inFlightFor = (sentAt: Date, now = new Date()) => Math.max(1, Math.ceil((sentAt.getTime() + IN_FLIGHT_MS - now.getTime()) / 1000));

/** Why no prompt may be sent for an item now. */
export type NoPrompt =
    | 'busy' // another prompt for it was sent less than IN_FLIGHT_MS ago
    | 'checking' // money came in, or the rider reported it, and waits for an admin: it must not be asked for again
    | 'paid' | 'gone' | 'changed' | 'over' | 'closed' | 'no-bikes';

type Locked = { eventYear: number | null; status: string; amount: number | null };

/** Locks the item until the transaction ends, so two taps are handled one after the other. */
export async function lockItem(tx: Tx, target: PaymentTarget): Promise<Locked[]> {
    switch (target.purpose) {
        case 'REGISTRATION': {
            await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${target.entryId} FOR UPDATE`;
            const entry = await tx.registrationGroup.findUnique({ where: { id: target.entryId } });
            if (!entry) return [];
            if (!target.riderShare) return [{ eventYear: entry.eventYear, status: entry.status, amount: amountDue(entry) }];
            const rider = await tx.registration.findUnique({ where: { id: target.registrationId }, select: { status: true, amountKes: true } });
            return rider ? [{ eventYear: entry.eventYear, status: rider.status, amount: rider.amountKes ?? 0 }] : [];
        }
        case 'RAFFLE':
            return tx.$queryRaw<Locked[]>`SELECT "eventYear", "status", NULL::int AS "amount" FROM "RaffleTicket" WHERE "id" = ANY (${target.raffleTicketIds}) ORDER BY "id" FOR UPDATE`;
        case 'DONATION':
            return tx.$queryRaw<Locked[]>`SELECT "eventYear", CASE WHEN "status" = 'PAID' THEN 'PAID' ELSE 'UNPAID' END AS "status", NULL::int AS "amount" FROM "Donation" WHERE "id" = ${target.donationId} FOR UPDATE`;
        case 'BIKE_HIRE':
            return tx.$queryRaw<Locked[]>`SELECT "eventYear", CASE WHEN "status" = 'PENDING' THEN 'UNPAID' ELSE "status" END AS "status", NULL::int AS "amount" FROM "BikeHire" WHERE "id" = ${target.bikeHireId} FOR UPDATE`;
    }
}

/** Its money is in and has no problem, though the item itself may still be on its way to PAID. */
export async function itemPaid(tx: Tx, target: PaymentTarget): Promise<boolean> {
    return await tx.payment.count({ where: { ...attemptsWhere(target), status: 'PAID', problem: null } }) > 0;
}

/** The unpaid hire bikes this payment would pay for. */
function bikesOf(target: PaymentTarget): Prisma.BikeHireWhereInput | null {
    switch (target.purpose) {
        case 'REGISTRATION': return target.riderShare
            ? { registrationId: target.registrationId, status: 'PENDING' }
            : { registration: { registrationGroupId: target.entryId, status: { not: 'CANCELLED' } }, status: 'PENDING' };
        case 'BIKE_HIRE': return { id: target.bikeHireId };
        default: return null;
    }
}

/** New payments stop once the ride is over, and for tickets once the raffle is closed. */
async function eventStops(tx: Tx, target: PaymentTarget, years: number[]): Promise<'over' | 'closed' | null> {
    if (target.purpose === 'DONATION') return null;
    for (const event of await tx.event.findMany({ where: { year: { in: years } } })) {
        if (target.purpose === 'RAFFLE' ? !raffleOpen(event) : eventOver(event)) return target.purpose === 'RAFFLE' ? 'closed' : 'over';
    }
    return null;
}

/** Money an admin records (services/moneyTools.ts): already received, so only its item and code are checked. */
export type ByHand = { method: string; recordedBy: string; receipt: string | null; note: string };

/** An M-Pesa code pays once. Holds the code until the transaction ends. */
async function codeUsed(tx: Tx, code: string): Promise<boolean> {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`mpesa-code:${code}`}))::text`;
    const [payments, flags] = await Promise.all([
        tx.payment.count({ where: { mpesaReceiptNumber: { equals: code, mode: 'insensitive' }, status: { in: ['PENDING', 'PAID', 'FLAGGED'] } } }),
        tx.paymentFlag.count({ where: { resolvedAt: null, details: { path: ['receipt'], equals: code } } }),
    ]);
    return payments + flags > 0;
}

/**
 * Saves the PENDING payment for a prompt BEFORE M-Pesa is asked, so money can never arrive that we
 * know nothing about. The item is locked while this runs: of two taps at once, one sends a prompt.
 * Older prompts for the item nobody answered are marked EXPIRED (a late success still pays them).
 */
export async function beginAttempt(target: PaymentTarget, ref: string, amount: number, phone: string, now?: Date): Promise<Payment | NoPrompt>;
export async function beginAttempt(target: PaymentTarget, ref: string, amount: number, phone: null, now: Date, byHand: ByHand): Promise<Payment | NoPrompt | 'code-used'>;
export async function beginAttempt(target: PaymentTarget, ref: string, amount: number, phone: string | null, now = new Date(), byHand?: ByHand): Promise<Payment | NoPrompt | 'code-used'> {
    return prisma.$transaction(async (tx) => {
        const items = await lockItem(tx, target);
        if (items.length === 0 || (target.purpose === 'RAFFLE' && items.length !== new Set(target.raffleTicketIds).size)) return 'gone';
        if (items.some(i => i.status === 'CANCELLED' || i.status === 'VOID')) return 'gone';
        if (items.some(i => i.status !== 'UNPAID')) return 'paid';
        if (!byHand && items.some(i => i.amount !== null && i.amount !== Math.round(amount))) return 'changed';

        const where = attemptsWhere(target);
        // Paid while the item is still being settled; paid too little and waiting for an admin; or a
        // prompt that is out. One question, not two: the answer to a prompt does not wait for this
        // lock, and a payment that turned PAID between two questions would be missed by both.
        const taken = await tx.payment.findMany({
            where: { ...where, OR: [{ status: 'FLAGGED' }, { status: 'PAID', problemResolvedAt: null }, { status: 'PENDING', createdAt: { gt: new Date(now.getTime() - IN_FLIGHT_MS) } }] },
            select: { status: true, problem: true },
        });
        if (taken.some(p => p.status === 'PAID' && !p.problem)) return 'paid';
        if (taken.some(p => p.status !== 'PENDING')) return 'checking';
        if (taken.length) return 'busy';

        // The rider says it is paid (services/paymentReports): not asked again until an admin has looked.
        if (!byHand && await hasOpenReport(tx, reportsOf(target))) return 'checking';

        if (byHand?.receipt && await codeUsed(tx, byHand.receipt)) return 'code-used';

        const years = [...new Set(items.flatMap(i => i.eventYear ?? []))];
        const stop = byHand ? null : await eventStops(tx, target, years);
        if (stop) return stop;
        const bikes = byHand ? null : bikesOf(target);
        if (bikes && !await holdBikes(tx, years[0], bikes)) return 'no-bikes';

        await tx.payment.updateMany({ where: { ...where, status: 'PENDING' }, data: { status: 'EXPIRED', failureReason: 'Superseded by a new prompt' } });
        await clearFailure(tx, target);
        return tx.payment.create({ data: {
            ...attemptData(target, ref, amount, phone),
            ...(byHand ? { method: byHand.method, recordedBy: byHand.recordedBy, mpesaReceiptNumber: byHand.receipt } : {}),
        } });
    }, LOCKED_TX);
}

/** A new prompt is on its way: the payment page must not show the previous failure. */
async function clearFailure(tx: Tx, target: PaymentTarget) {
    switch (target.purpose) {
        case 'REGISTRATION':
            if (target.riderShare) return; // a rider's own attempt: the page reads its Payment
            await tx.registrationGroup.updateMany({
                where: { id: target.entryId, OR: [{ paymentFailed: true }, { paymentFailureReason: { not: null } }] },
                data: { paymentFailed: false, paymentFailureReason: null },
            });
            return;
        case 'RAFFLE':
            await tx.raffleTicket.updateMany({
                where: { id: { in: target.raffleTicketIds }, status: 'UNPAID' },
                data: { paymentFailed: false, failureReason: null },
            });
            return;
        case 'DONATION':
            await tx.donation.updateMany({
                where: { id: target.donationId, status: 'FAILED' },
                data: { status: 'PENDING', failureReason: null },
            });
            return;
        case 'BIKE_HIRE':
            return;
    }
}

const attemptData = (target: PaymentTarget, ref: string, amount: number, phone: string | null): Prisma.PaymentUncheckedCreateInput => ({
    purpose: target.purpose,
    checkoutRequestId: ref,
    amount,
    phone,
    status: 'PENDING',
    registrationId: 'registrationId' in target ? target.registrationId : null,
    registrationGroupId: target.purpose === 'REGISTRATION' ? target.entryId : null,
    riderShare: target.purpose === 'REGISTRATION' && !!target.riderShare,
    raffleTicketIds: target.purpose === 'RAFFLE' ? target.raffleTicketIds : [],
    donationId: target.purpose === 'DONATION' ? target.donationId : null,
    bikeHireId: target.purpose === 'BIKE_HIRE' ? target.bikeHireId : null,
});

/** A PENDING ledger row without the checks of beginAttempt (money an admin types in; tests). */
export function recordAttempt(target: PaymentTarget, ref: string, amount: number, phone: string | null) {
    return prisma.payment.create({ data: attemptData(target, ref, amount, phone) });
}

/** The prompts still waiting for an answer that a new try for this item would replace. */
export function openAttempts(target: PaymentTarget) {
    return prisma.payment.findMany({ where: { ...attemptsWhere(target), status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
}

export type PaymentOutcome = {
    ref: string;
    success: boolean;
    reason?: string | null;
    receipt?: string | null;
    mnoReference?: string | null;
    cbsReference?: string | null;
    /** What the gateway says was paid; checked against the Payment when present. */
    amount?: number | string | null;
    phone?: string | number | null;
    /** Where the outcome came from (recorded on a flag). */
    source?: 'callback' | 'reconciliation';
    details?: unknown;
};

export type SettleResult = 'settled' | 'ignored' | 'unknown' | 'flagged';

/** Last 9 digits: 0711..., 254711..., +254 711 ... are the same number. */
export function samePhone(a: string, b: string): boolean {
    const da = a.replace(/\D/g, '');
    const db = b.replace(/\D/g, '');
    return da.length >= 9 && db.length >= 9 && da.slice(-9) === db.slice(-9);
}

/**
 * Compares a phone reported by the gateway with ours. M-Pesa often masks the number
 * ("2547****126", "254 7XX XXX 126"): masked digits are skipped and the visible ones must
 * match. Returns null when the reported value is too short to tell (nothing is checked).
 */
export function phoneMatches(received: string, ours: string): boolean | null {
    const got = received.replace(/[^0-9*xX]/g, '').toUpperCase();
    const want = ours.replace(/\D/g, '');
    if (got.length < 9 || want.length < 9) return null;
    const g = got.slice(-9);
    const w = want.slice(-9);
    const visible = [...g].filter(c => c !== '*' && c !== 'X').length;
    if (visible < 3) return null;
    return [...g].every((c, i) => c === '*' || c === 'X' || c === w[i]);
}

/**
 * The amount the prompt actually asked for. The Daraja sandbox charges SANDBOX_STK_AMOUNT
 * (KES 1 by default) instead of the real price; config.ts refuses the sandbox in production.
 */
export function promptedAmount(p: Pick<Payment, 'amount'>, env: NodeJS.ProcessEnv = process.env): number {
    if (env.PAYMENT_PROVIDER === 'sandbox' && env.SANDBOX_STK_AMOUNT !== 'actual') return Number(env.SANDBOX_STK_AMOUNT || 1);
    return Math.round(p.amount);
}

/** Compares what the gateway reported with the Payment. Missing values are not checked. */
export function checkOutcome(p: Pick<Payment, 'amount' | 'phone'>, o: Pick<PaymentOutcome, 'amount' | 'phone'>):
    { ok: true } | { ok: false; kind: string; expected: Record<string, unknown>; received: Record<string, unknown> } {
    const problems: string[] = [];
    const expected: Record<string, unknown> = {};
    const received: Record<string, unknown> = {};
    if (o.amount !== undefined && o.amount !== null && o.amount !== '') {
        const got = Number(o.amount);
        const want = promptedAmount(p);
        if (!Number.isFinite(got) || Math.round(got) !== want) {
            problems.push('AMOUNT_MISMATCH');
            expected.amount = want;
            received.amount = o.amount;
        }
    }
    // The Daraja sandbox reports its own test number, so the phone is only checked for DTB.
    if (process.env.PAYMENT_PROVIDER !== 'sandbox' && o.phone !== undefined && o.phone !== null && String(o.phone) !== '' && p.phone) {
        if (phoneMatches(String(o.phone), p.phone) === false) {
            problems.push('PHONE_MISMATCH');
            expected.phone = p.phone;
            received.phone = String(o.phone);
        }
    }
    return problems.length ? { ok: false, kind: problems.join(','), expected, received } : { ok: true };
}

export function purposeOf(p: Payment): PaymentPurpose | null {
    if (p.purpose) return p.purpose as PaymentPurpose;
    if (p.bikeHireId) return 'BIKE_HIRE';
    if (p.donationId) return 'DONATION';
    if (p.raffleTicketIds.length > 0) return 'RAFFLE';
    if (p.registrationId) return 'REGISTRATION';
    return null;
}

/**
 * Prompts started before the ledger existed have no Payment row for raffle tickets or
 * donations; create one from the item that carries the reference.
 */
async function legacyPayment(ref: string): Promise<Payment | null> {
    const tickets = await prisma.raffleTicket.findMany({ where: { checkoutRequestId: ref } });
    if (tickets.length > 0) {
        return prisma.payment.create({
            data: {
                purpose: 'RAFFLE', checkoutRequestId: ref, raffleTicketIds: tickets.map(t => t.id),
                phone: tickets[0].phoneNumber, amount: tickets.reduce((sum, t) => sum + (t.priceKes ?? 1000), 0), status: 'PENDING',
            },
        });
    }
    const donation = await prisma.donation.findFirst({ where: { checkoutRequestId: ref } });
    if (donation) {
        return prisma.payment.create({
            data: { purpose: 'DONATION', checkoutRequestId: ref, donationId: donation.id, phone: donation.phone, amount: donation.amount, status: 'PENDING' },
        });
    }
    return null;
}

/** Is this the newest attempt for its item? Only the newest may flag the item as failed. */
async function isNewestAttempt(p: Payment, purpose: PaymentPurpose): Promise<boolean> {
    const target: PaymentTarget | null =
        purpose === 'REGISTRATION' && p.registrationGroupId ? { purpose, entryId: p.registrationGroupId, registrationId: p.registrationId ?? '', riderShare: p.riderShare }
            : purpose === 'RAFFLE' ? { purpose, raffleTicketIds: p.raffleTicketIds }
                : purpose === 'DONATION' && p.donationId ? { purpose, donationId: p.donationId }
                    : purpose === 'BIKE_HIRE' && p.bikeHireId && p.registrationId ? { purpose, bikeHireId: p.bikeHireId, registrationId: p.registrationId }
                        : null;
    if (!target) return true;
    const newer = await prisma.payment.count({ where: { ...attemptsWhere(target), id: { not: p.id }, createdAt: { gt: p.createdAt } } });
    return newer === 0;
}

/** Money for a reference we do not know: kept, and shown to admins (services/moneyTools.ts). */
async function keepUnmatched(o: PaymentOutcome) {
    const kes = Math.round(Number(o.amount));
    const seen = { success: true, receipt: o.receipt ?? o.mnoReference ?? null, amountKes: o.amount != null && Number.isFinite(kes) ? kes : null, phone: o.phone != null ? String(o.phone) : null, payload: (o.details ?? undefined) as Prisma.InputJsonValue | undefined };
    await prisma.unmatchedCallback.upsert({ where: { reference: o.ref }, create: { reference: o.ref, ...seen }, update: seen });
}

/** Applies a gateway callback (DTB or Daraja) to the ledger and the item it pays for. */
export async function settlePayment(o: PaymentOutcome): Promise<SettleResult> {
    const payment = (await prisma.payment.findUnique({ where: { checkoutRequestId: o.ref } })) ?? (await legacyPayment(o.ref));
    if (!payment) {
        if (o.success) await keepUnmatched(o);
        return 'unknown';
    }
    const purpose = purposeOf(payment);

    if (o.success) {
        const check = checkOutcome(payment, o);
        if (!check.ok) return flagPayment(payment, o, check);
    }

    const receipt = o.receipt || o.mnoReference || null;
    if (o.success && receipt && !payment.recordedBy && payment.status !== 'PAID') {
        // An admin matched this money by its code before the bank's own answer came.
        const known = await prisma.payment.findFirst({ where: { id: { not: payment.id }, status: 'PAID', recordedBy: { not: null }, mpesaReceiptNumber: { equals: receipt, mode: 'insensitive' } }, select: { id: true } });
        if (known) {
            await prisma.payment.updateMany({ where: { id: payment.id, status: { not: 'PAID' } }, data: { status: 'EXPIRED', failureReason: `Same money as payment ${known.id}` } });
            return 'ignored';
        }
    }
    const moved = await prisma.payment.updateMany({
        // FLAGGED waits for an admin: no callback may settle it.
        where: o.success ? { id: payment.id, status: { notIn: ['PAID', 'FLAGGED'] } } : { id: payment.id, status: 'PENDING' },
        data: {
            status: o.success ? 'PAID' : 'FAILED',
            failureReason: o.success ? null : (o.reason ?? 'Payment was not completed.'),
            mpesaReceiptNumber: receipt,
            mnoReference: o.mnoReference || receipt,
            cbsReference: o.cbsReference || null,
            paymentDetails: (o.details ?? undefined) as Prisma.InputJsonValue | undefined,
            ...(purpose && !payment.purpose ? { purpose } : {}),
        },
    });
    if (moved.count === 0) {
        // A repeated success runs the effects again. Each step is conditional (only an UNPAID entry
        // is paid, a numbered rider keeps the bib, confirmations are de-duplicated), so this does
        // nothing when they ran, and finishes them when the first callback failed half way.
        if (o.success && payment.status === 'PAID' && !payment.problem) await sendRightAway(() => applySuccess(payment, purpose, receipt, { repeat: true }));
        console.log(`[Payments] ${o.ref}: already ${payment.status}; ${o.success ? 'success' : 'failure'} callback ignored`);
        return 'ignored';
    }

    // Confirmations go out now, not on the next outbox run (which may be a day away on Vercel).
    if (o.success) {
        await sendRightAway(() => applySuccess(payment, purpose, receipt));
        // The minute job closes them too, so a problem here must not fail the callback.
        await closePaidReports().catch(err => console.error('[Payments] could not close payment reports:', err));
    }
    else if (purpose && await isNewestAttempt(payment, purpose)) await applyFailure(payment, purpose, o.reason ?? 'Payment was not completed.');
    return 'settled';
}

/**
 * Records a success that does not match the Payment. A payment that is not PAID yet becomes
 * FLAGGED (conditional update, so a racing callback cannot be overwritten); a PAID one keeps
 * its status and only gets the flag row for admins to look at.
 */
async function flagPayment(
    payment: Payment,
    o: PaymentOutcome,
    check: { kind: string; expected: Record<string, unknown>; received: Record<string, unknown> },
): Promise<SettleResult> {
    const reason = `${check.kind}: expected ${JSON.stringify(check.expected)}, received ${JSON.stringify(check.received)}`;
    await prisma.paymentFlag.create({
        data: {
            paymentId: payment.id,
            source: o.source ?? 'callback',
            kind: check.kind,
            expected: check.expected as Prisma.InputJsonValue,
            received: check.received as Prisma.InputJsonValue,
            statusWas: payment.status,
            details: { receipt: o.receipt ?? o.mnoReference ?? null, cbsReference: o.cbsReference ?? null, payload: (o.details ?? null) as Prisma.InputJsonValue } as Prisma.InputJsonValue,
        },
    });
    await prisma.payment.updateMany({
        where: { id: payment.id, status: { notIn: ['PAID', 'FLAGGED'] } },
        data: { status: 'FLAGGED', flaggedAt: new Date(), flagReason: reason.slice(0, 500) },
    });
    console.warn(`[Payments] ${payment.checkoutRequestId}: success ${o.source ?? 'callback'} does not match the payment (${check.kind}); flagged for admin review`);
    return 'flagged';
}

/** The amount the bank reported on a flag, when it was the amount that did not match. */
function receivedOf(flag: { received: Prisma.JsonValue } | null): number | null {
    const amount = Math.round(Number((flag?.received as { amount?: unknown } | null)?.amount));
    return Number.isFinite(amount) ? amount : null;
}

/**
 * Admin decision on a FLAGGED payment. "accept" pays it (and the item, with confirmations)
 * using the receipt from the flagged callback; "reject" marks it FAILED. Open flags are closed.
 */
export async function resolveFlaggedPayment(
    paymentId: string,
    action: 'accept' | 'reject',
    by: string,
    note?: string,
): Promise<'resolved' | 'not-flagged'> {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment || payment.status !== 'FLAGGED') return 'not-flagged';
    const flag = await prisma.paymentFlag.findFirst({ where: { paymentId, resolvedAt: null }, orderBy: { createdAt: 'desc' } });
    const receipt = ((flag?.details as { receipt?: string | null } | null)?.receipt) ?? null;

    // The books show what came in, not what was asked for.
    const received = receivedOf(flag);
    const moved = await prisma.payment.updateMany({
        where: { id: paymentId, status: 'FLAGGED' },
        data: action === 'accept'
            ? { status: 'PAID', failureReason: null, mpesaReceiptNumber: receipt, mnoReference: receipt, ...(received !== null && received !== Math.round(payment.amount) ? { amount: received, askedKes: Math.round(payment.amount) } : {}) }
            : { status: 'FAILED', failureReason: `Rejected by admin: ${note ?? payment.flagReason ?? 'callback did not match'}`.slice(0, 500) },
    });
    if (moved.count === 0) return 'not-flagged';

    await prisma.paymentFlag.updateMany({
        where: { paymentId, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedBy: by, resolution: action === 'accept' ? 'ACCEPTED' : 'REJECTED', note: note ?? null },
    });
    // Accepted as it is: the item is paid even when the money is less than its price.
    if (action === 'accept') await sendRightAway(() => applySuccess(payment, purposeOf(payment), receipt, { accepted: true }));
    return 'resolved';
}

/** Marks prompts nobody answered as EXPIRED. A late success still pays them. */
export async function expireStalePayments(now = new Date()): Promise<number> {
    const { count } = await prisma.payment.updateMany({
        where: { status: 'PENDING', createdAt: { lt: new Date(now.getTime() - EXPIRE_AFTER_MS) } },
        data: { status: 'EXPIRED', failureReason: 'No answer from M-Pesa' },
    });
    return count;
}

/** Only recent cases are finished on their own; older ones go through `npm run repair:paid`. */
const FINISH_WITHIN_MS = 48 * 3600_000;

/**
 * Finishes items whose payment is PAID while the item is not: a settle that stopped half way (the
 * server restarted, a transaction aborted) and no repeated callback came. The same effects as a
 * repeated success callback, so it is safe to run every minute. Money marked as a problem waits
 * for an admin and is left alone.
 */
export async function finishPaidItems(now = new Date()): Promise<number> {
    const recent = {
        status: 'PAID' as const,
        problem: null,
        // The lower limit leaves a callback that is settling right now alone.
        updatedAt: { gt: new Date(now.getTime() - FINISH_WITHIN_MS), lt: new Date(now.getTime() - 60_000) },
    };
    const oldest = { orderBy: { createdAt: 'asc' as const }, take: 20 };
    const [entries, shares, tickets, donations, bikes] = await Promise.all([
        // Entry payments only: a bike hire paid on its own is linked to the entry too.
        prisma.payment.findMany({ ...oldest, where: { ...recent, riderShare: false, bikeHireId: null, registrationGroupId: { not: null }, registrationGroup: { status: 'UNPAID' } } }),
        // Team split payment: a rider's share PAID while the rider is still UNPAID.
        prisma.$queryRaw<{ id: string }[]>`
            SELECT p."id" FROM "Payment" p JOIN "Registration" r ON r."id" = p."registrationId"
            WHERE p."riderShare" AND p."status" = 'PAID' AND p."problem" IS NULL AND r."status" = 'UNPAID'
              AND p."updatedAt" > ${recent.updatedAt.gt} AND p."updatedAt" < ${recent.updatedAt.lt}
            ORDER BY p."createdAt" LIMIT 20`,
        prisma.payment.findMany({ ...oldest, where: { ...recent, raffleTickets: { some: { raffleTicket: { OR: [{ status: 'UNPAID' }, { status: 'PAID', ticketNumber: null }] } } } } }),
        prisma.payment.findMany({ ...oldest, where: { ...recent, donation: { status: { not: 'PAID' } } } }),
        prisma.payment.findMany({ ...oldest, where: { ...recent, bikeHire: { status: 'PENDING' } } }),
    ]);
    const shareRows = shares.length ? await prisma.payment.findMany({ where: { id: { in: shares.map(p => p.id) } } }) : [];
    let finished = 0;
    for (const p of [...entries, ...shareRows, ...tickets, ...donations, ...bikes]) {
        try {
            await sendRightAway(() => applySuccess(p, purposeOf(p), p.mpesaReceiptNumber, { repeat: true }));
            finished++;
        } catch (err) {
            console.error(`[Payments] Could not finish the item of paid payment ${p.id}:`, err);
        }
    }
    if (finished) console.warn(`[Payments] Finished ${finished} paid item(s) that were left unpaid`);
    return finished;
}
