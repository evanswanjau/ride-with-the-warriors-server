/**
 * Paying for an entry: the M-Pesa prompt (and a free entry's confirmation). The amount is
 * always the entry's, never the caller's. The callback settles it (services/payments.ts).
 *
 * A saved draft is paid only when its check passes (services/registrations/draftCheck.ts), so a
 * team cannot pay with members still to fill in their details. A team's captain pays for the
 * whole team: the payment is linked to the entry and the amount is the entry's. A per-rider share
 * (split payment) is not built; each rider row keeps its share (amountKes) so it could be.
 */
import type { RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { paymentGateway } from '../paymentGateway.js';
import { attemptRefused, attemptSent, beginAttempt, IN_FLIGHT_MS, type PaymentTarget } from '../payments.js';
import { eventForYear, type EventRow } from '../events.js';
import { assertRoomWithHolds, holdPlaces, PlacesHeldError, releasePlaces, RiderCapReachedError } from '../riderCap.js';
import { LOCKED_TX } from '../numbering.js';
import { amountDue } from './entries.js';
import { settleEntryPaid } from './settlement.js';
import { sendRightAway } from '../outbox.js';
import type { Missing } from './draftCheck.js';
import { DraftError, draftMissing, withDraftById } from './drafts.js';

export type PaymentReply = { status: number; body: Record<string, unknown> };

export const refusal = (status: number, code: string, message: string, details?: Record<string, unknown>): PaymentReply =>
    ({ status, body: { error: { code, message, ...(details ? { details } : {}) } } });

/** What a saved draft still needs; empty for an entry made by the old form (checked when it was made). */
export async function missingForPayment(entry: RegistrationGroup, event: EventRow): Promise<Missing[]> {
    return entry.draftKey ? draftMissing(entry, event) : [];
}

/**
 * A saved draft is re-priced before it is paid or confirmed, so a price stored under older
 * rules is never trusted. Refused while a prompt is out: for `promptMs`, as long as a change to
 * the entry would be unless a new prompt is what is asked for (startEntryPayment).
 */
export async function freshDraft(entry: RegistrationGroup, event: EventRow, promptMs?: number): Promise<RegistrationGroup> {
    if (!entry.draftKey || entry.status !== 'UNPAID') return entry;
    await withDraftById(entry.id, event, async () => undefined, promptMs);
    return prisma.registrationGroup.findUniqueOrThrow({ where: { id: entry.id } });
}

/** A team paying rider by rider is never paid as a whole. */
export const SPLIT_PAYMENT = refusal(409, 'SPLIT_PAYMENT', 'Each rider of this team pays their own share. Send the riders their links, or pay for one rider at a time.');

const incomplete = (missing: Missing[]) =>
    refusal(409, 'ENTRY_INCOMPLETE', missing[0]?.message ?? 'This entry is not complete yet.', { missing });

/** Sends the M-Pesa prompt for an UNPAID entry. `riderId` is the row the payment is recorded on. */
export async function startEntryPayment(stored: RegistrationGroup, riderId: string, phoneNumber: string): Promise<PaymentReply> {
    if (stored.status !== 'UNPAID') return refusal(400, 'ALREADY_PAID', 'This registration is already paid.');
    // Team split payment: each rider pays their share (services/registrations/splitPayment.ts).
    if (stored.type === 'team' && stored.payMode === 'EACH') return SPLIT_PAYMENT;
    const event = await eventForYear(stored.eventYear);
    const alreadyPaid = refusal(400, 'ALREADY_PAID', 'This entry is paid. The confirmation is on its way.');
    let entry: RegistrationGroup;
    try {
        // An unanswered prompt blocks a new one only while it can still be on the phone.
        entry = await freshDraft(stored, event, IN_FLIGHT_MS);
    } catch (err) {
        if (!(err instanceof DraftError)) throw err;
        // Paid while this tap was on its way (the paid entry is no longer a draft).
        const now = await prisma.registrationGroup.findUnique({ where: { id: stored.id }, select: { status: true } });
        if (now && now.status !== 'UNPAID') return alreadyPaid;
        return refusal(err.status, err.code, err.message, err.details);
    }
    // A payment that went through while its entry is still being settled: a second "Pay" in
    // that moment must not ask for the money again.
    if (await prisma.payment.count({ where: { registrationGroupId: entry.id, status: 'PAID' } })) return alreadyPaid;
    const missing = await missingForPayment(entry, event);
    if (missing.length) return incomplete(missing);
    const amount = amountDue(entry);
    if (entry.draftKey && amount === 0) return refusal(409, 'NO_PAYMENT_NEEDED', 'This entry is free. Confirm it instead of paying.');

    // No money is asked for riders who no longer fit (paid, or held by another prompt that is out).
    try {
        const riders = await prisma.registration.count({ where: { registrationGroupId: entry.id, status: { not: 'CANCELLED' } } });
        await prisma.$transaction(tx => holdPlaces(tx, event, entry.id, riders), LOCKED_TX);
    } catch (err) {
        const refused = capRefusal(err);
        if (refused) return refused;
        throw err;
    }
    return sendPrompt({ purpose: 'REGISTRATION', entryId: entry.id, registrationId: riderId }, amount, phoneNumber, {
        release: () => releasePlaces(entry.id),
        settleSimulated: receipt => settleEntryPaid(entry.id, { receipt }),
    });
}

/** The rider cap's refusals as answers (409 RIDER_CAP_REACHED or PLACES_HELD); null for any other error. */
export function capRefusal(err: unknown): PaymentReply | null {
    if (err instanceof RiderCapReachedError) return refusal(409, err.code, err.message);
    if (err instanceof PlacesHeldError) return refusal(409, err.code, err.message, err.details);
    return null;
}

/**
 * Sends the M-Pesa prompt for a registration payment whose places are held, and records it.
 * `release` gives the places back when the gateway refuses; `settleSimulated` settles a
 * simulated payment (PAYMENT_MODE=simulate).
 */
export async function sendPrompt(
    target: Extract<PaymentTarget, { purpose: 'REGISTRATION' }>, amount: number, phoneNumber: string,
    hooks: { release: () => Promise<void>; settleSimulated: (receipt: string) => Promise<unknown> },
): Promise<PaymentReply> {
    const riderId = target.registrationId;
    const ledger = { purpose: 'REGISTRATION', registrationId: riderId, registrationGroupId: target.entryId, riderShare: !!target.riderShare, phone: phoneNumber, amount };

    // ── SIMULATION MODE ──────────────────────────────────────────────────────────
    if (process.env.PAYMENT_MODE === 'simulate') {
        console.log(`[STK Push SIM] Simulating payment for registration ${riderId} — KES ${amount}`);
        await new Promise(r => setTimeout(r, 800));
        const simRef = `SIM-${Date.now()}`;
        try {
            await prisma.payment.create({ data: { ...ledger, checkoutRequestId: simRef, status: 'PAID', mpesaReceiptNumber: simRef } });
            await hooks.settleSimulated(simRef);
        } catch (dbErr) { console.error('[STK Push SIM] DB error:', dbErr); }
        return { status: 200, body: { success: true, transactionReference: simRef, message: 'Payment simulated successfully.' } };
    }
    // ─────────────────────────────────────────────────────────────────────────────

    const attempt = await beginAttempt(target, amount, phoneNumber);
    if (attempt.state === 'busy') {
        // The prompt already out keeps the hold it took (the hold was only extended).
        return refusal(409, 'PAYMENT_IN_PROGRESS', 'An M-Pesa prompt was just sent. Complete it on your phone, or wait a minute and try again.', { retryAfterSeconds: attempt.retryAfterSeconds });
    }
    if (attempt.state === 'paid') return refusal(400, 'ALREADY_PAID', 'This entry is paid. The confirmation is on its way.');

    try {
        const result = await paymentGateway.initiateStkPush({
            registrationId: riderId,
            amount,
            phoneNumber,
            callbackUrl: `${process.env.APP_URL || process.env.BASE_URL}/api/dtb/stkpush`,
        });

        if (result.success && result.transactionReference) {
            const ref = result.transactionReference;
            await attemptSent(attempt.paymentId, ref);
            return { status: 200, body: { success: true, transactionReference: ref, message: result.message || 'M-Pesa prompt sent to your phone.' } };
        }
        console.error('[STK Push] Payment Failed Response:', result);
        await attemptRefused(attempt.paymentId, result.message || 'STK push rejected');
        await hooks.release();
        return refusal(500, 'PAYMENT_FAILED', result.message || 'Failed to trigger M-Pesa prompt.');
    } catch (err) {
        console.error('[STK Push] Error:', err);
        await attemptRefused(attempt.paymentId, (err as Error).message || 'Payment initiation failed');
        await hooks.release().catch(() => undefined);
        return refusal(500, 'INTERNAL', (err as Error).message || 'Payment initiation failed');
    }
}

/**
 * Confirms a saved draft that costs nothing (a military entry, free when declared): it becomes
 * PAID, gets its bibs and confirmations. Refused when it is not complete, costs money, or the
 * event has no room for its riders (counting places other prompts hold).
 */
export async function confirmFreeDraft(accountId: string, event: EventRow, entryId: string): Promise<void> {
    const stored = await prisma.registrationGroup.findUnique({ where: { id: entryId } });
    if (!stored || stored.accountId !== accountId || !stored.draftKey) throw new DraftError(404, 'NO_DRAFT', 'Draft not found');
    const entry = await freshDraft(stored, event);
    const missing = await missingForPayment(entry, event);
    if (missing.length) throw new DraftError(409, 'ENTRY_INCOMPLETE', missing[0].message, { missing });
    if (amountDue(entry) > 0) throw new DraftError(409, 'PAYMENT_REQUIRED', 'This entry has to be paid.');
    try {
        await prisma.$transaction(async (tx) => {
            const riders = await tx.registration.count({ where: { registrationGroupId: entry.id } });
            await assertRoomWithHolds(tx, event, entry.id, riders);
            const moved = await tx.registrationGroup.updateMany({ where: { id: entry.id, status: 'UNPAID', updatedAt: entry.updatedAt }, data: { status: 'PAID', draftKey: null } });
            if (moved.count === 0) throw new DraftError(409, 'DRAFT_CHANGED', 'The entry changed while confirming it. Try again.');
            await tx.registration.updateMany({ where: { registrationGroupId: entry.id }, data: { status: 'PAID' } });
        }, LOCKED_TX);
    } catch (err) {
        const refused = capRefusal(err);
        if (refused) {
            const e = refused.body.error as { code: string; message: string; details?: Record<string, unknown> };
            throw new DraftError(409, e.code, e.message, e.details);
        }
        throw err;
    }
    await sendRightAway(() => settleEntryPaid(entry.id, {}));
}
