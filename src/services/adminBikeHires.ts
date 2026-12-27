/** The admin Bike hires list, its search and tabs, and moving a hire along. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { known, listOf, phoneStarts, searchTerms, type ListQuery } from './adminFilters.js';
import { yearParam } from './events.js';

type Where = Prisma.BikeHireWhereInput;
export type BikeHireStatus = 'PENDING' | 'PAID' | 'COLLECTED' | 'RETURNED';
export const BIKE_HIRE_STATUSES: readonly BikeHireStatus[] = ['PENDING', 'PAID', 'COLLECTED', 'RETURNED'];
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

/** Takes year, search and status. */
export async function bikeHireList(q: ListQuery, skip: number, take: number) {
    const year = yearParam(q.year);
    const statuses = listOf(q.status).map(s => s.toUpperCase());
    const everyTab: Where = { AND: [year ? { eventYear: year } : {}, ...searchWhere(q.search)] };
    const where: Where = statuses.length ? { AND: [everyTab, { status: { in: known(statuses, BIKE_HIRE_STATUSES) } }] } : everyTab;
    const [rows, count, byStatus] = await Promise.all([
        prisma.bikeHire.findMany({
            where, skip, take,
            select: {
                id: true, registrationId: true, bikeType: true, status: true, amount: true, createdAt: true,
                registration: { select: { firstName: true, lastName: true, email: true, phoneNumber: true, bibNumber: true, status: true } },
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
 * Null when there is no such hire.
 */
export async function setBikeHireStatus(id: string, status: BikeHireStatus, by: string, now = new Date()) {
    const hire = await prisma.bikeHire.findUnique({ where: { id }, select: { registrationId: true, eventYear: true } });
    if (!hire) return null;
    const { registrationId, eventYear } = hire;
    return prisma.$transaction(async (tx) => {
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
        return tx.bikeHire.update({ where: { id }, data: { status } });
    });
}
