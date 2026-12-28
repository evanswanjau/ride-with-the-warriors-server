/**
 * What an admin does with "I paid, but got no confirmation" (send.ts), under Payments, "To sort
 * out". Approving records the money the same way as "Record payment" (moneyTools.ts), with its
 * checks, numbers and messages; rejecting tells the rider why. One admin decides: the second is told.
 */
import type { Payment, PaymentReport } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';
import { MoneyError, recordHandPayment, type PaidItem } from '../moneyTools.js';
import { sendRightAway } from '../outbox.js';
import { ticketsTotal } from '../raffleBuyers.js';
import { dueFor } from '../registrations/splitPayment.js';
import { CLAIM_MS, closePaidReports } from './open.js';
import { tellRejected } from './rejectedMessage.js';
import { senderOf, type Sender } from './sender.js';

/** What the report is for, as it is now. */
type Item = {
    /** To record money for it; null when it was cancelled or removed. */
    pays: PaidItem | null;
    dueKes: number | null;
    /** Whose it is: the rider, the ticket buyer or the donor. */
    forName: string | null;
    teamName: string | null;
    /** Riders of an entry, or tickets. */
    count: number;
};

const GONE: Item = { pays: null, dueKes: null, forName: null, teamName: null, count: 0 };
const full = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();
const RIDER_ORDER = [{ position: { sort: 'asc' as const, nulls: 'last' as const } }, { createdAt: 'asc' as const }];

async function itemOf(r: PaymentReport): Promise<Item> {
    switch (r.purpose) {
        case 'REGISTRATION': {
            const entry = await prisma.registrationGroup.findUnique({ where: { id: r.registrationGroupId ?? '' }, include: { registrations: { orderBy: RIDER_ORDER, select: { id: true, firstName: true, lastName: true, status: true } } } });
            if (!entry) return GONE;
            const { registrations, ...group } = entry;
            const riders = registrations.filter(x => x.status !== 'CANCELLED');
            const rider = r.riderShare ? registrations.find(x => x.id === r.registrationId) : riders[0] ?? registrations[0];
            if (!rider) return GONE;
            const live = group.status !== 'CANCELLED' && rider.status !== 'CANCELLED';
            return {
                pays: live ? { registrationId: rider.id } : null, dueKes: live ? (await dueFor(group, rider.id))?.amountKes ?? null : null,
                forName: full(rider), teamName: group.teamName, count: r.riderShare ? 1 : riders.length,
            };
        }
        case 'RAFFLE': {
            const tickets = await prisma.raffleTicket.findMany({ where: { id: { in: r.raffleTicketIds }, status: 'UNPAID', voidedAt: null } });
            if (tickets.length === 0) return GONE;
            const ids = tickets.map(t => t.id);
            return { pays: { raffleTicketIds: ids }, dueKes: await ticketsTotal(ids), forName: full(tickets[0]), teamName: null, count: ids.length };
        }
        case 'DONATION': {
            const gift = await prisma.donation.findUnique({ where: { id: r.donationId ?? '' } });
            return gift ? { ...GONE, pays: { donationId: gift.id }, dueKes: Math.round(gift.amount), forName: gift.name } : GONE;
        }
        default: {
            const hire = await prisma.bikeHire.findUnique({ where: { id: r.bikeHireId ?? '' }, include: { registration: { select: { firstName: true, lastName: true, status: true } } } });
            if (!hire) return GONE;
            const live = hire.status !== 'CANCELLED' && hire.registration.status !== 'CANCELLED';
            return { ...GONE, pays: live ? { bikeHireId: hire.id } : null, dueKes: live ? Math.round(hire.amount) : null, forName: full(hire.registration) };
        }
    }
}

export type WaitingReport = Omit<Item, 'pays'> & Pick<PaymentReport, 'id' | 'createdAt' | 'purpose' | 'riderShare' | 'registrationId' | 'mpesaCode' | 'amountKes' | 'phone' | 'note' | 'eventYear'> & {
    sentBy: Sender;
    /** False when the item was cancelled or removed: the report can only be rejected. */
    canApprove: boolean;
    /** The payment that already has this code. The rider is not told. */
    codeOnPayment: string | null;
};

