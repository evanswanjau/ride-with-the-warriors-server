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
import type { PaymentTarget } from '../payments.js';
import { promptReply, sendItemPrompt, type PromptResult } from '../prompt.js';
import { eventForYear, type EventRow } from '../events.js';
import { assertRoomWithHolds, holdPlaces, PlacesHeldError, releasePlaces, RiderCapReachedError } from '../riderCap.js';
import { assignBibsIn, LOCKED_TX } from '../numbering.js';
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
 * rules is never trusted. Refused while a prompt is out, and while a rider's report of money is
 * open, unless an admin records that money (`byHand`).
 */
export async function freshDraft(entry: RegistrationGroup, event: EventRow, byHand = false): Promise<RegistrationGroup> {
    if (!entry.draftKey || entry.status !== 'UNPAID') return entry;
    await withDraftById(entry.id, event, async () => undefined, byHand);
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
    // A payment that went through while its entry is still being settled: a second "Pay" in
    // that moment must not ask for the money again.
    if (await prisma.payment.count({ where: { registrationGroupId: stored.id, status: 'PAID', problem: null } })) return alreadyPaid;
    let entry: RegistrationGroup;
    try {
        entry = await freshDraft(stored, event);
    } catch (err) {
        if (!(err instanceof DraftError)) throw err;
        // Paid while this tap was on its way (the paid entry is no longer a draft).
        const now = await prisma.registrationGroup.findUnique({ where: { id: stored.id }, select: { status: true } });
        if (now && now.status !== 'UNPAID') return alreadyPaid;
        return refusal(err.status, err.code, err.message, err.details);
    }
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
    return sendPrompt({ purpose: 'REGISTRATION', entryId: entry.id, registrationId: riderId }, amount, phoneNumber, () => releasePlaces(entry.id));
}

/** The rider cap's refusals as answers (409 RIDER_CAP_REACHED or PLACES_HELD); null for any other error. */
export function capRefusal(err: unknown): PaymentReply | null {
    if (err instanceof RiderCapReachedError) return refusal(409, err.code, err.message);
    if (err instanceof PlacesHeldError) return refusal(409, err.code, err.message, err.details);
    return null;
}

/** Sends the prompt for a payment whose places are held. `release` gives them back when no prompt is out. */
export async function sendPrompt(
    target: Extract<PaymentTarget, { purpose: 'REGISTRATION' }>, amount: number, phoneNumber: string, release: () => Promise<void>,
): Promise<PaymentReply> {
    const keeps: PromptResult['kind'][] = ['sent', 'busy', 'checking', 'paid'];
    let result: PromptResult;
    try {
        result = await sendItemPrompt(target, amount, phoneNumber);
    } catch (err) {
        console.error('[STK Push] Error:', err);
        await release().catch(() => undefined);
        return refusal(500, 'INTERNAL', 'The payment could not be started. Please try again.');
    }
    if (!keeps.includes(result.kind)) await release();
    return promptReply(result);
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
            // The bibs in the same step: a free entry is never confirmed without them.
            const first = await tx.registration.findFirstOrThrow({ where: { registrationGroupId: entry.id }, select: { id: true } });
            await assignBibsIn(tx, first.id);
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
