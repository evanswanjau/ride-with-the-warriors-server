/**
 * Team split payment: the captain chooses on the draft (payMode) whether they pay for everyone
 * (CAPTAIN, the default and the 2026 behaviour) or each rider pays their own share (EACH).
 *
 * In EACH mode the team is fixed when the captain sends the riders their pay links (or first
 * pays for one of them): the draft is priced one last time, the total is shared evenly between
 * the riders (Registration.amountKes; a hire bike is paid by the rider it is on), and the entry stops being the
 * captain's editable draft. Each rider then pays their share from their own link
 * (/pay/<token>, the same page as the pay-later link); the captain can pay any unpaid rider's
 * share from their account. A paid rider is confirmed and numbered at once; riders still
 * unpaid do not hold them up. The entry is PAID once every rider is.
 *
 * Each share prompt holds only that rider's place (riderCap.holdRiderPlace) and records a
 * Payment with riderShare = true, settled by settlement.settleRiderPaid.
 */
import type { Registration, RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { LOCKED_TX } from '../numbering.js';
import { eventForYear } from '../events.js';
import { IN_FLIGHT_MS } from '../payments.js';
import { holdRiderPlace, releaseRiderPlace } from '../riderCap.js';
import { reportFor } from '../paymentReports/open.js';
import { amountDue } from './entries.js';
import { DraftError } from './drafts.js';
import { priceDraft } from './draftPricing.js';
import { hashToken, newToken, payLink, messagesTo, queueLinkMessage, sendableLinks } from './entryMessages.js';
import { capRefusal, freshDraft, missingForPayment, refusal, sendPrompt, type PaymentReply } from './entryPayment.js';
import { splitEvenly } from './riderRows.js';
import { settleRiderPaid } from './settlement.js';

/** 12 random bytes, as for the entry's pay link (payLater.ts). */
const PAY_TOKEN_BYTES = 12;

export const isSplit = (entry: Pick<RegistrationGroup, 'type' | 'payMode'>) => entry.type === 'team' && entry.payMode === 'EACH';

const ordered = [{ position: { sort: 'asc' as const, nulls: 'last' as const } }, { createdAt: 'asc' as const }, { id: 'asc' as const }];

/** The price shared evenly; a rider with a hire bike pays for it on top. */
function sharesOf(total: number, riders: { bikeHire: { amount: number; status: string } | null }[]): number[] {
    const bikes = riders.map(r => (r.bikeHire?.status === 'PENDING' ? Math.round(r.bikeHire.amount) : 0));
    return splitEvenly(total - bikes.reduce((a, b) => a + b, 0), riders.length).map((share, i) => share + bikes[i]);
}

/**
 * What a payment recorded by hand for this rider has to cover: their own share in a team paying
 * rider by rider, else the whole entry. Null when nothing is due or the entry cannot be priced yet.
 * Changes nothing: a team is only fixed, and a draft's new price only saved, by paying.
 */
export async function dueFor(entry: RegistrationGroup, riderId: string): Promise<{ amountKes: number; share: boolean } | null> {
    if (entry.status !== 'UNPAID') return null;
    const riders = await prisma.registration.findMany({ where: { registrationGroupId: entry.id, status: { not: 'CANCELLED' } }, orderBy: ordered, include: { bikeHire: true } });
    const at = riders.findIndex(r => r.id === riderId);
    if (at < 0 || riders[at].status !== 'UNPAID') return null;
    const share = isSplit(entry);
    let amountKes: number | null | undefined;
    if (entry.splitStartedAt) {
        amountKes = share ? riders[at].amountKes : riders.reduce((sum, r) => sum + (r.status === 'UNPAID' ? r.amountKes ?? 0 : 0), 0);
    } else {
        const total = entry.draftKey ? (await priceDraft(entry, riders, await eventForYear(entry.eventYear))).pricing?.totalAmount : amountDue(entry);
        amountKes = total == null ? null : share ? sharesOf(total, riders)[at] : Math.round(total);
    }
    return amountKes ? { amountKes, share } : null;
}

/**
 * Fixes the team and shares the price out (once). Refuses an entry that is not a team paying
 * rider by rider, is not complete, is free, or has a whole-team prompt out or paid.
 */
export async function fixTeam(stored: RegistrationGroup, byHand = false): Promise<RegistrationGroup> {
    if (!isSplit(stored)) throw new DraftError(409, 'NOT_SPLIT', 'The captain pays for this team. Choose "Each rider pays for themselves" first.');
    if (stored.status !== 'UNPAID') throw new DraftError(409, 'ALREADY_PAID', 'This entry is already paid.');
    if (stored.splitStartedAt) return stored;
    const event = await eventForYear(stored.eventYear);
    const entry = await freshDraft(stored, event, byHand);
    const missing = await missingForPayment(entry, event);
    if (missing.length) throw new DraftError(409, 'ENTRY_INCOMPLETE', missing[0].message, { missing });
    const total = amountDue(entry);
    if (total === 0) throw new DraftError(409, 'NO_PAYMENT_NEEDED', 'This entry is free. Confirm it instead of paying.');

    const fixed = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entry.id} AND "status" = 'UNPAID' AND "splitStartedAt" IS NULL FOR UPDATE`;
        if (locked.length === 0) return null; // fixed (or paid) by another request just now
        if (await tx.payment.count({ where: { registrationGroupId: entry.id, riderShare: false, bikeHireId: null, OR: [{ status: 'PENDING', createdAt: { gt: new Date(Date.now() - IN_FLIGHT_MS) } }, { status: 'FLAGGED' }, { status: 'PAID', problemResolvedAt: null }] } })) {
            throw new DraftError(409, 'PAYMENT_IN_PROGRESS', 'A payment for the whole team is in progress.');
        }
        const riders = await tx.registration.findMany({ where: { registrationGroupId: entry.id, status: { not: 'CANCELLED' } }, orderBy: ordered, select: { id: true, bikeHire: { select: { amount: true, status: true } } } });
        const shares = sharesOf(total, riders);
        for (const [i, r] of riders.entries()) await tx.registration.update({ where: { id: r.id }, data: { amountKes: shares[i] } });
        // Members still to join are not on the team any more; the captain can start another draft.
        await tx.teamInvite.updateMany({ where: { entryId: entry.id, status: 'PENDING' }, data: { status: 'REVOKED' } });
        return tx.registrationGroup.update({ where: { id: entry.id }, data: { splitStartedAt: new Date(), draftKey: null } });
    }, LOCKED_TX);
    return fixed ?? prisma.registrationGroup.findUniqueOrThrow({ where: { id: entry.id } });
}

async function ownedSplitEntry(accountId: string, entryId: string) {
    const entry = await prisma.registrationGroup.findUnique({ where: { id: entryId } });
    if (!entry || entry.accountId !== accountId) throw new DraftError(404, 'NOT_FOUND', 'Entry not found');
    return entry;
}

type SentLink = { riderId: string; firstName: string; amount: number; link: string; sentTo: ('SMS' | 'EMAIL')[] };

/** A new pay link for a rider's share; the one before stops working. */
export async function makeShareLink(riderId: string): Promise<string> {
    const { token, hash } = newToken(PAY_TOKEN_BYTES);
    await prisma.registration.update({ where: { id: riderId }, data: { payLinkHash: hash, payLinkSentAt: new Date() } });
    return payLink(token);
}

const shareKey = (riderId: string) => `team-share:${riderId}`;

async function sendRiderLink(entry: RegistrationGroup, rider: Registration, eventName: string, send: boolean): Promise<SentLink> {
    const link = await makeShareLink(rider.id);
    const amount = rider.amountKes ?? 0;
    const team = entry.teamName ? `team ${entry.teamName}` : 'your team';
    const sentTo = send ? await queueLinkMessage({
        accountId: entry.accountId!, linkKey: shareKey(rider.id),
        phone: rider.phoneNumber, email: rider.email, link,
        sms: `Hi ${rider.firstName}, pay your KES ${amount} share for ${team} at ${eventName} here:`,
        subject: `Pay your share for ${eventName}`,
        heading: 'Pay your share',
        body: `Hi ${rider.firstName}, your captain entered ${team} for ${eventName}. Each rider pays their own share: pay KES ${amount} by M-Pesa from this link. Your bib number is given once your share is paid.`,
        button: 'Pay my share',
        template: 'team-share',
        dedupeKey: `team-share:${rider.id}:${hashToken(link).slice(0, 16)}`,
    }) : [];
    return { riderId: rider.id, firstName: rider.firstName, amount, link, sentTo };
}

/**
 * The captain sends each unpaid rider (or only `riderId`) their own pay link; a new link
 * replaces the old one. The first call fixes the team. `send: false` only makes the links.
 */
export async function sendShareLinks(accountId: string, entryId: string, opts: { riderId?: string; send?: boolean } = {}) {
    const entry = await fixTeam(await ownedSplitEntry(accountId, entryId));
    const riders = await prisma.registration.findMany({
        where: { registrationGroupId: entry.id, status: 'UNPAID', ...(opts.riderId ? { id: opts.riderId } : {}) },
        orderBy: ordered,
    });
    if (opts.riderId && riders.length === 0) {
        const rider = await prisma.registration.findFirst({ where: { id: opts.riderId, registrationGroupId: entry.id }, select: { id: true } });
        if (!rider) throw new DraftError(404, 'NOT_FOUND', 'Rider not found');
        throw new DraftError(409, 'ALREADY_PAID', 'This rider has paid.');
    }
    const event = await eventForYear(entry.eventYear);
    const send = opts.send !== false;
    const due = !send ? riders : (await sendableLinks(accountId, riders.map(r => ({ rider: r, linkKey: shareKey(r.id), messages: messagesTo({ phone: r.phoneNumber, email: r.email }) })))).map(d => d.rider);
    const links: SentLink[] = [];
    for (const r of due) links.push(await sendRiderLink(entry, r, event.name, send));
    return { entryId: entry.id, riders: links };
}

/** The M-Pesa prompt for one rider's share. `entry` must already be fixed (fixTeam). */
async function promptShare(entry: RegistrationGroup, riderId: string, phoneNumber: string): Promise<PaymentReply> {
    const rider = await prisma.registration.findFirst({ where: { id: riderId, registrationGroupId: entry.id } });
    if (!rider) return refusal(404, 'NOT_FOUND', 'Rider not found');
    const paid = refusal(400, 'ALREADY_PAID', `${rider.firstName}'s share is paid. The confirmation is on its way.`);
    if (rider.status === 'CANCELLED') return refusal(409, 'CANCELLED', 'This registration is cancelled.');
    if (rider.status !== 'UNPAID') return paid;
    // Paid while the rider is still being settled: never ask for the money twice.
    if (await prisma.payment.count({ where: { registrationId: rider.id, riderShare: true, status: 'PAID', problem: null } })) return paid;
    const amount = rider.amountKes ?? 0;
    if (amount === 0) {
        await settleRiderPaid(rider.id, null);
        return { status: 200, body: { success: true, confirmed: true, message: 'Nothing to pay: the rider is confirmed.' } };
    }
    const event = await eventForYear(entry.eventYear);
    try {
        await prisma.$transaction(tx => holdRiderPlace(tx, event, rider.id), LOCKED_TX);
    } catch (err) {
        const refused = capRefusal(err);
        if (refused) return refused;
        throw err;
    }
    return sendPrompt({ purpose: 'REGISTRATION', entryId: entry.id, registrationId: rider.id, riderShare: true }, amount, phoneNumber, () => releaseRiderPlace(rider.id));
}

