/**
 * "I paid, but got no confirmation": a rider sends the code, the amount and the phone of an M-Pesa
 * payment we never heard of. Whoever may pay for an item may send a report for it (the same rules
 * as its payment route). The item stays unpaid until an admin decides (decide.ts).
 */
import { Prisma } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { checkOwnerToken } from '../../utils/ownerToken.js';
import { LOCKED_TX } from '../numbering.js';
import { itemPaid, lockItem, type PaymentTarget } from '../payments.js';
import { getRider } from '../registrations/entries.js';
import { entryByToken } from '../registrations/payLater.js';
import { isSplit, riderByToken } from '../registrations/splitPayment.js';
import { hasOpenReport, reportFor, reportsOf, type RiderReport } from './open.js';

export class ReportError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

/** One of these names the item. */
export type ReportItem = { entryId?: string; registrationId?: string; raffleTicketIds?: string[]; donationId?: string; donationToken?: string; bikeHireId?: string; payToken?: string };
export type ReportDetails = { mpesaCode: string; amountKes: number; phone: string; note: string | null };

/** `accountId`: who sent it, when that is known. */
type Found = { target: PaymentTarget; itemKey: string; accountId: string | null };

const SENT = 'We got your details. Do not pay again. We will confirm once we have checked.';
const notFound = () => new ReportError(404, 'NOT_FOUND', 'We could not find what you paid for. Log in and try again, or call us.');
const loginFirst = () => new ReportError(401, 'UNAUTHORIZED', 'Please log in to continue.');

const share = (entryId: string, registrationId: string, accountId: string | null): Found =>
    ({ target: { purpose: 'REGISTRATION', entryId, registrationId, riderShare: true }, itemKey: `share:${registrationId}`, accountId });

/** A whole entry, on its first rider's row. */
async function wholeEntry(entry: { id: string; type: string; payMode: string; accountId: string | null }): Promise<Found> {
    if (isSplit(entry)) throw new ReportError(409, 'SPLIT_PAYMENT', 'Each rider of this team pays their own share. Say which rider you paid for.');
    const first = await prisma.registration.findFirst({ where: { registrationGroupId: entry.id, status: { not: 'CANCELLED' } }, orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], select: { id: true } });
    if (!first) throw notFound();
    return { target: { purpose: 'REGISTRATION', entryId: entry.id, registrationId: first.id }, itemKey: `entry:${entry.id}`, accountId: entry.accountId };
}

/** The item, when the sender may act for it. Anything else is "not found", so ids cannot be tried out. */
async function findItem(item: ReportItem, account: string | null): Promise<Found> {
    if (item.payToken) {
        const entry = await entryByToken(item.payToken);
        if (entry) return wholeEntry(entry);
        const rider = await riderByToken(item.payToken);
        if (!rider?.registrationGroup) throw notFound();
        return share(rider.registrationGroup.id, rider.id, null);
    }
    if (item.donationId) {
        const donation = await prisma.donation.findUnique({ where: { id: item.donationId }, select: { id: true, accountId: true } });
        const mine = donation && (checkOwnerToken('donation', donation.id, item.donationToken) || (!!account && donation.accountId === account));
        if (!mine) throw notFound();
        return { target: { purpose: 'DONATION', donationId: donation.id }, itemKey: `donation:${donation.id}`, accountId: donation.accountId };
    }
    if (!account) throw loginFirst();
    if (item.entryId) {
        const entry = await prisma.registrationGroup.findUnique({ where: { id: item.entryId } });
        if (!entry || entry.accountId !== account) throw notFound();
        return wholeEntry(entry);
    }
    if (item.registrationId) {
        const rider = await getRider(item.registrationId);
        const entry = rider?.registrationGroup;
        // A team rider with an account of their own may act for their own share.
        const ownShare = !!entry?.splitStartedAt && rider?.participantAccountId === account;
        if (!rider || !entry || (entry.accountId !== account && !ownShare)) throw notFound();
        return isSplit(entry) ? share(entry.id, rider.id, account) : wholeEntry(entry);
    }
    if (item.raffleTicketIds) {
        const ids = [...new Set(item.raffleTicketIds)];
        const tickets = await prisma.raffleTicket.findMany({ where: { id: { in: ids }, accountId: account }, select: { eventYear: true } });
        if (tickets.length !== ids.length || new Set(tickets.map(t => t.eventYear)).size !== 1) throw notFound();
        // An account buys again only once its unpaid tickets are paid, so there is one purchase to report.
        return { target: { purpose: 'RAFFLE', raffleTicketIds: ids }, itemKey: `raffle:${account}:${tickets[0].eventYear}`, accountId: account };
    }
    const hire = await prisma.bikeHire.findUnique({ where: { id: item.bikeHireId ?? '' }, include: { registration: { select: { accountId: true, status: true } } } });
    if (!hire || hire.registration.accountId !== account) throw notFound();
    if (hire.registration.status === 'UNPAID') throw new ReportError(409, 'PAY_WITH_REGISTRATION', 'The bike is part of your entry. Send the details for the entry.');
    return { target: { purpose: 'BIKE_HIRE', bikeHireId: hire.id, registrationId: hire.registrationId }, itemKey: `bike:${hire.id}`, accountId: account };
}

/** Saves a report. Refused for an item that is paid, cancelled or gone, or that has one open. */
export async function sendReport(item: ReportItem, account: string | null, details: ReportDetails): Promise<RiderReport> {
    const { target, itemKey, accountId } = await findItem(item, account);
    const already = () => new ReportError(409, 'REPORT_OPEN', SENT);
    // Also an approved report whose money waits for a second decision.
    if ((await reportFor(target))?.status === 'OPEN') throw already();
    try {
        return await prisma.$transaction(async (tx) => {
            const rows = await lockItem(tx, target);
            if (rows.length === 0 || rows.some(r => r.status === 'CANCELLED' || r.status === 'VOID')) throw new ReportError(409, 'NOT_AVAILABLE', 'This was cancelled or removed. Call us about your payment.');
            if (rows.some(r => r.status !== 'UNPAID') || await itemPaid(tx, target)) throw new ReportError(409, 'ALREADY_PAID', 'This is already paid. The confirmation is on its way.');
            if (await hasOpenReport(tx, reportsOf(target))) throw already();
            const { status, reason, createdAt } = await tx.paymentReport.create({ data: {
                itemKey, accountId, eventYear: rows[0].eventYear!, ...details,
                purpose: target.purpose,
                registrationGroupId: target.purpose === 'REGISTRATION' ? target.entryId : null,
                registrationId: 'registrationId' in target ? target.registrationId : null,
                riderShare: target.purpose === 'REGISTRATION' && !!target.riderShare,
                raffleTicketIds: target.purpose === 'RAFFLE' ? target.raffleTicketIds : [],
                donationId: target.purpose === 'DONATION' ? target.donationId : null,
                bikeHireId: target.purpose === 'BIKE_HIRE' ? target.bikeHireId : null,
            } });
            return { status: status as 'OPEN', reason, createdAt };
        }, LOCKED_TX);
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw already();
        throw err;
    }
}
