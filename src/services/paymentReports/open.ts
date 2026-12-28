/**
 * "I paid, but got no confirmation": the reports that wait for an admin, looked up by their item.
 * Prompts, changes to an entry and reminders ask here, so nobody is asked to pay twice while a
 * report is open. Sending one is in send.ts, deciding on one in decide.ts.
 */
import type { PaymentReport, Prisma } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import type { PaymentTarget } from '../payments.js';

type Db = Prisma.TransactionClient;

/** An approval that was cut off (the server stopped) lets go of its report after this long. */
export const CLAIM_MS = 5 * 60_000;

/** The reports of one item. Tickets: any report that has one of them. */
export function reportsOf(target: PaymentTarget): Prisma.PaymentReportWhereInput {
    switch (target.purpose) {
        case 'REGISTRATION': return target.riderShare
            ? { purpose: 'REGISTRATION', registrationId: target.registrationId, riderShare: true }
            : { purpose: 'REGISTRATION', registrationGroupId: target.entryId, riderShare: false };
        case 'RAFFLE': return { raffleTicketIds: { hasSome: target.raffleTicketIds } };
        case 'DONATION': return { donationId: target.donationId };
        case 'BIKE_HIRE': return { bikeHireId: target.bikeHireId };
    }
}

export async function hasOpenReport(db: Db, where: Prisma.PaymentReportWhereInput): Promise<boolean> {
    return await db.paymentReport.count({ where: { AND: [where, { status: 'OPEN' }] } }) > 0;
}

/**
 * Closes the open reports of items that got paid another way: a late answer from the bank, another
 * payment, or an admin's own mark. A report being approved right now is left to that approval. An
 * item that was cancelled or removed keeps its report open: its money still has to be looked at.
 */
export async function closePaidReports(): Promise<number> {
    return prisma.$executeRaw`
        UPDATE "PaymentReport" r SET "status" = 'CLOSED', "decidedAt" = ${new Date()}
        WHERE r."status" = 'OPEN' AND (r."claimedAt" IS NULL OR r."claimedAt" < ${new Date(Date.now() - CLAIM_MS)}) AND CASE r."purpose"
            WHEN 'REGISTRATION' THEN CASE WHEN r."riderShare"
                THEN EXISTS (SELECT 1 FROM "Registration" x WHERE x."id" = r."registrationId" AND x."status" NOT IN ('UNPAID', 'CANCELLED'))
                ELSE EXISTS (SELECT 1 FROM "RegistrationGroup" x WHERE x."id" = r."registrationGroupId" AND x."status" NOT IN ('UNPAID', 'CANCELLED')) END
            WHEN 'RAFFLE' THEN EXISTS (SELECT 1 FROM "RaffleTicket" x WHERE x."id" = ANY (r."raffleTicketIds") AND x."status" = 'PAID')
                AND NOT EXISTS (SELECT 1 FROM "RaffleTicket" x WHERE x."id" = ANY (r."raffleTicketIds") AND x."status" = 'UNPAID')
            WHEN 'DONATION' THEN EXISTS (SELECT 1 FROM "Donation" x WHERE x."id" = r."donationId" AND x."status" = 'PAID')
            WHEN 'BIKE_HIRE' THEN EXISTS (SELECT 1 FROM "BikeHire" x WHERE x."id" = r."bikeHireId" AND x."status" NOT IN ('PENDING', 'CANCELLED'))
            ELSE false END`;
}

/** What the rider sees of the last report on something not paid yet. */
export type RiderReport = { status: 'OPEN' | 'REJECTED'; reason: string | null; createdAt: Date };

/**
 * OPEN also for an approved report whose money did not cover the price: an admin still has it under
 * "To sort out", so the rider must not pay again.
 */
function riderView(report: PaymentReport | undefined, waiting: ReadonlySet<string>): RiderReport | null {
    if (!report) return null;
    const { reason, createdAt } = report;
    if (report.status === 'OPEN' || (report.status === 'APPROVED' && report.paymentId && waiting.has(report.paymentId))) return { status: 'OPEN', reason: null, createdAt };
    return report.status === 'REJECTED' ? { status: 'REJECTED', reason, createdAt } : null;
}

/** Looks reports up once and answers for many items (the account page). */
export async function reportsFor(where: Prisma.PaymentReportWhereInput): Promise<(is: (r: PaymentReport) => boolean) => RiderReport | null> {
    const reports = await prisma.paymentReport.findMany({ where, orderBy: { createdAt: 'desc' } });
    const paid = reports.flatMap(r => (r.status === 'APPROVED' && r.paymentId ? [r.paymentId] : []));
    const waiting = new Set(paid.length === 0 ? [] : (await prisma.payment.findMany({ where: { id: { in: paid }, problem: { not: null }, problemResolvedAt: null }, select: { id: true } })).map(p => p.id));
    return is => riderView(reports.find(is), waiting);
}

/** The last report on one item, as its rider sees it. Only for an item that is not paid. */
export async function reportFor(target: PaymentTarget): Promise<RiderReport | null> {
    return (await reportsFor(reportsOf(target)))(() => true);
}
