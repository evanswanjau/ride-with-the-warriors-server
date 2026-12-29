/**
 * What an admin can do about money outside the normal M-Pesa prompts:
 * - match an M-Pesa payment we never heard about, by the code on the payer's phone;
 * - record cash or a bank transfer;
 * - close a payment that could not do its job (`problem`): given back, or fine as it is.
 * All of them end in the same ledger and the same effects as an answered prompt.
 */
import { randomUUID } from 'crypto';
import type { Payment, Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { eventForYear } from './events.js';
import { sendRightAway } from './outbox.js';
import { applySuccess } from './paymentEffects.js';
import { beginAttempt, purposeOf, settlePayment, type NoPrompt, type PaymentTarget } from './payments.js';
import { getRider } from './registrations/entries.js';
import { freshDraft, missingForPayment } from './registrations/entryPayment.js';
import { DraftError } from './registrations/drafts.js';
import { fixTeam, isSplit } from './registrations/splitPayment.js';

export class MoneyError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export type PaidItem = { registrationId?: string; raffleTicketIds?: string[]; donationId?: string; bikeHireId?: string };
export type HandPayment = PaidItem & {
    method: 'MPESA' | 'CASH' | 'BANK';
    amountKes: number;
    note: string;
    /** The M-Pesa code, or a bank reference. */
    receipt?: string | null;
};

const notFound = (what: string) => new MoneyError(404, 'NOT_FOUND', `${what} not found`);

/** What the money is for. A team paying rider by rider is paid for one rider; any other entry as a whole. */
async function targetOf(item: PaidItem): Promise<PaymentTarget> {
    if (item.registrationId) {
        const rider = await getRider(item.registrationId);
        const entry = rider?.registrationGroup;
        if (!rider || !entry) throw notFound('Registration');
        if (entry.status === 'UNPAID') {
            if (isSplit(entry)) {
                await fixTeam(entry, true);
                return { purpose: 'REGISTRATION', entryId: entry.id, registrationId: rider.id, riderShare: true };
            }
            const event = await eventForYear(entry.eventYear);
            const missing = await missingForPayment(await freshDraft(entry, event, true), event);
            if (missing.length) throw new MoneyError(409, 'ENTRY_INCOMPLETE', `This entry is not complete yet. ${missing[0].message}`);
        }
        return { purpose: 'REGISTRATION', entryId: entry.id, registrationId: rider.id };
    }
    if (item.raffleTicketIds?.length) return { purpose: 'RAFFLE', raffleTicketIds: [...new Set(item.raffleTicketIds)] };
    if (item.donationId) return { purpose: 'DONATION', donationId: item.donationId };
    if (item.bikeHireId) {
        const hire = await prisma.bikeHire.findUnique({ where: { id: item.bikeHireId }, include: { registration: { select: { status: true } } } });
        if (!hire) throw notFound('Bike hire');
        if (hire.registration.status === 'UNPAID') throw new MoneyError(409, 'PAY_WITH_REGISTRATION', 'The bike is part of this entry. Record the payment for the entry.');
        return { purpose: 'BIKE_HIRE', bikeHireId: hire.id, registrationId: hire.registrationId };
    }
    throw new MoneyError(400, 'VALIDATION', 'Say what the money is for.');
}

const REFUSED: Record<NoPrompt | 'code-used', [number, string, string]> = {
    'code-used': [409, 'CODE_USED', 'That code is already on another payment. Search Payments for it.'],
    busy: [409, 'PAYMENT_IN_PROGRESS', 'An M-Pesa prompt for this was just sent. Wait two minutes, then look again.'],
    checking: [409, 'PAYMENT_BEING_CHECKED', 'Money for this is already waiting under "To sort out". Decide on that payment first.'],
    paid: [409, 'ALREADY_PAID', 'This is already paid.'],
    gone: [409, 'NOT_AVAILABLE', 'This was cancelled or removed.'],
    changed: [409, 'PRICE_CHANGED', 'The price changed just now. Look again.'],
    over: [409, 'EVENT_OVER', 'This event is over.'],
    closed: [409, 'RAFFLE_CLOSED', 'The raffle is closed.'],
    'no-bikes': [409, 'BIKES_SOLD_OUT', 'All hire bikes are taken.'],
};

/** Saves money that came in outside a prompt, and pays its item with the usual confirmations. */
export async function recordHandPayment(input: HandPayment, by: string): Promise<Payment> {
    let target: PaymentTarget;
    try {
        target = await targetOf(input);
    } catch (err) {
        // The draft's own words for a fresh prompt are for the rider ("complete it on your phone").
        if (err instanceof DraftError && err.code === 'PAYMENT_IN_PROGRESS') throw new MoneyError(...REFUSED.busy);
        if (err instanceof DraftError) throw new MoneyError(err.status, err.code, err.message);
        throw err;
    }
    const ref = `${input.method}-${randomUUID()}`;
    const receipt = input.receipt?.trim().toUpperCase() || null;
    const begun = await beginAttempt(target, ref, input.amountKes, null, new Date(), { method: input.method, recordedBy: by, receipt, note: input.note });
    if (typeof begun === 'string') throw new MoneyError(...REFUSED[begun]);
    await settlePayment({ ref, success: true, receipt, details: { recordedBy: by, note: input.note } });
    if (receipt) {
        await prisma.unmatchedCallback.updateMany({ where: { receipt, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedBy: by, note: `Matched to payment ${begun.id}` } });
    }
    return prisma.payment.findUniqueOrThrow({ where: { id: begun.id } });
}

/**
 * Closes a payment's problem. "refunded": the money (or `amountKes` of it) went back. "ok": it is
 * fine as it is; a SHORT payment then pays its item.
 */
export async function resolveProblem(id: string, action: 'refunded' | 'ok', by: string, note: string, amountKes?: number): Promise<Payment> {
    const p = await prisma.payment.findUnique({ where: { id } });
    if (!p?.problem || p.problemResolvedAt) throw new MoneyError(409, 'NO_PROBLEM', 'This payment is not waiting for a decision.');
    const received = Math.round(p.amount);
    if (action === 'refunded') {
        if (p.problem === 'EXTRA' && amountKes === undefined) throw new MoneyError(400, 'VALIDATION', 'Say how much was given back.');
        if (amountKes !== undefined && amountKes > received) throw new MoneyError(400, 'VALIDATION', `Only KES ${received.toLocaleString('en-KE')} came in.`);
    } else if (p.problem === 'SHORT') {
        const problem = await sendRightAway(() => applySuccess(p, purposeOf(p), p.mpesaReceiptNumber, { accepted: true }));
        if (problem) {
            await prisma.payment.update({ where: { id }, data: { problem } });
            throw new MoneyError(409, problem === 'DUPLICATE' ? 'ALREADY_PAID' : 'NOT_AVAILABLE', 'This was paid another way or removed, so the money has to go back.');
        }
    }
    const closed = await prisma.payment.updateMany({
        where: { id, problemResolvedAt: null },
        data: {
            problemResolvedAt: new Date(), problemResolvedBy: by, problemNote: note, problemResolution: action === 'refunded' ? 'REFUNDED' : 'OK',
            ...(action === 'refunded' ? { refundedKes: amountKes ?? received } : {}),
        },
    });
    if (closed.count === 0) throw new MoneyError(409, 'NO_PROBLEM', 'Another admin just decided on this payment.');
    return prisma.payment.findUniqueOrThrow({ where: { id } });
}

/** Money given back on the payments of `where`: closed problems, and the refund notes of their entries. */
export async function refundedKes(where: Prisma.PaymentWhereInput): Promise<number> {
    const [direct, notes] = await Promise.all([
        prisma.payment.aggregate({ where, _sum: { refundedKes: true } }),
        prisma.refundNote.findMany({ where: { amountKes: { gt: 0 } }, select: { registrationGroupId: true, amountKes: true } }),
    ]);
    const entries = notes.length === 0 ? [] : await prisma.payment.findMany({
        where: { AND: [where, { state: 'PAID', registrationGroupId: { in: [...new Set(notes.map(n => n.registrationGroupId))] } }] },
        select: { registrationGroupId: true }, distinct: ['registrationGroupId'],
    });
    const shown = new Set(entries.map(e => e.registrationGroupId));
    return (direct._sum.refundedKes ?? 0) + notes.filter(n => shown.has(n.registrationGroupId)).reduce((sum, n) => sum + (n.amountKes ?? 0), 0);
}

export const unmatchedMoney = (all: boolean) =>
    prisma.unmatchedCallback.findMany({ where: { success: true, ...(all ? {} : { resolvedAt: null }) }, orderBy: { createdAt: 'desc' }, take: 200, omit: { payload: true } });

export async function resolveUnmatched(id: string, by: string, note: string): Promise<boolean> {
    const { count } = await prisma.unmatchedCallback.updateMany({ where: { id, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedBy: by, note } });
    return count > 0;
}
