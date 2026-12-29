/**
 * Cancelling riders: a whole entry, or one rider of it. Everything that hangs on them is closed in
 * the same transaction (bike, invite, pay links, held places, waiting list), money already received
 * waits under "To sort out", and the saved rider is let go so the person can enter again that year.
 * Rows, bibs and payments are kept.
 */
import type { Prisma } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { eventForYear } from '../events.js';
import { IN_FLIGHT_MS } from '../payments.js';
import { hasOpenReport } from '../paymentReports/open.js';
import { syncRiderModel } from '../backfills/riderModel.js';
import { RegistrationActionError } from './actionError.js';
import { tellCancelled } from './cancelMessage.js';
import { takeOffDraft } from './draftRiders.js';
import { withDraftById } from './drafts.js';
import { getRider, PAID_STATUSES } from './entries.js';

type Tx = Prisma.TransactionClient;

/** Money received for something cancelled: an admin decides what happens to it. */
const flagMoney = (tx: Tx, where: Prisma.PaymentWhereInput) =>
    tx.payment.updateMany({ where: { ...where, status: 'PAID', problem: null }, data: { problem: 'CANCELLED', problemAt: new Date() } });

/** Cancels the given riders of an entry (all of them when left out). Returns the riders it cancelled. */
export async function cancelRows(tx: Tx, entryId: string, by: string, riderIds?: string[]) {
    await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entryId} FOR UPDATE`;
    const riders = await tx.registration.findMany({
        where: { registrationGroupId: entryId, status: { not: 'CANCELLED' }, ...(riderIds ? { id: { in: riderIds } } : {}) },
        select: { id: true, riderProfileId: true },
    });
    if (riders.length === 0) return [];
    const ids = riders.map(r => r.id);
    // One moment for all of them: taking the cancel back brings back exactly these (entries.ts).
    const now = new Date();
    for (const r of riders) {
        await tx.registration.update({
            where: { id: r.id },
            data: {
                status: 'CANCELLED', cancelledAt: now, cancelledBy: by, payLinkHash: null, placeHeldUntil: null,
                ...(r.riderProfileId ? { cancelledProfileId: r.riderProfileId, riderProfileId: null } : {}),
            },
        });
    }
    await tx.teamInvite.updateMany({ where: { registrationId: { in: ids } }, data: { status: 'REVOKED', registrationId: null } });
    const bikes = { registrationId: { in: ids }, status: { in: ['PENDING' as const, 'PAID' as const] } };
    await flagMoney(tx, { bikeHire: bikes });
    await tx.bikeHire.updateMany({ where: bikes, data: { status: 'CANCELLED' } });
    await flagMoney(tx, { registrationId: { in: ids }, riderShare: true });
    // The entry's status follows its riders: a team whose last unpaid rider drops out is paid.
    await syncRiderModel(ids, { tx });

    const left = await tx.registration.count({ where: { registrationGroupId: entryId, status: { not: 'CANCELLED' } } });
    if (left === 0) {
        // No longer the account's saved draft either, so they can start a new one.
        await tx.registrationGroup.update({ where: { id: entryId }, data: { draftKey: null, payLinkHash: null, placeHeldUntil: null } });
        await tx.waitlistEntry.updateMany({ where: { entryId, status: 'WAITING' }, data: { status: 'LEFT' } });
        await tx.teamInvite.updateMany({ where: { entryId, status: 'PENDING' }, data: { status: 'REVOKED' } });
        await flagMoney(tx, { registrationGroupId: entryId, bikeHireId: null });
    }
    return ids;
}

const notFound = () => new RegistrationActionError(404, 'NOT_FOUND', 'Registration not found');

async function riderAndEntry(id: string) {
    const rider = await getRider(id);
    if (!rider?.registrationGroup) throw notFound();
    return { rider, entry: rider.registrationGroup };
}

/** Cancels the rider's whole entry (team / family). */
export async function cancelEntry(id: string, by: string) {
    const { entry } = await riderAndEntry(id);
    const riders = await prisma.$transaction(tx => cancelRows(tx, entry.id, by));
    await tellCancelled(riders);
    return { cancelled: riders.length, entryId: entry.id, riders };
}

/** Cancels one rider. On a saved draft they are taken off it, and the captain can go on with it. */
export async function cancelRider(id: string, by: string) {
    const { rider, entry } = await riderAndEntry(id);
    if (rider.status === 'CANCELLED') throw new RegistrationActionError(409, 'CANCELLED', 'This rider is already cancelled.');
    if (entry.draftKey) {
        await withDraftById(entry.id, await eventForYear(entry.eventYear), tx => takeOffDraft(tx, id));
        return { entryId: entry.id, riders: [] as string[], removed: true };
    }
    if (entry.status === 'UNPAID' && !entry.splitStartedAt) {
        throw new RegistrationActionError(409, 'CANCEL_ENTRY', 'This entry has one price for everyone. Cancel the whole entry instead.');
    }
    const riders = await prisma.$transaction(tx => cancelRows(tx, entry.id, by, [id]));
    await tellCancelled(riders);
    return { entryId: entry.id, riders, removed: false };
}

/**
 * "Leave team": a member takes themself off an entry that is not paid. The person who made a team
 * whose riders pay one by one can give it up while nobody has paid.
 */
export async function leaveEntry(accountId: string, entryId: string): Promise<void> {
    const entry = await prisma.registrationGroup.findUnique({ where: { id: entryId }, include: { registrations: { where: { status: { not: 'CANCELLED' } }, select: { id: true, status: true, participantAccountId: true } } } });
    const owner = entry?.accountId === accountId;
    const mine = entry?.registrations.filter(r => r.participantAccountId === accountId) ?? [];
    if (!entry || (!owner && mine.length === 0)) throw notFound();
    const leaving = owner ? entry.registrations : mine;
    if (PAID_STATUSES.includes(entry.status) || leaving.some(r => PAID_STATUSES.includes(r.status))) {
        throw new RegistrationActionError(409, 'ALREADY_PAID', 'This place is paid. Contact the organisers to cancel it.');
    }
    if (entry.draftKey) {
        if (owner) throw new RegistrationActionError(409, 'YOUR_ENTRY', 'This is your own entry: change it, or take riders off it.');
        await withDraftById(entry.id, await eventForYear(entry.eventYear), async (tx) => {
            for (const r of mine) await takeOffDraft(tx, r.id);
        });
        return;
    }
    await prisma.$transaction(async (tx) => {
        const money = await tx.payment.count({
            where: {
                registrationGroupId: entry.id, ...(owner ? {} : { registrationId: { in: leaving.map(r => r.id) } }),
                OR: [{ status: 'PENDING', createdAt: { gt: new Date(Date.now() - IN_FLIGHT_MS) } }, { status: 'FLAGGED' }, { status: 'PAID', problemResolvedAt: null }],
            },
        });
        if (money) throw new RegistrationActionError(409, 'PAYMENT_IN_PROGRESS', 'A payment for this is in progress. Try again in two minutes.');
        if (await hasOpenReport(tx, { registrationGroupId: entry.id, ...(owner ? {} : { registrationId: { in: leaving.map(r => r.id) } }) })) throw new RegistrationActionError(409, 'PAYMENT_BEING_CHECKED', 'We are checking your payment, so this cannot be cancelled right now.');
        await cancelRows(tx, entry.id, 'rider', leaving.map(r => r.id));
    });
}
