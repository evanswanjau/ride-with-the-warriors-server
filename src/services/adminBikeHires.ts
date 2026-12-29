/** The admin Bike hires list, its search and tabs, and moving a hire along. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { eventForYear, yearParam } from './events.js';
import { recordMarkedPaid, undoMarkedPaid } from './handMarks.js';
import { DraftError } from './registrations/drafts.js';
import { cancelBike } from './registrations/entryBikes.js';

type Where = Prisma.BikeHireWhereInput;
export type BikeHireStatus = 'PENDING' | 'PAID' | 'COLLECTED' | 'RETURNED' | 'CANCELLED';
export const BIKE_HIRE_STATUSES: readonly BikeHireStatus[] = ['PENDING', 'PAID', 'COLLECTED', 'RETURNED', 'CANCELLED'];
/** The rider has, or had, the bike. */
const HANDED_OVER: readonly BikeHireStatus[] = ['COLLECTED', 'RETURNED'];

/** Every word has to match the rider: name, phone, bib, email or team. Links from other pages search a whole registration id. */
function searchWhere(search: unknown): Where[] {
    return searchTerms(search).map((term): Where => {
        const has = { contains: term, mode: 'insensitive' as const };
        return {
            registration: {
                OR: [
                    // References are random letters and digits, so a short number would match strangers.
                    { id: term.length >= 6 ? has : { equals: term, mode: 'insensitive' } },
                    { bibNumber: has },
                    { firstName: has },
                    { lastName: has },
                    { email: has },
                    { phoneNumber: has },
                    { registrationGroup: { teamName: has } },
                    ...phoneStarts(term).map(start => ({ phoneNumber: { startsWith: start } })),
                ],
            },
        };
    });
}

/** Takes year, search and status. `contacts`: with the rider's phone and email. */
export async function bikeHireList(q: ListQuery, skip: number, take: number, contacts: boolean) {
    const year = yearParam(q.year);
    const statuses = listOf(q.status).map(s => s.toUpperCase());
    const everyTab: Where = { AND: [year ? { eventYear: year } : {}, ...searchWhere(q.search)] };
    const where: Where = statuses.length ? { AND: [everyTab, { status: { in: known(statuses, BIKE_HIRE_STATUSES) } }] } : everyTab;
    const [rows, count, byStatus] = await Promise.all([
        prisma.bikeHire.findMany({
            where, skip, take,
            select: {
                id: true, registrationId: true, bikeType: true, status: true, amount: true, createdAt: true,
                registration: { select: { firstName: true, lastName: true, email: contacts, phoneNumber: contacts, bibNumber: true, status: true } },
                _count: { select: { payments: true } },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        }),
        prisma.bikeHire.count({ where }),
        prisma.bikeHire.groupBy({ by: ['status'], where: everyTab, _count: true }),
    ]);
    return {
        hires: rows.map(({ _count, ...h }) => ({ ...h, hasPayment: _count.payments > 0 })),
        count,
        /** Hires per status, whatever the tab. */
        counts: Object.fromEntries(byStatus.map(g => [g.status, g._count])),
    };
}

/**
 * Sets a hire's status. The check-in desk marks the same bike as given, so its mark follows:
 * handed over here is given there, and back to paid or not paid takes the mark away.
 * Null when there is no such hire. `mayMarkPaid`: only then may it go from not paid to paid or back.
 */
export async function setBikeHireStatus(id: string, status: BikeHireStatus, by: string, mayMarkPaid: boolean, now = new Date()) {
    const hire = await prisma.bikeHire.findUnique({ where: { id }, select: { registrationId: true, eventYear: true, status: true, amount: true, registration: { select: { status: true, registrationGroupId: true } } } });
    if (!hire) return null;
    if (status === 'CANCELLED') {
        if (hire.status !== 'CANCELLED') await cancelBike(id, await eventForYear(hire.eventYear));
        return prisma.bikeHire.findUniqueOrThrow({ where: { id } });
    }
    if (hire.status === 'CANCELLED') throw new DraftError(409, 'BIKE_CANCELLED', 'This hire was cancelled. The rider can book a bike again.');
    // A bike of an unpaid entry is paid with it.
    if (status !== 'PENDING' && hire.registration.status === 'UNPAID') throw new DraftError(409, 'NOT_PAID', 'This rider has not paid for the entry yet. The bike is part of that payment.');
    const { registrationId, eventYear } = hire;
    return prisma.$transaction(async (tx) => {
        // Two admins at once: the second sees what the first did.
        const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT "status" FROM "BikeHire" WHERE "id" = ${id} FOR UPDATE`;
        const was = locked?.status;
        if (was === 'CANCELLED') throw new DraftError(409, 'BIKE_CANCELLED', 'This hire was cancelled. The rider can book a bike again.');
        if (!mayMarkPaid && (was === 'PENDING') !== (status === 'PENDING')) throw new DraftError(403, 'FORBIDDEN', was === 'PENDING' ? 'Not paid. Send them to someone with Money.' : 'Only someone with Money can set a bike back to not paid.');
        if (HANDED_OVER.includes(status)) {
            const marks = await tx.riderCheckIn.findUnique({ where: { registrationId }, select: { bikeGivenAt: true } });
            // The first hand-over keeps its time and who did it.
            if (!marks?.bikeGivenAt) {
                const given = { bikeGivenAt: now, bikeGivenBy: by };
                await tx.riderCheckIn.upsert({ where: { registrationId }, create: { registrationId, eventYear, ...given }, update: given });
            }
        } else {
            await tx.riderCheckIn.updateMany({ where: { registrationId }, data: { bikeGivenAt: null, bikeGivenBy: null } });
        }
        // Marked paid by hand: recorded as cash, so the totals add up (services/handMarks.ts).
        if (was === 'PENDING' && status !== 'PENDING') await recordMarkedPaid(tx, { purpose: 'BIKE_HIRE', bikeHireId: id, registrationId }, Math.round(hire.amount), by);
        if (was !== 'PENDING' && status === 'PENDING') await undoMarkedPaid(tx, { bikeHireId: id }, by);
        return tx.bikeHire.update({ where: { id }, data: { status } });
    });
}
