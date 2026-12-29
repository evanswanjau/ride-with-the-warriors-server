/**
 * Military entries, for the admin to see (read only). A military entry is free when declared
 * (services/pricing.ts): the captain or guardian ticked it, or a rider gave military details.
 *
 * The review columns on RegistrationGroup (militaryReview, militaryReviewedAt, militaryReviewedBy,
 * militaryReviewNote, militaryApprovedFor) are no longer used; they stay until a later change
 * removes them.
 */
import type { Prisma } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';

const MILITARY_RIDER: Prisma.RegistrationWhereInput = {
    OR: [{ isMilitary: true }, { service: { not: null } }, { rank: { not: null } }, { serviceNumber: { not: null } }],
};

/** A year's military entries with their riders, newest first. */
export async function militaryEntries(year: number, take = 500) {
    const where: Prisma.RegistrationGroupWhereInput = {
        eventYear: year,
        OR: [{ declaredMilitary: true }, { registrations: { some: MILITARY_RIDER } }],
    };
    const [total, entries] = await Promise.all([
        prisma.registrationGroup.count({ where }),
        prisma.registrationGroup.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take,
            select: {
                id: true, type: true, circuitId: true, teamName: true, status: true, totalAmount: true, createdAt: true,
                declaredMilitary: true,
                registrations: {
                    orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
                    select: { id: true, firstName: true, lastName: true, status: true, bibNumber: true, isMilitary: true, service: true, rank: true, serviceNumber: true, unit: true },
                },
            },
        }),
    ]);
    return { total, entries: entries.map(({ registrations, declaredMilitary, ...e }) => ({ ...e, isMilitary: declaredMilitary, riders: registrations })) };
}