/** The captain (the entry's account) pays one rider's share. Fixes the team on first use. */
export async function payShareForRider(entry: RegistrationGroup, riderId: string, phoneNumber: string): Promise<PaymentReply> {
    let fixed: RegistrationGroup;
    try {
        fixed = await fixTeam(entry);
    } catch (err) {
        if (err instanceof DraftError) return refusal(err.status, err.code, err.message, err.details);
        throw err;
    }
    return promptShare(fixed, riderId, phoneNumber);
}

export function riderByToken(token: string) {
    return prisma.registration.findUnique({ where: { payLinkHash: hashToken(token) }, include: { registrationGroup: true } });
}

/** Whether the rider's last share prompt failed, and why. */
export async function shareFailure(rider: Pick<Registration, 'id' | 'status'>) {
    const last = await prisma.payment.findFirst({ where: { registrationId: rider.id, riderShare: true }, orderBy: { createdAt: 'desc' }, select: { status: true, failureReason: true } });
    const paymentFailed = rider.status === 'UNPAID' && last?.status === 'FAILED';
    return { paymentFailed, paymentFailureReason: paymentFailed ? last?.failureReason ?? null : null };
}

/** The pay page for a rider's own link: the same shape as the entry's, for this rider only. */
export async function sharePage(token: string) {
    const rider = await riderByToken(token);
    const entry = rider?.registrationGroup;
    if (!rider || !entry) return null;
    const [event, failure, paymentReport] = await Promise.all([
        eventForYear(entry.eventYear), shareFailure(rider),
        rider.status === 'UNPAID' ? reportFor({ purpose: 'REGISTRATION', entryId: entry.id, registrationId: rider.id, riderShare: true }) : null,
    ]);
    return {
        status: rider.status,
        eventYear: entry.eventYear,
        eventName: event.name,
        circuitId: entry.circuitId,
        type: entry.type,
        teamName: entry.teamName,
        amount: rider.amountKes ?? 0,
        currency: 'KES',
        ...failure,
        paymentReport,
        share: true,
        riders: [{ firstName: rider.firstName, category: rider.category, bibNumber: rider.bibNumber }],
    };
}

/** The M-Pesa prompt from a rider's own link. Null when the link is unknown or was replaced. */
export async function payShareByLink(token: string, phoneNumber: string): Promise<PaymentReply | null> {
    const rider = await riderByToken(token);
    if (!rider?.registrationGroup) return null;
    return promptShare(rider.registrationGroup, rider.id, phoneNumber);
}
