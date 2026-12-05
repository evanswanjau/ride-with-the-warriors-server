/**
 * Military entries: a rank, service or ticked box is no longer proof. A draft that claims to be
 * military (the captain or guardian declared it, or a rider gave military details) is PENDING
 * until an admin approves or rejects it. Only APPROVED makes it free (services/pricing.ts
 * buildQuote militaryApproved); PENDING blocks paying and confirming (draftCheck MILITARY_PENDING)
 * so nobody pays full price by mistake while waiting; REJECTED is priced normally.
 *
 * Entries made before this (all of 2026) have no review and stay exactly as they are.
 */
import type { Prisma, RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { eventForYear } from '../events.js';
import { refreshDraft } from './drafts.js';

type Tx = Prisma.TransactionClient;

export type MilitaryReview = 'PENDING' | 'APPROVED' | 'REJECTED';

type ClaimRow = { isMilitary: boolean; service: string | null; rank: string | null; serviceNumber: string | null };

/** Whether the draft claims to be a military entry. */
export const claimsMilitary = (entry: Pick<RegistrationGroup, 'declaredMilitary'>, rows: ClaimRow[]) =>
    entry.declaredMilitary || rows.some(r => r.isMilitary || !!r.service || !!r.rank || !!r.serviceNumber);

/**
 * Keeps the review in step with the draft: a new claim waits for an admin (PENDING); a draft that
 * no longer claims it has no review. A decision already made stays.
 */
export async function syncMilitaryClaim<E extends RegistrationGroup>(tx: Tx, entry: E, rows: ClaimRow[]): Promise<E> {
    const claimed = claimsMilitary(entry, rows);
    const next = claimed ? (entry.militaryReview ?? 'PENDING') : null;
    if (next === entry.militaryReview) return entry;
    await tx.registrationGroup.update({
        where: { id: entry.id },
        data: { militaryReview: next, militaryReviewedAt: null, militaryReviewedBy: null, militaryReviewNote: null },
    });
    return { ...entry, militaryReview: next, militaryReviewedAt: null, militaryReviewedBy: null, militaryReviewNote: null };
}

export class MilitaryReviewError extends Error {
    constructor(public status: number, public code: string, message: string) {
        super(message);
    }
}

/**
 * An admin's decision on a PENDING military entry, given any rider row of it. Approving re-prices
 * the draft (free); the rider then confirms it. Rejecting prices it normally; the note is shown.
 */
export async function reviewMilitary(registrationId: string, decision: 'approve' | 'reject', by: string, note?: string) {
    const row = await prisma.registration.findUnique({ where: { id: registrationId }, select: { registrationGroupId: true } });
    if (!row?.registrationGroupId) throw new MilitaryReviewError(404, 'NOT_FOUND', 'Registration not found');
    const entryId = row.registrationGroupId;
    const entry = await prisma.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
    const event = await eventForYear(entry.eventYear);
    return prisma.$transaction(async (tx) => {
        const moved = await tx.registrationGroup.updateMany({
            where: { id: entryId, status: 'UNPAID', militaryReview: 'PENDING' },
            data: {
                militaryReview: decision === 'approve' ? 'APPROVED' : 'REJECTED',
                militaryReviewedAt: new Date(), militaryReviewedBy: by, militaryReviewNote: note ?? null,
            },
        });
        if (moved.count === 0) throw new MilitaryReviewError(409, 'NOT_PENDING', 'This entry is not waiting for a military decision.');
        if (entry.draftKey) await refreshDraft(tx, entryId, event);
        return tx.registrationGroup.findUniqueOrThrow({
            where: { id: entryId },
            select: { id: true, militaryReview: true, militaryReviewedAt: true, militaryReviewedBy: true, militaryReviewNote: true, totalAmount: true },
        });
    });
}

/** Entries waiting for (or given) a military decision in a year, newest first. */
export async function militaryEntries(year: number, review: MilitaryReview, take = 100) {
    const entries = await prisma.registrationGroup.findMany({
        where: { eventYear: year, militaryReview: review },
        orderBy: { createdAt: 'desc' },
        take,
        select: {
            id: true, type: true, circuitId: true, teamName: true, status: true, totalAmount: true, createdAt: true,
            militaryReview: true, militaryReviewedAt: true, militaryReviewedBy: true, militaryReviewNote: true,
            registrations: {
                orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
                select: { id: true, firstName: true, lastName: true, isMilitary: true, service: true, rank: true, serviceNumber: true, unit: true },
            },
        },
    });
    return entries.map(({ registrations, ...e }) => ({ ...e, riders: registrations }));
}
