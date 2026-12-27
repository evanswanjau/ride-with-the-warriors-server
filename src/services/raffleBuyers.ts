/** What a raffle buyer may do with tickets they have not paid for. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { LOCKED_TX } from './numbering.js';

/**
 * Removes the account's unpaid tickets of a year, e.g. after choosing 20 by mistake. Null while a
 * payment for one of them is on its way or waits for an admin. (Money that still arrives for an
 * earlier, failed prompt is shown to admins under "To sort out".)
 */
export async function removeUnpaidTickets(accountId: string, eventYear: number): Promise<number | null> {
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "RaffleTicket" WHERE "accountId" = ${accountId} AND "eventYear" = ${eventYear} AND "status" = 'UNPAID' ORDER BY "id" FOR UPDATE`;
        const ids = rows.map(r => r.id);
        if (ids.length === 0) return 0;
        const live: Prisma.PaymentWhereInput = { raffleTicketIds: { hasSome: ids }, status: { in: ['PENDING', 'FLAGGED', 'PAID'] } };
        if (await tx.payment.count({ where: live })) return null;
        return (await tx.raffleTicket.deleteMany({ where: { id: { in: ids } } })).count;
    }, LOCKED_TX);
}
