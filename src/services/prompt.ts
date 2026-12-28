/**
 * Sends an M-Pesa prompt for any item: an entry, a rider's share, raffle tickets, a donation or a
 * hire bike. One way for all of them:
 *
 * 1. An earlier prompt without an answer is checked with the bank first, so a rider whose answer
 *    got lost is not asked to pay twice.
 * 2. The payment is saved (beginAttempt), with the reference the bank will answer with.
 * 3. M-Pesa is asked. A clear "no" makes the payment FAILED. No clear answer (a timeout, a broken
 *    reply) leaves it PENDING: the prompt may be on the phone, and its answer settles it.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../storage/prisma.js';
import { paymentGateway } from './paymentGateway.js';
import { beginAttempt, inFlightFor, IN_FLIGHT_MS, openAttempts, settlePayment, type NoPrompt, type PaymentTarget } from './payments.js';
import { askGateway } from './reconciliation.js';
import { BIKES_SOLD_OUT } from './events.js';

export type PromptResult =
    | { kind: 'sent'; ref: string; message: string }
    | { kind: 'refused'; message: string }
    /** Another prompt for this item is still in flight, for `retryAfterSeconds` more. */
    | { kind: 'busy'; retryAfterSeconds: number }
    | { kind: Exclude<NoPrompt, 'busy'> };

const simulated = () => process.env.PAYMENT_MODE === 'simulate';

/** Asks the bank about a prompt that got no answer. Never holds the rider up when the bank is slow. */
async function checkOlderPrompts(target: PaymentTarget, now: Date) {
    const waiting = (await openAttempts(target)).filter(p => p.checkoutRequestId && p.createdAt.getTime() <= now.getTime() - IN_FLIGHT_MS);
    for (const p of waiting.slice(0, 1)) {
        await askGateway(p, { timeoutMs: 8_000 }).catch(err => console.warn(`[Prompt] could not check payment ${p.id}:`, err instanceof Error ? err.message : err));
    }
}

export async function sendItemPrompt(target: PaymentTarget, amount: number, phone: string, now = new Date()): Promise<PromptResult> {
    await checkOlderPrompts(target, now);
    const ref = simulated() ? `SIM-${randomUUID()}` : randomUUID();
    const begun = await beginAttempt(target, ref, amount, phone, now);
    if (begun === 'busy') {
        const [out] = await openAttempts(target);
        return { kind: begun, retryAfterSeconds: out ? inFlightFor(out.createdAt, now) : 1 };
    }
    if (typeof begun === 'string') return { kind: begun };

    if (simulated()) {
        await settlePayment({ ref, success: true, receipt: ref.slice(0, 14).toUpperCase() });
        return { kind: 'sent', ref, message: 'Payment simulated successfully.' };
    }

    const result = await paymentGateway.initiateStkPush({
        reference: ref,
        registrationId: 'registrationId' in target ? target.registrationId : target.purpose === 'RAFFLE' ? target.raffleTicketIds[0] : target.donationId,
        amount,
        phoneNumber: phone,
        callbackUrl: `${process.env.APP_URL || process.env.BASE_URL}/api/dtb/stkpush`,
    }).catch(err => {
        console.error(`[Prompt] payment ${begun.id}: no answer from the gateway:`, err);
        return { success: false as const, unclear: true, transactionReference: undefined, message: undefined };
    });

    if (result.success || result.unclear) {
        // Daraja gives its own reference; DTB echoes ours.
        const given = result.transactionReference || ref;
        if (given !== ref) await prisma.payment.updateMany({ where: { id: begun.id }, data: { checkoutRequestId: given } });
        if (!result.success) console.error(`[Prompt] payment ${begun.id}: the gateway gave no clear answer; waiting for its callback`);
        return { kind: 'sent', ref: given, message: result.success ? result.message || 'M-Pesa prompt sent to your phone.' : 'M-Pesa is slow to answer. If a prompt reaches your phone, complete it. If not, try again in two minutes.' };
    }
    const message = result.message || 'Failed to trigger M-Pesa prompt.';
    await prisma.payment.updateMany({ where: { id: begun.id, status: 'PENDING' }, data: { status: 'FAILED', failureReason: message.slice(0, 500) } });
    console.error(`[Prompt] payment ${begun.id} refused by the gateway: ${message}`);
    return { kind: 'refused', message };
}

export type PromptReply = { status: number; body: Record<string, unknown> };

const REFUSALS: Record<NoPrompt, [number, string, string]> = {
    busy: [409, 'PAYMENT_IN_PROGRESS', 'An M-Pesa prompt was just sent. Complete it on your phone, or wait a minute and try again.'],
    checking: [409, 'PAYMENT_BEING_CHECKED', 'We are checking your payment. Please do not pay again: we will confirm it soon.'],
    paid: [400, 'ALREADY_PAID', 'This is already paid. The confirmation is on its way.'],
    gone: [409, 'NOT_AVAILABLE', 'This was cancelled or removed, so it cannot be paid.'],
    changed: [409, 'PRICE_CHANGED', 'The price changed just now. Check the new amount and try again.'],
    over: [409, 'EVENT_OVER', 'This event is over, so it can no longer be paid.'],
    closed: [409, 'RAFFLE_CLOSED', 'The raffle is closed.'],
    'no-bikes': [409, BIKES_SOLD_OUT.code, `${BIKES_SOLD_OUT.message} Remove the bike to continue.`],
};

/** The result as an API answer. `failed` is the status of a prompt the bank refused. */
export function promptReply(result: PromptResult, failed = 500): PromptReply {
    if (result.kind === 'sent') return { status: 200, body: { success: true, transactionReference: result.ref, message: result.message } };
    if (result.kind === 'refused') return { status: failed, body: { error: { code: 'PAYMENT_FAILED', message: result.message } } };
    const [status, code, message] = REFUSALS[result.kind];
    const details = result.kind === 'busy' ? { retryAfterSeconds: result.retryAfterSeconds } : undefined;
    return { status, body: { error: { code, message, ...(details ? { details } : {}) } } };
}
