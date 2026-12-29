/** "I paid, but got no confirmation", the admin's side: the list, approving, rejecting, and who may. */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../../services/dtbService.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../services/dtbService.js')>(),
    dtbService: { initiateStkPush: vi.fn(async (d: { reference: string }) => ({ success: true, transactionReference: d.reference })), queryTransactionStatus: vi.fn(async () => ({ state: 'UNSUPPORTED', reason: 'off' })) },
}));

import { prisma } from '../../storage/prisma.js';
import { AREAS } from '../../services/adminAreas.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';
import { bike, cleanReports, donation, entry, raffle, report, team, type Item, type Session } from '../fixtures/paymentReports.js';
import { adult, enter, login, PHONE, request } from '../fixtures/entryFlows.js';

describe.skipIf(!process.env.DATABASE_URL)('payment reports: deciding', () => {
    let s: Session;
    let admin: Record<string, string>;
    const list = async (headers = admin) => (await request.get('/api/v1/admin/payments/reports').set(headers)).body.reports;
    const decide = (id: string, what: 'approve' | 'reject', body: object = {}, headers = admin) => request.post(`/api/v1/admin/payments/reports/${id}/${what}`).set(headers).send(body);
    const only = () => prisma.paymentReport.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    const send = async (item: Item, over: object = {}, who: Session | null = s) => {
        expect((await report(item, over as Record<string, unknown>, who ?? undefined)).status).toBe(201);
        return (await only()).id;
    };
    const clean = async () => { await cleanReports(); await removeTestAdmins(); };

    beforeEach(async () => {
        await clean();
        s = await login();
        await prisma.account.update({ where: { id: s.accountId }, data: { phone: '254711000900' } });
        admin = (await adminWith('admin', ['money'])).headers;
    });
    afterAll(clean);

    describe('the list', () => {
        it('says who sent it, what for, what is due and what they typed', async () => {
            const [e, r, d, b] = [await entry(s), await raffle(s), await donation(), await bike(s)];
            const { shares } = await team(await login());
            await send(e, { amountKes: 1500, note: 'Paid at noon' });
            await send(r); await send(d, {}, null); await send(b);
            await report({ ...shares[0], body: { payToken: shares[0].token } });
            const rows = await list();
            const about = (x: Record<string, unknown>) => [x.purpose, x.forName, x.count, x.dueKes, x.canApprove, x.riderShare];
            expect(rows.map(about)).toEqual([
                ['REGISTRATION', 'Rita Payer', 1, 2000, true, false],
                ['RAFFLE', 'Tick Et', 2, 2000, true, false],
                ['DONATION', 'Dan Donor', 0, 500, true, false],
                ['BIKE_HIRE', 'Rita Payer', 0, 1500, true, false],
                ['REGISTRATION', expect.stringMatching(/^Ada Rider/), 1, shares[0].due, true, true],
            ]);
            expect(rows[0]).toMatchObject({ mpesaCode: 'TLS4ABC123', amountKes: 1500, phone: '254712345678', note: 'Paid at noon', sentBy: { name: 'Pat Tester', phone: '254711000900', email: s.email }, codeOnPayment: null });
            expect(rows[2].sentBy).toEqual({ name: 'Dan Donor', phone: null, email: 'dan@example.com' });
            expect(rows[4].teamName).toBe('Hawks');
        });

        it('marks a code that is already on another payment; the rider hears nothing about it', async () => {
            const other = await prisma.payment.create({ data: { amount: 1000, status: 'PAID', mpesaReceiptNumber: 'tls4abc123' } });
            const res = await report(await entry(s), {}, s);
            expect([res.status, JSON.stringify(res.body)]).toEqual([201, expect.not.stringContaining(other.id)]);
            expect((await list())[0].codeOnPayment).toBe(other.id);
        });

        it('a cancelled item stays, and can only be rejected', async () => {
            const e = await entry(s);
            const id = await send(e);
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { status: 'CANCELLED' } });
            expect((await list())[0]).toMatchObject({ id, canApprove: false, dueKes: null });
            expect((await decide(id, 'approve')).body.error.code).toBe('NOT_AVAILABLE');
            expect((await only()).status).toBe('OPEN');
            expect((await decide(id, 'reject', { reason: 'We send the money back' })).status).toBe(200);
        });
    });

    describe('approve', () => {
        const statusOf: Record<string, (item: Item) => Promise<unknown>> = {
            entry: async i => (await prisma.registrationGroup.findUniqueOrThrow({ where: { id: i.id } })).status,
            draft: async i => (await prisma.registrationGroup.findUniqueOrThrow({ where: { id: i.id } })).status,
            raffle: async i => (await prisma.raffleTicket.findUniqueOrThrow({ where: { id: i.id } })).status,
            donation: async i => (await prisma.donation.findUniqueOrThrow({ where: { id: i.id } })).status,
            bike: async i => (await prisma.bikeHire.findUniqueOrThrow({ where: { id: i.id } })).status,
            share: async i => (await prisma.registration.findUniqueOrThrow({ where: { id: i.id } })).status,
        };
        /** Most entries are paid straight from the registration steps, still a saved draft. */
        const draft = async (): Promise<Item> => {
            const { body } = await enter(s.headers, { circuitId: 'recon', type: 'individual' }, [adult()]);
            return { id: body.entryId, due: body.draft.pricing.totalAmount, body: { registrationId: body.registrationId } };
        };
        const make: Record<string, () => Promise<Item>> = { entry: () => entry(s), draft, raffle: () => raffle(s), donation: () => donation({ accountId: s.accountId, phone: PHONE }), bike: () => bike(s), share: async () => (await team(s)).shares[0] };

        it.each(Object.keys(make))('%s: paid, and confirmed once', async (kind) => {
            const item = await make[kind]();
            const id = await send(item);
            await prisma.notification.deleteMany({});
            const res = await decide(id, 'approve');
            expect(res.status).toBe(201);
            expect(await statusOf[kind](item)).toBe('PAID');
            expect(res.body.payment).toMatchObject({ status: 'PAID', mpesaReceiptNumber: 'TLS4ABC123', amount: item.due, method: 'MPESA', problem: null });
            const saved = await only();
            expect(saved).toMatchObject({ status: 'APPROVED', paymentId: res.body.payment.id, claimedAt: null });
            expect(saved.decidedBy).toMatch(/@test\.local$/);
            expect(saved.decidedAt).not.toBeNull();
            const messages = await prisma.notification.findMany();
            expect(messages.length).toBeGreaterThan(0);
            expect(new Set(messages.map(m => `${m.channel}|${m.recipient}|${m.template}`)).size).toBe(messages.length);
            // Approving again changes nothing.
            expect((await decide(id, 'approve')).body.error.code).toBe('ALREADY_DECIDED');
            expect(await prisma.payment.count({ where: { status: 'PAID' } })).toBe(1);
            expect(await prisma.notification.count()).toBe(messages.length);
            expect(await list()).toEqual([]);
        });

        it('a share reported before the captain made the links', async () => {
            await request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'recon', type: 'team', teamName: 'Hawks', payMode: 'EACH' });
            let ready;
            for (let i = 0; i < 8 && !ready?.ready; i++) ready = (await request.post('/api/v1/entries/draft/riders').set(s.headers).send({ rider: adult({ gender: i % 2 ? 'male' : 'female' }) })).body.draft;
            const registrationId = ready.riders[0].id as string;
            const id = await send({ id: registrationId, due: 2000, body: { registrationId } });
            expect((await decide(id, 'approve')).status).toBe(201);
            expect((await only()).status).toBe('APPROVED');
        });

        it('an admin may also use Record payment: the report then closes by itself', async () => {
            const item = await draft();
            await send(item);
            const res = await request.post('/api/v1/admin/payments/match').set(admin).send({ ...item.body, mpesaCode: 'TLS4ABC123', amountKes: item.due, note: 'On the statement' });
            expect(res.status).toBe(201);
            expect(await list()).toEqual([]);
            expect((await only()).status).toBe('CLOSED');
        });

        it('uses the code and amount the admin corrected; the report keeps what the rider typed', async () => {
            const id = await send(await entry(s), { amountKes: 200 });
            const res = await decide(id, 'approve', { mpesaCode: 'tls4 abc 124', amountKes: 2000 });
            expect(res.body.payment).toMatchObject({ mpesaReceiptNumber: 'TLS4ABC124', amount: 2000, problem: null });
            expect(await only()).toMatchObject({ mpesaCode: 'TLS4ABC123', amountKes: 200 });
        });

        it('a used code is refused, and the report stays open', async () => {
            await prisma.payment.create({ data: { amount: 1000, status: 'PAID', mpesaReceiptNumber: 'TLS4ABC123' } });
            const e = await entry(s);
            const id = await send(e);
            expect((await decide(id, 'approve')).body.error.code).toBe('CODE_USED');
            expect(await only()).toMatchObject({ status: 'OPEN', claimedAt: null });
            expect(await statusOf.entry(e)).toBe('UNPAID');
            expect((await decide(id, 'approve', { mpesaCode: 'TLS4ABC124' })).status).toBe(201);
        });

        it('too little money: the entry stays unpaid and the rider still sees "do not pay again"', async () => {
            const e = await entry(s);
            const id = await send(e, { amountKes: 500 });
            expect((await decide(id, 'approve')).body.payment.problem).toBe('SHORT');
            const page = async () => (await request.get(`/api/v1/registrations/${e.registrationId}`).set(s.headers)).body.registration;
            expect(await page()).toMatchObject({ status: 'UNPAID', paymentReport: { status: 'OPEN' } });
            expect((await report(e, {}, s)).body.error.code).toBe('REPORT_OPEN');
            // Given back: they may pay, or report another payment.
            await request.post(`/api/v1/admin/payments/${(await only()).paymentId}/problem`).set(admin).send({ action: 'refunded', note: 'Sent back' });
            expect((await page()).paymentReport).toBeNull();
        });

        it('a prompt sent just now may still be answered: the admin waits two minutes', async () => {
            const item = await draft();
            const { registrationGroupId, id: registrationId } = await prisma.registration.findFirstOrThrow({ where: { registrationGroupId: item.id } });
            const prompt = await prisma.payment.create({ data: { amount: item.due, status: 'PENDING', registrationGroupId, registrationId } });
            const id = await send(item);
            const res = await decide(id, 'approve');
            expect([res.status, res.body.error.message]).toEqual([409, 'An M-Pesa prompt for this was just sent. Wait two minutes, then look again.']);
            expect(await only()).toMatchObject({ status: 'OPEN', claimedAt: null });
            await prisma.payment.update({ where: { id: prompt.id }, data: { createdAt: new Date(Date.now() - 180_000) } });
            expect((await decide(id, 'approve')).status).toBe(201);
        });

        it('paid in the meantime: closed, not paid twice', async () => {
            const e = await entry(s);
            const id = await send(e);
            await prisma.registrationGroup.update({ where: { id: e.id }, data: { status: 'PAID' } });
            const res = await decide(id, 'approve');
            expect([res.status, res.body.error.code]).toEqual([409, 'ALREADY_DECIDED']);
            expect((await only()).status).toBe('CLOSED');
            expect(await prisma.payment.count()).toBe(0);
        });

        it('an approval that was cut off lets go of the report', async () => {
            const id = await send(await entry(s));
            await prisma.paymentReport.update({ where: { id }, data: { claimedAt: new Date() } });
            expect((await decide(id, 'approve')).body.error.message).toMatch(/right now/);
            await prisma.paymentReport.update({ where: { id }, data: { claimedAt: new Date(Date.now() - 6 * 60_000) } });
            expect((await decide(id, 'approve')).status).toBe(201);
        });
    });

    describe('reject', () => {
        it('sends the reason once by SMS and email, shows it, and allows a new report', async () => {
            const e = await entry(s);
            const id = await send(e);
            expect((await decide(id, 'reject')).body.error.message).toBe('Write a short reason');
            await prisma.notification.deleteMany({});
            expect((await decide(id, 'reject', { reason: 'The code is not on our statement' })).status).toBe(200);
            const sent = await prisma.notification.findMany({ orderBy: { channel: 'asc' } });
            expect(sent.map(n => [n.channel, n.recipient]).sort()).toEqual([['EMAIL', s.email], ['SMS', '254711000900']]);
            for (const n of sent) expect(JSON.stringify(n.payload)).toContain('The code is not on our statement.');
            const page = (await request.get(`/api/v1/registrations/${e.registrationId}`).set(s.headers)).body.registration;
            expect(page).toMatchObject({ status: 'UNPAID', paymentReport: { status: 'REJECTED', reason: 'The code is not on our statement' } });
            expect(await only()).toMatchObject({ status: 'REJECTED', paymentId: null });
            expect((await decide(id, 'reject', { reason: 'Once more' })).body.error.code).toBe('ALREADY_DECIDED');
            expect(await prisma.notification.count()).toBe(2);
            expect((await report(e, { mpesaCode: 'TLS4ABC125' }, s)).status).toBe(201);
        });

        it('reaches a donor without an account by email, and the phone that paid when there is nothing else', async () => {
            await prisma.notification.deleteMany({});
            await decide(await send(await donation(), {}, null), 'reject', { reason: 'Not found' });
            await decide(await send(await donation({ email: null, name: null }), {}, null), 'reject', { reason: 'Not found' });
            expect((await prisma.notification.findMany({ orderBy: { createdAt: 'asc' } })).map(n => n.recipient)).toEqual(['dan@example.com', '254712345678']);
        });
    });

    describe('two admins at once', () => {
        it.each([['approve', 'approve'], ['approve', 'reject']] as const)('%s and %s: one wins, the other is told', async (a, b) => {
            const e = await entry(s);
            const id = await send(e);
            const second = (await adminWith('admin', ['money'])).headers;
            const body = (what: string) => (what === 'reject' ? { reason: 'Not found' } : {});
            const answers = await Promise.all([decide(id, a, body(a)), decide(id, b, body(b), second)]);
            const lost = answers.filter(r => r.status === 409);
            expect(lost).toHaveLength(1);
            expect(lost[0].body.error.code).toBe('ALREADY_DECIDED');
            const approved = (await only()).status === 'APPROVED';
            expect(await prisma.payment.count({ where: { status: 'PAID' } })).toBe(approved ? 1 : 0);
            expect((await prisma.registrationGroup.findUniqueOrThrow({ where: { id: e.id } })).status).toBe(approved ? 'PAID' : 'UNPAID');
        });
    });

    describe('who may', () => {
        it('needs Money: a viewer looks, an admin decides', async () => {
            const id = await send(await entry(s));
            const without = (await adminWith('admin', AREAS.filter(a => a !== 'money'))).headers;
            const viewer = (await adminWith('viewer', ['money'])).headers;
            const status = async (headers: Record<string, string>) => [
                (await request.get('/api/v1/admin/payments/reports').set(headers)).status,
                (await decide(id, 'approve', {}, headers)).status,
                (await decide(id, 'reject', { reason: 'Not found' }, headers)).status,
            ];
            expect(await status(without)).toEqual([403, 403, 403]);
            expect(await status(viewer)).toEqual([200, 403, 403]);
            expect((await request.get('/api/v1/admin/payments/reports')).status).toBe(401);
            expect((await only()).status).toBe('OPEN');
            expect((await decide(id, 'approve')).status).toBe(201);
        });
    });
});
