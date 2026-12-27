/**
 * An item an admin marks as paid by hand is recorded as cash, so the payments add up to the
 * totals; marking it unpaid takes that record back. Money that really came in through M-Pesa is
 * never undone this way: cancel the entry and note the refund instead.
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '../generated/client/index.js';

type Tx = Prisma.TransactionClient;

export class HasPaymentError extends Error {
    readonly status = 409;
    readonly code = 'HAS_PAYMENT';
    constructor() {
        super('Money was received for this, so it cannot be set to "Not paid". Cancel it and note the refund instead.');
    }
}

/** Marked from the status menu: undone from there too. Cash typed into "Record payment" is real money. */
const MARKED = 'HAND-';

export function recordMarkedPaid(tx: Tx, item: Pick<Prisma.PaymentUncheckedCreateInput, 'purpose' | 'registrationGroupId' | 'registrationId' | 'riderShare' | 'raffleTicketIds' | 'bikeHireId'>, amount: number, by: string) {
    const checkoutRequestId = `${MARKED}${randomUUID()}`;
    if (amount <= 0) return null;
    return tx.payment.create({ data: { ...item, checkoutRequestId, amount, status: 'PAID', method: 'CASH', recordedBy: by } });
}

export async function undoMarkedPaid(tx: Tx, item: Prisma.PaymentWhereInput, by: string) {
    const paid = await tx.payment.findMany({ where: { AND: [item, { status: 'PAID', OR: [{ problemResolution: null }, { problemResolution: { not: 'REFUNDED' } }] }] }, select: { id: true, checkoutRequestId: true } });
    if (paid.some(p => !p.checkoutRequestId?.startsWith(MARKED))) throw new HasPaymentError();
    await tx.payment.updateMany({ where: { id: { in: paid.map(p => p.id) } }, data: { status: 'FAILED', failureReason: `Undone by ${by}`.slice(0, 500) } });
}
