/**
 * Military entries: a rank, service or ticked box is no longer proof. A draft that claims to be
 * military (the captain or guardian declared it, or a rider gave military details) is PENDING
 * until an admin approves or rejects it. Only APPROVED makes it free (services/pricing.ts
 * buildQuote militaryApproved); PENDING blocks paying and confirming (draftCheck MILITARY_PENDING)
 * so nobody pays full price by mistake while waiting; REJECTED is priced normally.
 *
 * An approval is for the entry as the admin saw it (militaryApprovedFor, a fingerprint of its type,
 * circuit, riders and their military details): any change to those sends it back to PENDING,
 * recorded in the audit log.
 *
 * Entries made before this (all of 2026) have no review and stay exactly as they are; a draft
 * saved before it is brought up to date before it is paid or confirmed (entryPayment.freshDraft).
 */
import { createHash } from 'crypto';
import type { Prisma, RegistrationGroup } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { eventForYear } from '../events.js';
import { refreshDraft } from './drafts.js';

type Tx = Prisma.TransactionClient;

export type MilitaryReview = 'PENDING' | 'APPROVED' | 'REJECTED';

type ClaimRow = { id: string; isMilitary: boolean; service: string | null; rank: string | null; serviceNumber: string | null };
type Fingerprinted = Pick<RegistrationGroup, 'type' | 'circuitId' | 'declaredMilitary'>;

/** What an approval is for: the entry's type, circuit, riders and their military details. */
export function militaryFingerprint(entry: Fingerprinted, rows: ClaimRow[]): string {
    const riders = [...rows].sort((a, b) => a.id.localeCompare(b.id))
        .map(r => [r.id, r.isMilitary, r.service ?? '', r.rank ?? '', r.serviceNumber ?? '']);
    const text = JSON.stringify([entry.type, entry.circuitId, entry.declaredMilitary, riders]);
    return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

const CLEARED = { militaryReviewedAt: null, militaryReviewedBy: null, militaryReviewNote: null, militaryApprovedFor: null };

/** Whether the draft claims to be a military entry. */
export const claimsMilitary = (entry: Pick<RegistrationGroup, 'declaredMilitary'>, rows: ClaimRow[]) =>
    entry.declaredMilitary || rows.some(r => r.isMilitary || !!r.service || !!r.rank || !!r.serviceNumber);

/**
 * Keeps the review in step with the draft: a new claim waits for an admin (PENDING); a draft that
 * no longer claims it has no review; an approved draft that changed since the approval waits
 * again (audited). A rejection stays.
 */
export async function syncMilitaryClaim<E extends RegistrationGroup>(tx: Tx, entry: E, rows: ClaimRow[]): Promise<E> {
    const claimed = claimsMilitary(entry, rows);
    const changedSinceApproval = entry.militaryReview === 'APPROVED' && entry.militaryApprovedFor !== militaryFingerprint(entry, rows);
    const next = !claimed ? null : changedSinceApproval ? 'PENDING' : (entry.militaryReview ?? 'PENDING');
    if (next === entry.militaryReview) return entry;
    await tx.registrationGroup.update({ where: { id: entry.id }, data: { militaryReview: next, ...CLEARED } });
    if (entry.militaryReview === 'APPROVED') {
        await tx.adminAuditLog.create({
            data: {
                actorType: 'account', accountId: entry.accountId, adminEmail: '', action: 'registration:military-approval-reset',
                entityId: entry.id, details: { from: 'APPROVED', to: next, reason: claimed ? 'entry changed after approval' : 'no longer military' },
            },
        });
    }
    return { ...entry, militaryReview: next, ...CLEARED };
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
        // The draft row lock: a rider change cannot slip in between the fingerprint and the decision.
        await tx.$queryRaw`SELECT "id" FROM "RegistrationGroup" WHERE "id" = ${entryId} FOR UPDATE`;
        const now = await tx.registrationGroup.findUniqueOrThrow({ where: { id: entryId } });
        const rows = await tx.registration.findMany({
            where: { registrationGroupId: entryId },
            select: { id: true, isMilitary: true, service: true, rank: true, serviceNumber: true },
        });
        const moved = await tx.registrationGroup.updateMany({
            where: { id: entryId, status: 'UNPAID', militaryReview: 'PENDING' },
            data: {
                militaryReview: decision === 'approve' ? 'APPROVED' : 'REJECTED',
                militaryReviewedAt: new Date(), militaryReviewedBy: by, militaryReviewNote: note ?? null,
                militaryApprovedFor: decision === 'approve' ? militaryFingerprint(now, rows) : null,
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
