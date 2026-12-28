/**
 * Registrations as an entry (RegistrationGroup: who pays, event, circuit, type, team name,
 * status, price) with its riders (Registration rows, details snapshotted on each row).
 *
 * The app reads only the entry and the rider columns, never Registration.payload. Old columns
 * that the database still requires or that a rollback to the previous release would read
 * (Registration.groupId, totalAmount, circuitId, type, teamName, status; dob as text) are
 * still written; Phase 8 removes them.
 */
import type { Prisma, RegistrationStatus } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { linkLegacyRow } from '../backfills/riderModel.js';
import { RegistrationActionError } from './actionError.js';
import { settleEntryPaid } from './settlement.js';
import { assignBibsIn, lockBibs, LOCKED_TX } from '../numbering.js';
import { recordMarkedPaid, undoMarkedPaid } from '../handMarks.js';

type Tx = Prisma.TransactionClient;

/** Statuses that count as "paid" and therefore get a bib. */
export const PAID_STATUSES: RegistrationStatus[] = ['PAID', 'CONFIRMED', 'COMPLEMENTARY'];

/** "K3J9X2QAB": the short entry code riders and admins have always seen (Registration.groupId). */
export const entryCode = () => Math.random().toString(36).substring(2, 11).toUpperCase();

/** Old Registration columns the app no longer reads (the entry holds pricing and categories). */
export const OLD_RIDER_COLUMNS = { payload: true, pricing: true, classifications: true } as const;

const findRider = (id: string) =>
    prisma.registration.findUnique({ where: { id }, omit: OLD_RIDER_COLUMNS, include: { registrationGroup: true, bikeHire: true } });

/**
 * A rider row with its entry; null when missing. A row written outside the app (a script,
 * an old release) gets its entry first.
 */
export async function getRider(id: string) {
    const rider = await findRider(id);
    if (!rider || rider.registrationGroup) return rider;
    await linkLegacyRow(id);
    return findRider(id);
}

/** The riders of an entry, in position order. */
export function entryRiders(entryId: string, client: Pick<Tx, 'registration'> = prisma) {
    return client.registration.findMany({
        where: { registrationGroupId: entryId },
        omit: OLD_RIDER_COLUMNS,
        orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
    });
}

export { amountDue } from './amounts.js';

/** The code shown as groupId in API responses (Registration.groupId of the entry's rows). */
export function entryCodeOf(entry: { id: string; legacyGroupId: string | null }, rowId: string): string {
    const code = entry.legacyGroupId;
    return !code ? rowId : code.startsWith('row:') ? code.slice(4) : code;
}

/** Riders of a cancelled entry take their saved rider again; refused when one entered again since. */
async function bringBack(tx: Tx, eventYear: number, entryId: string, riders: { id: string; cancelledProfileId: string | null; idNumber: string | null; firstName: string }[]) {
    for (const r of riders) {
        const same = [...(r.cancelledProfileId ? [{ riderProfileId: r.cancelledProfileId }] : []), ...(r.idNumber ? [{ idNumber: r.idNumber }] : [])];
        const again = same.length && await tx.registration.count({ where: { eventYear, status: { not: 'CANCELLED' }, registrationGroupId: { not: entryId }, OR: same } });
        if (again) throw new RegistrationActionError(409, 'ENTERED_AGAIN', `${r.firstName} has entered again since this was cancelled. Cancel the new entry first.`);
        if (r.cancelledProfileId) await tx.registration.update({ where: { id: r.id }, data: { riderProfileId: r.cancelledProfileId, cancelledProfileId: null } });
    }
}

/**
 * Sets an entry's status (admin). Paid statuses assign bibs and send confirmations; paid from
 * unpaid is recorded as cash and pays the entry's bike too (services/handMarks.ts). Returns the entry's riders. Cancelling is not a plain status change:
 * it goes through cancelEntry (cancel.ts), which keeps who and when.
 */
export async function setEntryStatus(entryId: string, status: Exclude<RegistrationStatus, 'CANCELLED'>, by = 'admin') {
    const paid = PAID_STATUSES.includes(status);
    const wasUnpaid = await prisma.$transaction(async (tx) => {
        const { eventYear } = await tx.registrationGroup.findUniqueOrThrow({ where: { id: entryId }, select: { eventYear: true } });
        // The bib lock before the entry's row, as every payment does.
        if (paid) await lockBibs(tx, eventYear);
        const [was] = await tx.$queryRaw<{ status: string }[]>`SELECT "status"::text FROM "RegistrationGroup" WHERE "id" = ${entryId} FOR UPDATE`;
        const all = await tx.registration.findMany({
            where: { registrationGroupId: entryId }, orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
            select: { id: true, status: true, amountKes: true, cancelledAt: true, cancelledProfileId: true, idNumber: true, firstName: true },
        });
        const back = was?.status === 'CANCELLED';
        // Riders cancelled earlier, one by one, stay cancelled: only the entry's own cancel is taken back.
        const last = Math.max(0, ...all.map(r => r.cancelledAt?.getTime() ?? 0));
        const riders = all.filter(r => (back ? (r.cancelledAt?.getTime() ?? 0) === last : r.status !== 'CANCELLED'));
        if (back) await bringBack(tx, eventYear, entryId, riders);
        const money = { registrationGroupId: entryId, bikeHireId: null };
        if (status === 'UNPAID') await undoMarkedPaid(tx, money, by);
        else {
            const received = await tx.payment.aggregate({ where: { ...money, status: 'PAID', OR: [{ problemResolution: null }, { problemResolution: { not: 'REFUNDED' } }] }, _sum: { amount: true } });
            if (back) await tx.payment.updateMany({ where: { ...money, problem: 'CANCELLED', problemResolvedAt: null }, data: { problem: null, problemAt: null } });
            if (status !== 'COMPLEMENTARY') {
                // Only what is still owed: some riders of a pay-your-own-share team may have paid.
                const sum = (rows: typeof riders) => rows.reduce((n, r) => n + (r.amountKes ?? 0), 0);
                const owed = back ? Math.max(0, sum(riders) - Math.round(received._sum.amount ?? 0)) : sum(riders.filter(r => r.status === 'UNPAID'));
                await recordMarkedPaid(tx, { purpose: 'REGISTRATION', registrationGroupId: entryId, registrationId: riders[0]?.id }, owed, by);
            }
        }
        // An entry that is paid is no longer the account's saved draft.
        await tx.registrationGroup.update({ where: { id: entryId }, data: { status, ...(status !== 'UNPAID' ? { draftKey: null } : {}) } });
        await tx.registration.updateMany({ where: { id: { in: riders.map(r => r.id) } }, data: { status, cancelledAt: null, cancelledBy: null } });
        // Never paid without a bib: both or neither.
        if (paid && riders[0]) await assignBibsIn(tx, riders[0].id);
        return was?.status === 'UNPAID';
    }, LOCKED_TX);
    // A bike still unpaid was part of the price only while the entry was unpaid.
    if (paid) await settleEntryPaid(entryId, { bikes: wasUnpaid });
    return entryRiders(entryId);
}
