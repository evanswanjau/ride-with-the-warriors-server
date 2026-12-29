/** One unpaid item of each kind, for the tests of "I paid, but got no confirmation". */
import { randomUUID } from 'crypto';
import { syncRiderModel } from '../../services/backfills/riderModel.js';
import { prisma } from '../../storage/prisma.js';
import { ownerToken } from '../../utils/ownerToken.js';
import { adult, cleanEntries, login, PHONE, request } from './entryFlows.js';

export type Session = Awaited<ReturnType<typeof login>>;
/** What the report names, and what the item costs. */
export type Item = { body: Record<string, unknown>; due: number; id: string };

export const DETAILS = { mpesaCode: 'TLS4ABC123', amountKes: 2000, phone: '0712 345 678' };
export const report = (item: Item, over: Record<string, unknown> = {}, s?: Session) =>
    request.post('/api/v1/payment-reports').set(s?.headers ?? {}).send({ ...DETAILS, amountKes: item.due, ...item.body, ...over });

export const eventYear = async () => (await prisma.event.findFirstOrThrow({ orderBy: { year: 'desc' } })).year;

/** An entry of one rider, already sent for payment. */
export async function entry(s: Session, over: Record<string, unknown> = {}): Promise<Item & { registrationId: string }> {
    const id = randomUUID();
    await prisma.registration.create({ data: {
        id, eventYear: await eventYear(), circuitId: 'recon', type: 'individual', status: 'UNPAID', firstName: 'Rita', lastName: 'Payer', phoneNumber: PHONE, email: 'rita@example.com',
        dob: '1990-01-01', gender: 'female', groupId: randomUUID().slice(0, 9), category: 'Individual', totalAmount: 2000, accountId: s.accountId, position: 0, ...over,
    } });
    await syncRiderModel([id]);
    const { registrationGroupId } = await prisma.registration.findUniqueOrThrow({ where: { id } });
    return { id: registrationGroupId!, registrationId: id, due: 2000, body: { entryId: registrationGroupId } };
}

export async function raffle(s: Session, n = 2): Promise<Item & { ids: string[] }> {
    const ids = Array.from({ length: n }, () => randomUUID());
    for (const id of ids) await prisma.raffleTicket.create({ data: { id, eventYear: await eventYear(), priceKes: 1000, firstName: 'Tick', lastName: 'Et', email: 't@example.com', phoneNumber: PHONE, status: 'UNPAID', accountId: s.accountId } });
    return { id: ids[0], ids, due: n * 1000, body: { raffleTicketIds: ids } };
}

export async function donation(over: Record<string, unknown> = {}): Promise<Item> {
    const gift = await prisma.donation.create({ data: { amount: 500, eventYear: await eventYear(), name: 'Dan Donor', email: 'dan@example.com', ...over } });
    return { id: gift.id, due: 500, body: { donationId: gift.id, donationToken: ownerToken('donation', gift.id) } };
}

/** A bike booked after the entry was paid. */
export async function bike(s: Session): Promise<Item> {
    const e = await entry(s, { status: 'PAID', bibNumber: `R${randomUUID().slice(0, 6)}` });
    const hire = await prisma.bikeHire.create({ data: { registrationId: e.registrationId, amount: 1500, status: 'PENDING', eventYear: await eventYear(), accountId: s.accountId } });
    return { id: hire.id, due: 1500, body: { bikeHireId: hire.id } };
}

/** A team paying rider by rider, its links made. `shares[i].token` opens rider i's pay page. */
export async function team(captain: Session) {
    let res = await request.put('/api/v1/entries/draft').set(captain.headers).send({ circuitId: 'recon', type: 'team', teamName: 'Hawks', payMode: 'EACH' });
    for (let i = 0; i < 8 && !res.body.draft?.ready; i++) {
        res = await request.post('/api/v1/entries/draft/riders').set(captain.headers).send({ rider: adult({ gender: i % 2 ? 'male' : 'female' }) });
    }
    const entryId = res.body.draft.id as string;
    const links = await request.post(`/api/v1/entries/${entryId}/share-links`).set(captain.headers).send({ send: false });
    const shares = (links.body.riders as { riderId: string; amount: number; link: string }[]).map(r => ({ id: r.riderId, due: r.amount, token: r.link.split('/pay/')[1], body: { registrationId: r.riderId } }));
    return { entryId, shares };
}

export async function cleanReports() {
    await prisma.unmatchedCallback.deleteMany({});
    await prisma.paymentFlag.deleteMany({});
    await cleanEntries();
    await prisma.raffleTicket.deleteMany({});
    await prisma.donation.deleteMany({});
}
