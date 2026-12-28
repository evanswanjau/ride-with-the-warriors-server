/** Who sent a payment report, and where to answer them. */
import type { PaymentReport } from '../../generated/client/index.js';
import { prisma } from '../../storage/prisma.js';

export type Sender = { name: string | null; phone: string | null; email: string | null };

/** The account that sent it; else the rider whose share it is, or the donor. */
export async function senderOf(r: PaymentReport): Promise<Sender> {
    const account = r.accountId && await prisma.account.findUnique({ where: { id: r.accountId } });
    if (account) return { name: `${account.firstName} ${account.lastName}`.trim(), phone: account.phone, email: account.email };
    if (r.riderShare && r.registrationId) {
        const rider = await prisma.registration.findUnique({ where: { id: r.registrationId }, select: { firstName: true, lastName: true, phoneNumber: true, email: true } });
        if (rider) return { name: `${rider.firstName} ${rider.lastName}`.trim(), phone: rider.phoneNumber, email: rider.email };
    }
    if (r.donationId) {
        const gift = await prisma.donation.findUnique({ where: { id: r.donationId }, select: { name: true, phone: true, email: true } });
        if (gift) return gift;
    }
    return { name: null, phone: null, email: null };
}
