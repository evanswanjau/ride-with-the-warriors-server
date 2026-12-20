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
 * - The row is written before the gateway is asked, under a lock on the item (beginAttempt).
 * - Only one prompt per item may be in flight: a new prompt is refused while a PENDING
 *   attempt is younger than IN_FLIGHT_MS. Older PENDING attempts are marked EXPIRED
 *   when a new prompt starts (a late success still pays them).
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

export type PaymentPurpose = 'REGISTRATION' | 'RAFFLE' | 'DONATION' | 'BIKE_HIRE';

export const IN_FLIGHT_MS = 90_000;
export const EXPIRE_AFTER_MS = 30 * 60_000;
export const RAFFLE_TICKET_PRICE = 1000;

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

/**
 * Holds the row(s) the payment is for until the transaction ends, so two requests for the same
 * item are handled one after the other.
 */
async function lockItem(tx: Prisma.TransactionClient, target: PaymentTarget) {
    switch (target.purpose) {
        case 'REGISTRATION':
            if (target.riderShare) await tx.$queryRaw`SELECT "id" FROM "Registration" WHERE "id" = ${target.registrationId} FOR UPDATE`;
            else await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${target.entryId} FOR UPDATE`;
            return;
        case 'RAFFLE':
            await tx.$queryRaw`SELECT "id" FROM "RaffleTicket" WHERE "id" = ANY(${target.raffleTicketIds}) ORDER BY "id" FOR UPDATE`;
            return;
        case 'DONATION':
            await tx.$queryRaw`SELECT "id" FROM "Donation" WHERE "id" = ${target.donationId} FOR UPDATE`;
            return;
        case 'BIKE_HIRE':
            await tx.$queryRaw`SELECT "id" FROM "BikeHire" WHERE "id" = ${target.bikeHireId} FOR UPDATE`;
    }
}

export type Attempt =
    | { state: 'ok'; paymentId: string }
    /** Another prompt for this item is still in flight, for `retryAfterSeconds` more. */
    | { state: 'busy'; retryAfterSeconds: number }
    /** The item was paid while this request was on its way. */
    | { state: 'paid' };

/** Seconds until a prompt sent at `sentAt` no longer blocks a new one. */
export const inFlightFor = (sentAt: Date, now = new Date()) => Math.max(1, Math.ceil((sentAt.getTime() + IN_FLIGHT_MS - now.getTime()) / 1000));

/**
 * Call before sending a prompt. Records the PENDING attempt first, under a lock on the item: the
 * gateway takes seconds to answer, and a second request in that time must find this one and not
 * ask for the money again. Follow with attemptSent or attemptRefused.
 */
export async function beginAttempt(target: PaymentTarget, amount: number, phone: string, now = new Date()): Promise<Attempt> {
    const where = attemptsWhere(target);
    const attempt = await prisma.$transaction(async (tx): Promise<Attempt> => {
        await lockItem(tx, target);
        if (await tx.payment.count({ where: { ...where, status: 'PAID' } })) return { state: 'paid' };
        const recent = await tx.payment.findFirst({
            where: { ...where, status: 'PENDING', createdAt: { gt: new Date(now.getTime() - IN_FLIGHT_MS) } },
            orderBy: { createdAt: 'desc' },
        });
        if (recent) return { state: 'busy', retryAfterSeconds: inFlightFor(recent.createdAt, now) };
        await tx.payment.updateMany({
            where: { ...where, status: 'PENDING' },
            data: { status: 'EXPIRED', failureReason: 'Superseded by a new prompt' },
        });
        return { state: 'ok', paymentId: (await recordAttempt(target, null, amount, phone, tx)).id };
    });
    if (attempt.state === 'ok') await clearFailure(target);
    return attempt;
}

/** The gateway accepted the prompt: its reference is what the callback is matched on. */
export async function attemptSent(paymentId: string, ref: string): Promise<void> {
    await prisma.payment.update({ where: { id: paymentId }, data: { checkoutRequestId: ref } });
}

/** The gateway refused the prompt (or could not be asked), so a new one may be sent at once. */
export async function attemptRefused(paymentId: string, reason: string): Promise<void> {
    await prisma.payment.updateMany({
        where: { id: paymentId, status: 'PENDING', checkoutRequestId: null },
        data: { status: 'FAILED', failureReason: reason.slice(0, 500) },
    }).catch(err => console.error('[Payments] Could not mark the attempt failed:', err));
}

/** A new prompt is on its way: the payment page must not show the previous failure. */
async function clearFailure(target: PaymentTarget) {
    switch (target.purpose) {
        case 'REGISTRATION':
            if (target.riderShare) return; // a rider's own attempt: the page reads its Payment
            await prisma.registrationGroup.updateMany({
                where: { id: target.entryId, OR: [{ paymentFailed: true }, { paymentFailureReason: { not: null } }] },
                data: { paymentFailed: false, paymentFailureReason: null },
            });
            return;
        case 'RAFFLE':
            await prisma.raffleTicket.updateMany({
                where: { id: { in: target.raffleTicketIds }, status: 'UNPAID' },
                data: { paymentFailed: false, failureReason: null },
            });
            return;
        case 'DONATION':
            await prisma.donation.updateMany({
                where: { id: target.donationId, status: 'FAILED' },
                data: { status: 'PENDING', failureReason: null },
            });
            return;
        case 'BIKE_HIRE':
            return;
    }
}

/** The PENDING ledger row for a prompt; `ref` is null until the gateway has accepted it. */
export function recordAttempt(target: PaymentTarget, ref: string | null, amount: number, phone: string, client: Pick<Prisma.TransactionClient, 'payment'> = prisma) {
    return client.payment.create({
        data: {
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
        },
    });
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

function purposeOf(p: Payment): PaymentPurpose | null {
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
                phone: tickets[0].phoneNumber, amount: RAFFLE_TICKET_PRICE * tickets.length, status: 'PENDING',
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

/** Applies a gateway callback (DTB or Daraja) to the ledger and the item it pays for. */
export async function settlePayment(o: PaymentOutcome): Promise<SettleResult> {
    const payment = (await prisma.payment.findUnique({ where: { checkoutRequestId: o.ref } })) ?? (await legacyPayment(o.ref));
    if (!payment) return 'unknown';
    const purpose = purposeOf(payment);

    if (o.success) {
        const check = checkOutcome(payment, o);
        if (!check.ok) return flagPayment(payment, o, check);
    }

    const receipt = o.receipt || o.mnoReference || null;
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
        if (o.success && payment.status === 'PAID') await sendRightAway(() => applySuccess(payment, purpose, receipt, { repeat: true }));
        console.log(`[Payments] ${o.ref}: already ${payment.status}; ${o.success ? 'success' : 'failure'} callback ignored`);
        return 'ignored';
    }

    // Confirmations go out now, not on the next outbox run (which may be a day away on Vercel).
    if (o.success) await sendRightAway(() => applySuccess(payment, purpose, receipt));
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

    const moved = await prisma.payment.updateMany({
        where: { id: paymentId, status: 'FLAGGED' },
        data: action === 'accept'
            ? { status: 'PAID', failureReason: null, mpesaReceiptNumber: receipt, mnoReference: receipt }
            : { status: 'FAILED', failureReason: `Rejected by admin: ${note ?? payment.flagReason ?? 'callback did not match'}`.slice(0, 500) },
    });
    if (moved.count === 0) return 'not-flagged';

    await prisma.paymentFlag.updateMany({
        where: { paymentId, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedBy: by, resolution: action === 'accept' ? 'ACCEPTED' : 'REJECTED', note: note ?? null },
    });
    if (action === 'accept') await sendRightAway(() => applySuccess(payment, purposeOf(payment), receipt));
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
 * Finishes entries whose registration payment is PAID while the entry is still UNPAID: a settle
 * that stopped half way (a function stopped, a transaction aborted) and no repeated callback came.
 * The same effects as a repeated success callback, so it is safe to run every minute.
 */
export async function finishPaidEntries(now = new Date()): Promise<number> {
    const recent = {
        status: 'PAID' as const,
        createdAt: { gt: new Date(now.getTime() - FINISH_WITHIN_MS) },
        // Leaves a callback that is settling right now alone.
        updatedAt: { lt: new Date(now.getTime() - 60_000) },
    };
    const entries = await prisma.payment.findMany({
        where: { ...recent, riderShare: false, registrationGroupId: { not: null }, registrationGroup: { status: 'UNPAID' } },
        orderBy: { createdAt: 'asc' },
        take: 20,
    });
    // Team split payment: a rider's share PAID while the rider is still UNPAID.
    const shares = await prisma.payment.findMany({ where: { ...recent, riderShare: true, registrationId: { not: null } }, orderBy: { createdAt: 'asc' } });
    const unpaid = new Set((await prisma.registration.findMany({
        where: { id: { in: shares.map(p => p.registrationId!) }, status: 'UNPAID' }, select: { id: true },
    })).map(r => r.id));
    const stuck = [...entries, ...shares.filter(p => unpaid.has(p.registrationId!)).slice(0, 20)];
    let finished = 0;
    for (const p of stuck) {
        try {
            await sendRightAway(() => applySuccess(p, 'REGISTRATION', p.mpesaReceiptNumber, { repeat: true }));
            finished++;
        } catch (err) {
            console.error(`[Payments] Could not finish paid entry for payment ${p.id}:`, err);
        }
    }
    if (finished) console.warn(`[Payments] Finished ${finished} paid entries that were left unpaid`);
    return finished;
}
