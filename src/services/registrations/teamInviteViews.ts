/**
 * Read-only views of team invites: what the captain sees on the draft. Writing is in
 * teamInvites.ts.
 */
import { prisma } from '../../storage/prisma.js';

const ACTIVE = { status: { in: ['PENDING', 'ACCEPTED'] } };

/** The team's invites, oldest first, as the captain sees them (no link: only the member has it). */
export async function invitesOf(entryId: string) {
    const rows = await prisma.teamInvite.findMany({
        where: { entryId, ...ACTIVE },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, firstName: true, lastName: true, phone: true, email: true, status: true, registrationId: true, sentAt: true, sendCount: true },
        take: 50,
    });
    return rows.map(r => ({ ...r, riderId: r.registrationId, joined: r.status === 'ACCEPTED' }));
}

/** Members invited who have not filled in their details yet. */
export function pendingInvitesOf(entryId: string) {
    return prisma.teamInvite.findMany({
        where: { entryId, status: 'PENDING' },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, firstName: true },
        take: 50,
    });
}
