/**
 * What an admin can do to one registration from its detail drawer: correct a rider's details,
 * move a rider to another entry, cancel the entry, and record refund notes. Each is written
 * to the admin audit log with the old and new values (the routes do that).
 *
 * Entries and riders are those of services/registrations/entries.ts. Moving a rider is kept
 * narrow on purpose (same year, same circuit, same paid/unpaid state, room in the team) so
 * no money, bib or price has to be recalculated.
 */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { paidFor } from './adminPayments.js';
import { PAID_STATUSES, entryRiders, getRider } from './registrations/entries.js';
import { dobDateOf } from './registrations/riderRows.js';
import { RegistrationActionError } from './registrations/actionError.js';
import { priceDraft } from './registrations/draftPricing.js';
import { withDraftById } from './registrations/drafts.js';
import { settleRiderPaid } from './registrations/settlement.js';
import { dueFor, fixTeam, isSplit } from './registrations/splitPayment.js';
import { eventForYear } from './events.js';
import { recordHandPayment } from './moneyTools.js';
import { assignBibsIn, lockBibs, LOCKED_TX } from './numbering.js';
import { correctProfile } from './riderProfiles.js';
import { syncRiderModel, syncRiderModelForEntries } from './backfills/riderModel.js';

export { RegistrationActionError };
export { cancelEntry, cancelRider } from './registrations/cancel.js';

/** Rider fields an admin may correct. ID number has its own audited route; status and money are not here. */
export const EDITABLE_RIDER_FIELDS = [
    'firstName', 'lastName', 'email', 'phoneNumber', 'dob', 'gender', 'tshirtSize', 'emergencyContactName', 'emergencyPhone',
] as const;
export type RiderEdit = Partial<Record<(typeof EDITABLE_RIDER_FIELDS)[number], string | null>>;

const notFound = () => new RegistrationActionError(404, 'NOT_FOUND', 'Registration not found');

/** The category (and price) the rider's birth date gives them, when it is not the one they have. */
async function categoryNow(id: string): Promise<{ category: string; amountKes: number } | null> {
    const rider = await getRider(id);
    const entry = rider?.registrationGroup;
    if (!rider || !entry || entry.type === 'team' || rider.status === 'CANCELLED') return null;
    const riders = (await entryRiders(entry.id)).filter(r => r.status !== 'CANCELLED');
    const price = await priceDraft(entry, riders, await eventForYear(entry.eventYear));
    const now = price.riders.find(r => r.id === id);
    return now?.category && now.category !== rider.category ? { category: now.category, amountKes: now.amount } : null;
}

/**
 * Changes the rider's details, and the saved rider's; returns the fields that changed, old and new.
 * A birth date that means another category is answered as `categoryNow`; `applyCategory` then gives
 * the rider that category, and a bib of it when they had one. What they paid stays as it is.
 */
export async function editRiderDetails(id: string, edit: RiderEdit, applyCategory = false) {
    const rider = await getRider(id);
    if (!rider?.registrationGroup) throw notFound();
    const entry = rider.registrationGroup;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const data: Record<string, unknown> = {};
    for (const key of EDITABLE_RIDER_FIELDS) {
        if (!(key in edit)) continue;
        const to = edit[key] ?? null;
        if (to === rider[key]) continue;
        changes[key] = { from: rider[key], to };
        data[key] = to;
    }
    if (Object.keys(data).length) {
        const write = async (tx: Prisma.TransactionClient) => {
            await tx.registration.update({ where: { id }, data: { ...data, ...('dob' in data ? { dobDate: dobDateOf(data.dob as string | null) } : {}) } as Prisma.RegistrationUpdateInput });
            await correctProfile(tx, rider, data);
        };
        // A saved draft is priced again with the new details.
        if (entry.draftKey) await withDraftById(entry.id, await eventForYear(entry.eventYear), write);
        else await prisma.$transaction(write);
    }
    let now = await categoryNow(id);
    if (now && applyCategory) {
        const { category } = now;
        await prisma.$transaction(async (tx) => {
            await lockBibs(tx, rider.eventYear);
            await tx.registration.update({ where: { id }, data: { category, bibNumber: null } });
            const riders = PAID_STATUSES.includes(rider.status) ? await assignBibsIn(tx, id) : [];
            const bib = riders.find(r => r.id === id)?.bibNumber ?? null;
            changes.category = { from: rider.category, to: category };
            if (bib !== rider.bibNumber) changes.bibNumber = { from: rider.bibNumber, to: bib };
        }, LOCKED_TX);
        now = null;
    }
    return { rider: await prisma.registration.findUniqueOrThrow({ where: { id } }), changes, categoryNow: now };
}

