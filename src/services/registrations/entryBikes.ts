/**
 * A hire bike booked from the account page, or cancelled by an admin. While an entry is unpaid its
 * bike is part of its price; after paying, a bike has a payment of its own.
 */
import type { BikeHire, Prisma } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import type { EventRow } from '../events.js';
import type { PricingResult } from '../pricing.js';
import { syncRiderModel } from '../backfills/riderModel.js';
import { LOCKED_TX } from '../numbering.js';
import { amountDue } from './amounts.js';
import { assertEditable, DraftError, withDraftById } from './drafts.js';

type Tx = Prisma.TransactionClient;
const LINE = 'Bike Hire';

/** Adds (or with a minus takes off) a bike on an unpaid entry that is not a saved draft (made before 2027). */
async function changePrice(tx: Tx, entryId: string, riderId: string, fee: number) {
    const entry = await tx.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
    const pricing: Partial<PricingResult> = { ...((entry.pricing as Partial<PricingResult> | null) ?? {}) };
    const lines = pricing.lineItems ?? [];
    const line = lines.findIndex(l => l.label === LINE && Math.round(Number(l.amount)) === -fee);
    pricing.totalAmount = amountDue(entry) + fee;
    pricing.lineItems = fee > 0 ? [...lines, { label: LINE, amount: fee }] : lines.filter((_, i) => i !== line);
    await tx.registrationGroup.update({ where: { id: entryId }, data: { pricing: pricing as Prisma.InputJsonValue } });
    // The rider's amount follows (totalAmount is the old copy; the database splits a team's over its members).
    await tx.registration.update({ where: { id: riderId }, data: { totalAmount: { increment: fee } } });
    await syncRiderModel([riderId], { tx });
}

async function lockEntry(tx: Tx, entryId: string) {
    await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entryId} FOR UPDATE`;
    return tx.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
}

/** Books a bike for a rider. `unpaid`: it joins the entry's price. */
export async function addBike(riderId: string, entryId: string, unpaid: boolean, event: EventRow, accountId: string): Promise<BikeHire> {
    const draft = unpaid && await prisma.registrationGroup.count({ where: { id: entryId, draftKey: { not: null } } });
    if (draft) {
        // The draft's own bike: priced with it, kept through every change, on its first rider.
        await withDraftById(entryId, event, async (tx, entry) => {
            if (entry.hireBike) throw new DraftError(409, 'ONE_BIKE_FIRST', 'This entry already has a hire bike. Pay for the entry first, then add another bike.');
            await tx.registrationGroup.update({ where: { id: entry.id }, data: { hireBike: true } });
        });
        return prisma.bikeHire.findFirstOrThrow({ where: { registration: { registrationGroupId: entryId }, status: 'PENDING' } });
    }
    return prisma.$transaction(async (tx) => {
        const entry = await lockEntry(tx, entryId);
        if (unpaid) await assertEditable(tx, entry);
        const booked = { amount: event.bikeHirePrice, status: 'PENDING', accountId, eventYear: event.year };
        // A cancelled hire is used again: a payment made for it stays a bike payment.
        const { count } = await tx.bikeHire.updateMany({ where: { registrationId: riderId, status: 'CANCELLED' }, data: { ...booked, checkoutRequestId: null } });
        const hire = count
            ? await tx.bikeHire.findUniqueOrThrow({ where: { registrationId: riderId } })
            : await tx.bikeHire.create({ data: { registrationId: riderId, ...booked } });
        if (unpaid) await changePrice(tx, entryId, riderId, event.bikeHirePrice);
        return hire;
    }, LOCKED_TX);
}

/**
 * An admin cancels a hire. Unpaid with its entry: it leaves the price. Paid on its own: the money
 * waits under "To sort out". The bike goes back to the stock either way.
 */
export async function cancelBike(hireId: string, event: EventRow): Promise<void> {
    const hire = await prisma.bikeHire.findUniqueOrThrow({ where: { id: hireId }, include: { registration: { select: { status: true, registrationGroup: true } } } });
    const entry = hire.registration.registrationGroup;
    if (hire.status === 'PENDING' && hire.registration.status === 'UNPAID' && entry) {
        if (entry.splitStartedAt) throw new DraftError(409, 'SHARE_FIXED', 'The bike is part of this rider\'s share. Cancel it after they have paid, and note the refund.');
        if (entry.draftKey) {
            await withDraftById(entry.id, event, async (tx) => {
                await tx.registrationGroup.update({ where: { id: entry.id }, data: { hireBike: false } });
                await tx.bikeHire.update({ where: { id: hireId }, data: { status: 'CANCELLED' } });
            });
            return;
        }
        await prisma.$transaction(async (tx) => {
            await assertEditable(tx, await lockEntry(tx, entry.id));
            await tx.bikeHire.update({ where: { id: hireId }, data: { status: 'CANCELLED' } });
            await changePrice(tx, entry.id, hire.registrationId, -Math.round(hire.amount));
        }, LOCKED_TX);
        return;
    }
    await prisma.$transaction(async (tx) => {
        await tx.bikeHire.update({ where: { id: hireId }, data: { status: 'CANCELLED' } });
        await tx.riderCheckIn.updateMany({ where: { registrationId: hire.registrationId }, data: { bikeGivenAt: null, bikeGivenBy: null } });
        await tx.payment.updateMany({ where: { bikeHireId: hireId, status: 'PAID', problem: null }, data: { problem: 'CANCELLED', problemAt: new Date() } });
    });
}
