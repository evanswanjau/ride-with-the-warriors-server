/** What a raffle buyer may do with tickets they have not paid for, and what tickets cost. */
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { eventForYear } from './events.js';
import { LOCKED_TX } from './numbering.js';
import { hasOpenReport } from './paymentReports/open.js';

/**
 * Removes the account's unpaid tickets of a year, e.g. after choosing 20 by mistake. Null while a
 * payment for one of them is on its way, or a payment or the buyer's own report waits for an admin.
 * (Money that still arrives for an earlier, failed prompt is shown to admins under "To sort out".)
 */
export async function removeUnpaidTickets(accountId: string, eventYear: number): Promise<number | null> {
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "RaffleTicket" WHERE "accountId" = ${accountId} AND "eventYear" = ${eventYear} AND "status" = 'UNPAID' ORDER BY "id" FOR UPDATE`;
        const ids = rows.map(r => r.id);
        if (ids.length === 0) return 0;
        const live: Prisma.PaymentWhereInput = { raffleTicketIds: { hasSome: ids }, status: { in: ['PENDING', 'FLAGGED', 'PAID'] } };
        if (await tx.payment.count({ where: live }) || await hasOpenReport(tx, { raffleTicketIds: { hasSome: ids } })) return null;
        return (await tx.raffleTicket.deleteMany({ where: { id: { in: ids } } })).count;
    }, LOCKED_TX);
}

/** What the listed tickets cost: each at its own event's raffle price. */
export async function ticketsTotal(ticketIds: string[]): Promise<number> {
    const tickets = await prisma.raffleTicket.findMany({ where: { id: { in: ticketIds } }, select: { eventYear: true, priceKes: true } });
    const prices = new Map<number, number>();
    let total = 0;
    for (const t of tickets) {
        // The price the buyer was shown; only tickets from before 2027 have none stored.
        if (t.priceKes !== null) {
            total += t.priceKes;
            continue;
        }
        if (!prices.has(t.eventYear)) prices.set(t.eventYear, (await eventForYear(t.eventYear)).rafflePrice);
        total += prices.get(t.eventYear)!;
    }
    return total;
}
