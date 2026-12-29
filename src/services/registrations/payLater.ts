/**
 * Pay later: an unpaid entry gets a short link, sent by SMS (and email), that opens its payment
 * page without logging in. In 2026 about 4 in 10 M-Pesa prompts failed; the link lets the rider
 * try again later from their phone. Asking for a new link replaces the old one. Only a hash of
 * the link's token is stored; the payment itself follows the same rules as a logged-in one
 * (entryPayment.ts).
 */
import type { RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { eventForYear } from '../events.js';
import { reportFor } from '../paymentReports/open.js';
import { amountDue } from './entries.js';
import { DraftError } from './drafts.js';
import { hashToken, newToken, messagesTo, payLink, queueLinkMessage, sendableLinks } from './entryMessages.js';
import { missingForPayment, SPLIT_PAYMENT, startEntryPayment, type PaymentReply } from './entryPayment.js';
import { isSplit, payShareByLink, sharePage } from './splitPayment.js';

/** 12 random bytes: a 16-character link token, short enough for an SMS. */
const PAY_TOKEN_BYTES = 12;

/** A new pay link for an entry; the one before stops working. */
export async function makePayLink(entryId: string): Promise<string> {
    const { token, hash } = newToken(PAY_TOKEN_BYTES);
    await prisma.registrationGroup.update({ where: { id: entryId }, data: { payLinkHash: hash, payLinkSentAt: new Date() } });
    return payLink(token);
}

/** Makes (or replaces) the entry's pay link and sends it to `phone` or the account's contacts. */
export async function sendPayLink(accountId: string, entryId: string, opts: { phone?: string | null; send?: boolean } = {}) {
    const entry = await prisma.registrationGroup.findUnique({ where: { id: entryId } });
    if (!entry || entry.accountId !== accountId) throw new DraftError(404, 'NOT_FOUND', 'Entry not found');
    if (entry.status !== 'UNPAID') throw new DraftError(409, 'ALREADY_PAID', 'This entry is already paid.');
    if (isSplit(entry)) {
        const e = SPLIT_PAYMENT.body.error as { code: string; message: string };
        throw new DraftError(409, e.code, e.message);
    }
    const event = await eventForYear(entry.eventYear);
    const missing = await missingForPayment(entry, event);
    if (missing.length) throw new DraftError(409, 'ENTRY_INCOMPLETE', missing[0].message, { missing });

    const linkKey = `pay-later:${entry.id}`;
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId }, select: { firstName: true, phone: true, email: true } });
    const send = opts.send !== false;
    // Refused before the link is replaced: the one the person has must keep working.
    if (send) await sendableLinks(accountId, [{ linkKey, messages: messagesTo({ phone: opts.phone ?? account.phone, email: account.email }) }]);
    const link = await makePayLink(entry.id);
    let sentTo: ('SMS' | 'EMAIL')[] = [];
    if (send) {
        const amount = amountDue(entry);
        sentTo = await queueLinkMessage({
            accountId, linkKey,
            phone: opts.phone ?? account.phone, email: account.email, link,
            sms: `Hi ${account.firstName}, pay KES ${amount} for your ${event.name} entry here:`,
            subject: `Pay for your ${event.name} entry`,
            heading: 'Pay when you are ready',
            body: `Hi ${account.firstName}, your ${event.name} entry is saved. Pay KES ${amount} by M-Pesa from this link when you are ready. Bib numbers are given once the entry is paid.`,
            button: 'Pay now',
            template: 'pay-later',
            dedupeKey: `pay-later:${entry.id}:${hashToken(link).slice(0, 16)}`,
        });
    }
    return { link, sentTo };
}

export async function entryByToken(token: string): Promise<RegistrationGroup | null> {
    return prisma.registrationGroup.findUnique({ where: { payLinkHash: hashToken(token) } });
}

/**
 * What the pay page shows: the amount and who it is for (first names only), and the status.
 * A team rider's own link (splitPayment.ts) shows their share only, with `share: true`.
 */
export async function payPage(token: string) {
    const entry = await entryByToken(token);
    if (!entry) return sharePage(token);
    const riders = await prisma.registration.findMany({
        where: { registrationGroupId: entry.id },
        orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        select: { firstName: true, category: true, bibNumber: true },
        take: 50,
    });
    const event = await eventForYear(entry.eventYear);
    return {
        status: entry.status,
        eventYear: entry.eventYear,
        eventName: event.name,
        circuitId: entry.circuitId,
        type: entry.type,
        teamName: entry.teamName,
        amount: amountDue(entry),
        currency: 'KES',
        share: false,
        paymentFailed: entry.paymentFailed,
        paymentFailureReason: entry.paymentFailureReason,
        paymentReport: entry.status === 'UNPAID' ? await reportFor({ purpose: 'REGISTRATION', entryId: entry.id, registrationId: '' }) : null,
        riders: riders.map(r => ({ firstName: r.firstName, category: r.category, bibNumber: r.bibNumber })),
    };
}

/** The M-Pesa prompt from the pay link. Null when the link is unknown or was replaced. */
export async function payByLink(token: string, phoneNumber: string): Promise<PaymentReply | null> {
    const entry = await entryByToken(token);
    if (!entry) return payShareByLink(token, phoneNumber);
    const first = await prisma.registration.findFirst({
        where: { registrationGroupId: entry.id },
        orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        select: { id: true },
    });
    return startEntryPayment(entry, first?.id ?? '', phoneNumber);
}