/** Marks one rider's share of a pay-your-own-share team as paid in cash. */
export async function payShareInCash(id: string, by: string, note: string) {
    const rider = await getRider(id);
    if (!rider?.registrationGroup) throw notFound();
    if (!isSplit(rider.registrationGroup)) throw new RegistrationActionError(409, 'NOT_SPLIT', 'This entry is paid as a whole. Record the payment for the entry instead.');
    if (rider.status !== 'UNPAID') throw new RegistrationActionError(409, rider.status === 'CANCELLED' ? 'CANCELLED' : 'ALREADY_PAID', rider.status === 'CANCELLED' ? 'This rider is cancelled.' : 'This rider has paid.');
    await fixTeam(rider.registrationGroup);
    const { amountKes } = await prisma.registration.findUniqueOrThrow({ where: { id }, select: { amountKes: true } });
    if (!amountKes) await settleRiderPaid(id, null);
    else await recordHandPayment({ registrationId: id, method: 'CASH', amountKes, note }, by);
    return prisma.registration.findUniqueOrThrow({ where: { id } });
}

/**
 * Moves a rider into the entry of `targetRiderId` (for example a team member switching teams).
 * The rider keeps their amount and bib; both entries' totals and status are refreshed.
 */
export async function moveRider(id: string, targetRiderId: string) {
    const [rider, target] = await Promise.all([getRider(id), getRider(targetRiderId)]);
    if (!rider?.registrationGroupId || !target?.registrationGroupId) throw notFound();
    const fromEntryId = rider.registrationGroupId;
    const toEntryId = target.registrationGroupId;
    if (fromEntryId === toEntryId) throw new RegistrationActionError(400, 'SAME_ENTRY', 'The rider is already in that entry.');

    const [from, to] = await Promise.all([
        prisma.registrationGroup.findUniqueOrThrow({ where: { id: fromEntryId }, include: { registrations: { select: { id: true } } } }),
        prisma.registrationGroup.findUniqueOrThrow({ where: { id: toEntryId }, include: { registrations: { select: { id: true, position: true, groupId: true, status: true } }, eventCircuit: true } }),
    ]);

    const refuse = (code: string, message: string) => new RegistrationActionError(409, code, message);
    if (rider.isCaptain) throw refuse('MOVE_CAPTAIN', 'A team captain cannot be moved. Make someone else captain first.');
    if (from.eventYear !== to.eventYear) throw refuse('MOVE_YEAR', 'Both entries must be for the same year.');
    if (from.circuitId !== to.circuitId) throw refuse('MOVE_CIRCUIT', 'Both entries must be on the same circuit.');
    if (from.status === 'CANCELLED' || to.status === 'CANCELLED' || rider.status === 'CANCELLED') throw refuse('MOVE_CANCELLED', 'Cancelled entries cannot take part in a move.');
    if (from.splitStartedAt || to.splitStartedAt) throw refuse('MOVE_SPLIT', 'A team whose riders pay their own share cannot take part in a move.');
    if (PAID_STATUSES.includes(from.status) !== PAID_STATUSES.includes(to.status)) {
        throw refuse('MOVE_PAYMENT', 'Both entries must be paid, or both unpaid.');
    }
    if (from.registrations.length < 2) throw refuse('MOVE_LAST_RIDER', 'The rider is the only one in their entry. Cancel the entry instead.');
    // The payment is kept on the rider who paid, and would leave the entry with them.
    if (await prisma.payment.count({ where: { registrationId: id, bikeHireId: null, status: { in: ['PAID', 'PENDING', 'FLAGGED'] } } })) {
        throw refuse('MOVE_PAYER', 'The payment for the whole entry is on this rider, so they cannot be moved. Move the other riders instead.');
    }
    const max = to.eventCircuit?.teamMaxMembers;
    if (to.entryType === 'TEAM' && max && to.registrations.filter(r => r.status !== 'CANCELLED').length >= max) throw refuse('MOVE_FULL', `That team already has ${max} riders.`);

    const position = Math.max(-1, ...to.registrations.map(r => r.position ?? -1)) + 1;
    const moved = await prisma.$transaction(async (tx) => {
        const row = await tx.registration.update({
            where: { id },
            data: {
                registrationGroupId: toEntryId,
                groupId: target.groupId,
                teamName: target.teamName,
                type: target.type,
                accountId: to.accountId,
                isCaptain: false,
                position,
            },
        });
        // Status, total and owner of both entries follow their riders.
        await syncRiderModel([id], { tx });
        await syncRiderModelForEntries([from.registrations.find(r => r.id !== id)!.id], tx);
        return row;
    });
    return { rider: moved, fromEntryId, toEntryId, fromTeam: from.teamName, toTeam: to.teamName };
}