/** The reports that wait for a decision, oldest first, of every year. */
export async function waitingReports(): Promise<WaitingReport[]> {
    await closePaidReports();
    const reports = await prisma.paymentReport.findMany({ where: { status: 'OPEN' }, orderBy: { createdAt: 'asc' }, take: 200 });
    const used = await prisma.payment.findMany({
        where: { mpesaReceiptNumber: { in: reports.map(r => r.mpesaCode), mode: 'insensitive' }, status: { in: ['PENDING', 'PAID', 'FLAGGED'] } },
        select: { id: true, mpesaReceiptNumber: true },
    });
    const rows: WaitingReport[] = [];
    for (const r of reports) {
        const [{ pays, ...item }, sentBy] = await Promise.all([itemOf(r), senderOf(r)]);
        const { id, createdAt, purpose, riderShare, registrationId, mpesaCode, amountKes, phone, note, eventYear } = r;
        rows.push({
            id, createdAt, purpose, riderShare, registrationId, mpesaCode, amountKes, phone, note, eventYear, ...item, sentBy, canApprove: !!pays,
            codeOnPayment: used.find(p => p.mpesaReceiptNumber?.toUpperCase() === mpesaCode)?.id ?? null,
        });
    }
    return rows;
}

const free = () => ({ status: 'OPEN' as const, OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - CLAIM_MS) } }] });

/** Why this report cannot be decided on any more. */
async function decided(id: string): Promise<MoneyError> {
    const r = await prisma.paymentReport.findUnique({ where: { id }, select: { status: true } });
    if (!r) return new MoneyError(404, 'NOT_FOUND', 'Report not found');
    const said = {
        OPEN: 'Another admin is deciding on this report right now. Look again in a minute.',
        APPROVED: 'Another admin already approved this report.',
        REJECTED: 'Another admin already rejected this report.',
        CLOSED: 'This was paid another way, so the report closed by itself.',
    };
    return new MoneyError(409, 'ALREADY_DECIDED', said[r.status]);
}

/** Records the money, with the admin's own code or amount when the statement says something else. */
export async function approveReport(id: string, by: string, checked: { mpesaCode?: string; amountKes?: number }): Promise<Payment> {
    await closePaidReports();
    const claimedAt = new Date();
    const claim = await prisma.paymentReport.updateMany({ where: { id, ...free() }, data: { claimedAt } });
    if (claim.count === 0) throw await decided(id);
    let payment: Payment;
    try {
        const report = await prisma.paymentReport.findUniqueOrThrow({ where: { id } });
        const { pays } = await itemOf(report);
        if (!pays) throw new MoneyError(409, 'NOT_AVAILABLE', 'This was cancelled or removed. Reject the report and say what happens with the money.');
        payment = await recordHandPayment({
            ...pays, method: 'MPESA', receipt: checked.mpesaCode ?? report.mpesaCode, amountKes: checked.amountKes ?? report.amountKes,
            note: `From the rider's report${report.note ? `: ${report.note}` : ''}`,
        }, by);
    } catch (err) {
        // Nothing was recorded: the report waits again, unless the item was paid in the meantime.
        await prisma.paymentReport.updateMany({ where: { id, status: 'OPEN', claimedAt }, data: { claimedAt: null } });
        await closePaidReports();
        throw err;
    }
    await prisma.paymentReport.update({ where: { id }, data: { status: 'APPROVED', decidedAt: new Date(), decidedBy: by, paymentId: payment.id, claimedAt: null } });
    return payment;
}

/** Turns a report down and sends the rider the reason. */
export async function rejectReport(id: string, by: string, reason: string): Promise<void> {
    await closePaidReports();
    const { count } = await prisma.paymentReport.updateMany({ where: { id, ...free() }, data: { status: 'REJECTED', reason, decidedAt: new Date(), decidedBy: by } });
    if (count === 0) throw await decided(id);
    const report = await prisma.paymentReport.findUniqueOrThrow({ where: { id } });
    await sendRightAway(() => tellRejected(report));
}