export async function addRefundNote(id: string, input: { note: string; amountKes?: number | null }, admin: { id: string; email: string }) {
    const rider = await getRider(id);
    if (!rider?.registrationGroupId) throw notFound();
    const entryId = rider.registrationGroupId;
    return prisma.$transaction(async (tx) => {
        const note = await tx.refundNote.create({
            data: { registrationGroupId: entryId, registrationId: id, note: input.note, amountKes: input.amountKes ?? null, adminId: admin.id, adminEmail: admin.email },
        });
        if (input.amountKes) await settleByNotes(tx, entryId, id, input.note, admin.email);
        return note;
    });
}

/**
 * The refund notes say how much went back. Money of a cancelled entry that waits for a decision is
 * settled once they cover it: a rider's own share or bike by the notes on that rider, a payment for
 * the whole entry by the notes on any of its riders.
 */
async function settleByNotes(tx: Prisma.TransactionClient, entryId: string, riderId: string, note: string, by: string) {
    await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entryId} FOR UPDATE`;
    const [notes, payments] = await Promise.all([
        tx.refundNote.findMany({ where: { registrationGroupId: entryId, amountKes: { gt: 0 } }, select: { registrationId: true, amountKes: true } }),
        tx.payment.findMany({ where: { registrationGroupId: entryId, problem: 'CANCELLED' }, orderBy: { createdAt: 'asc' } }),
    ]);
    const ownMoney = (p: (typeof payments)[number]) => p.riderShare || p.bikeHireId !== null;
    // Settled by a note before (a refund recorded on the payment itself has refundedKes).
    const byNote = (p: (typeof payments)[number]) => p.problemResolution === 'REFUNDED' && p.refundedKes === null;
    const kes = (list: { amount: number }[]) => list.reduce((sum, p) => sum + Math.round(p.amount), 0);
    const noted = (list: typeof notes) => list.reduce((sum, n) => sum + (n.amountKes ?? 0), 0);

    const settled = payments.filter(byNote);
    const settle = async (list: typeof payments, left: number) => {
        for (const p of list) {
            const amount = Math.round(p.amount);
            if (p.problemResolvedAt || amount > left) continue;
            left -= amount;
            settled.push(p);
            await tx.payment.update({ where: { id: p.id }, data: { problemResolvedAt: new Date(), problemResolvedBy: by, problemResolution: 'REFUNDED', problemNote: note } });
        }
    };
    const own = payments.filter(p => p.registrationId === riderId && ownMoney(p));
    await settle(own, noted(notes.filter(n => n.registrationId === riderId)) - kes(own.filter(byNote)));
    await settle(payments.filter(p => !ownMoney(p)), noted(notes) - kes(settled));
}

/** One rider with their entry: everyone in it, what was received for it, and the rider's bike hire and check-in. */
export async function riderWithEntry(id: string) {
    const rider = await getRider(id);
    if (!rider) throw notFound();
    const { registrationGroup: entry, bikeHire, ...registration } = rider;
    const entryId = rider.registrationGroupId;
    const [riders, payments, checkIn, due] = await Promise.all([
        entryId ? entryRiders(entryId) : [rider],
        prisma.payment.findMany({
            where: entryId ? { registrationGroupId: entryId } : { registrationId: id },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true, state: true, amountKes: true, mpesaReceiptNumber: true, createdAt: true, riderShare: true,
                purpose: true, bikeHireId: true, donationId: true, raffleTicketIds: true, registrationId: true, registrationGroupId: true,
            },
        }),
        prisma.riderCheckIn.findFirst({ where: { registrationId: id }, select: { bibGivenAt: true, tshirtGivenAt: true, bikeGivenAt: true } }),
        entry ? dueFor(entry, id) : null,
    ]);
    const sum = (rows: { amountKes: number | null }[]) => rows.reduce((n, r) => n + (r.amountKes ?? 0), 0);
    const received = payments.filter(p => p.state === 'PAID');
    return {
        registration,
        entry: {
            id: entryId, type: entry?.type ?? rider.type, teamName: entry?.teamName ?? null,
            // Payments received, or the amounts of riders confirmed by hand when that is more.
            paidKes: Math.max(sum(received), sum(riders.filter(r => r.status === 'PAID' || r.status === 'CONFIRMED'))),
            // What a payment recorded for this rider has to cover; `share`: only their own part of a team.
            due,
            riders: riders.map(r => ({ id: r.id, firstName: r.firstName, lastName: r.lastName, status: r.status, isCaptain: r.isCaptain, category: r.category })),
        },
        // Every payment and try of the entry, newest first. `riderId`: who it is for, when it is not the whole entry.
        payments: payments.map(p => {
            const what = paidFor(p);
            return {
                id: p.id, state: p.state, amountKes: p.amountKes, mpesaReceiptNumber: p.mpesaReceiptNumber, createdAt: p.createdAt,
                paidFor: what, riderId: p.riderShare || what === 'bike' ? p.registrationId : null,
            };
        }),
        bikeHire: bikeHire ? { id: bikeHire.id, status: bikeHire.status } : null,
        checkIn,
    };
}

/** What was done with money; the notes and reasons in these rows name amounts. */
const MONEY_ACTIONS = ['refund-note', 'pay-share'];
/** A status is set by hand because of money, and the reason says so ("paid 3,500 in cash"). */
const STATUS_ACTIONS = ['registration:change-status', 'PATCH /api/v1/admin/registrations/:id'];

/** A row without the amounts: the new price after a rider's edit, and the reason of a status set by hand. */
function auditWithoutMoney<T extends { action: string; details: unknown }>(row: T): T {
    const hidden = STATUS_ACTIONS.includes(row.action) ? ['requoted', 'reason'] : ['requoted'];
    return { ...row, details: JSON.parse(JSON.stringify(row.details ?? null, (key, value) => (hidden.includes(key) ? undefined : value))) };
}

/** Refund notes and the audit trail for a rider's entry, newest first. `money`: with what was done with money. */
export async function registrationHistory(id: string, money: boolean) {
    const rider = await getRider(id);
    if (!rider) throw notFound();
    const entryId = rider.registrationGroupId;
    const riderIds = entryId
        ? (await prisma.registration.findMany({ where: { registrationGroupId: entryId }, select: { id: true } })).map(r => r.id)
        : [id];
    const [notes, audit] = await Promise.all([
        entryId && money ? prisma.refundNote.findMany({ where: { registrationGroupId: entryId }, orderBy: { createdAt: 'desc' }, take: 50 }) : [],
        prisma.adminAuditLog.findMany({
            where: { entityId: { in: [...riderIds, ...(entryId ? [entryId] : [])] }, ...(money ? {} : { NOT: MONEY_ACTIONS.map(a => ({ action: { contains: a } })) }) },
            select: { id: true, createdAt: true, adminEmail: true, action: true, entityId: true, details: true },
            orderBy: { createdAt: 'desc' },
            take: 50,
        }),
    ]);
    return { entryId, notes, audit: money ? audit : audit.map(auditWithoutMoney) };
}
