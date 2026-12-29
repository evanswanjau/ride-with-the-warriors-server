/**
 * Admin passwords, downloads, login limits, login-code guesses, what the server's log says, unpaid
 * raffle tickets, referral codes and the waiting list. Needs a local test database.
 */
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { settlePayment } from '../../services/payments.js';
import { keepLogPrivate, privateText } from '../../utils/logPrivacy.js';
import { csvCell } from '../../utils/csv.js';
import { cleanEntries, login, request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const settle = () => new Promise(r => setTimeout(r, 150));

describe.skipIf(!process.env.DATABASE_URL)('safety', () => {
    const clean = async () => {
        await cleanEntries();
        await prisma.notification.deleteMany({});
        await prisma.adminInvite.deleteMany({});
        await prisma.adminAuditLog.deleteMany({});
        await prisma.raffleTicket.deleteMany({});
        await prisma.referral.deleteMany({});
        await removeTestAdmins();
    };
    beforeEach(clean);
    afterAll(clean);
    afterEach(() => { delete process.env.RATE_LIMITS_FORCE; });

    describe('admin passwords', () => {
        const signIn = (email: string, password: string) => request.post('/api/v1/admin/auth/login').send({ email, password });
        const linkFor = async (email: string) => {
            const mail = await prisma.notification.findFirst({ where: { recipient: email, template: 'email:admin-reset' }, orderBy: { createdAt: 'desc' } });
            return mail && JSON.stringify(mail.payload).match(/\/admin\/invite\/([\w-]+)/)?.[1];
        };

        it('a forgotten password: the emailed link sets a new one, works once, and ends every open session', async () => {
            const { admin, headers } = await adminWith('super_admin');
            const asked = await request.post('/api/v1/admin/auth/forgot').send({ email: admin.email.toUpperCase() });
            expect(asked.status).toBe(200);
            const token = (await linkFor(admin.email))!;
            expect((await request.get(`/api/v1/admin/auth/invite/${token}`)).body.invite).toMatchObject({ email: admin.email, reset: true });
            // It is not somebody new waiting to join.
            expect((await request.get('/api/v1/admin/admins').set(headers)).body.invites).toEqual([]);

            const set = (password: string) => request.post(`/api/v1/admin/auth/invite/${token}`).send({ password });
            expect((await set('short')).status).toBe(400);
            const done = await set('A-new-password-1');
            expect(done.body.admin).toMatchObject({ id: admin.id, role: 'super_admin' });
            expect((await request.get('/api/v1/admin/auth/me').set(headers)).status).toBe(401);
            expect((await signIn(admin.email, 'A-new-password-1')).status).toBe(200);
            expect((await set('Another-password-2')).status).toBe(410);
        });

        it('says the same for an unknown email, and sends nothing to it or to a disabled admin', async () => {
            const { admin } = await adminWith('admin');
            await prisma.admin.update({ where: { id: admin.id }, data: { disabledAt: new Date() } });
            const known = await request.post('/api/v1/admin/auth/forgot').send({ email: admin.email });
            const unknown = await request.post('/api/v1/admin/auth/forgot').send({ email: 'nobody@example.com' });
            expect(known.body).toEqual(unknown.body);
            expect(await prisma.notification.count()).toBe(0);
        });

        it('a link asked for before the admin was disabled does not work', async () => {
            const { admin } = await adminWith('admin');
            await request.post('/api/v1/admin/auth/forgot').send({ email: admin.email });
            await prisma.admin.update({ where: { id: admin.id }, data: { disabledAt: new Date() } });
            expect((await request.post(`/api/v1/admin/auth/invite/${await linkFor(admin.email)}`).send({ password: 'A-new-password-1' })).status).toBe(410);
        });

        it('a super admin can send another admin the link', async () => {
            const { headers } = await adminWith('super_admin');
            const { admin, headers: theirs } = await adminWith('admin');
            expect((await request.post(`/api/v1/admin/admins/${admin.id}/reset-link`).set(theirs)).status).toBe(403);
            expect((await request.post(`/api/v1/admin/admins/${admin.id}/reset-link`).set(headers)).status).toBe(200);
            expect(await linkFor(admin.email)).toBeTruthy();
        });

        it('an admin changes their own password: the old one is asked, other sessions end, this one stays', async () => {
            const { admin, headers } = await adminWith('viewer');
            await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await bcrypt.hash('Old-password-1', 4) } });
            const other = (await signIn(admin.email, 'Old-password-1')).body.token;
            const change = (current: string, password = 'New-password-1') => request.post('/api/v1/admin/auth/password').set(headers).send({ current, password });
            expect((await change('wrong')).status).toBe(400);
            expect((await change('Old-password-1', 'short')).status).toBe(400);
            expect((await change('Old-password-1')).status).toBe(200);
            expect((await request.get('/api/v1/admin/auth/me').set(headers)).status).toBe(200);
            expect((await request.get('/api/v1/admin/auth/me').set({ Authorization: `Bearer ${other}` })).status).toBe(401);
            expect((await signIn(admin.email, 'New-password-1')).status).toBe(200);
        });
    });

    describe('downloads', () => {
        it('a viewer cannot download people; an admin can, and it is written down', async () => {
            const { headers: viewer } = await adminWith('viewer');
            const { admin, headers } = await adminWith('admin');
            for (const file of ['exports/registrations.csv', 'exports/waitlist.csv', 'referrals/export']) {
                expect((await request.get(`/api/v1/admin/${file}`).set(viewer)).status).toBe(403);
            }
            expect((await request.get('/api/v1/admin/exports/registrations.csv?year=2026&search=ann').set(headers)).status).toBe(200);
            expect((await request.get('/api/v1/admin/referrals/export').set(headers)).status).toBe(200);
            await settle();
            const log = await prisma.adminAuditLog.findMany({ orderBy: { createdAt: 'asc' } });
            expect(log.map(l => [l.adminEmail, l.action])).toEqual([
                [admin.email, 'GET /api/v1/admin/exports/registrations.csv'], [admin.email, 'GET /api/v1/admin/referrals/export'],
            ]);
            expect(log[0].details).toEqual({ year: '2026', search: 'ann' });
        });

        it('times are Kenyan', () => {
            expect(csvCell(new Date('2027-07-03T21:30:05Z'))).toBe('"2027-07-04 00:30:05"');
        });
    });

    describe('login limits', () => {
        it('30 people at one office can log in', async () => {
            process.env.RATE_LIMITS_FORCE = 'true';
            for (let i = 0; i < 30; i++) {
                const email = `${randomUUID()}@example.com`;
                const start = await request.post('/api/v1/auth/start').send({ identifier: email, firstName: 'A', lastName: 'B' });
                expect(start.status).toBe(200);
                expect((await request.post('/api/v1/auth/verify').send({ identifier: email, code: start.body.devCode })).status).toBe(200);
            }
        });

        it('one person gets three codes in ten minutes, and is told how long to wait for the next', async () => {
            const start = () => request.post('/api/v1/auth/start').send({ identifier: 'again@example.com', firstName: 'A' });
            for (let i = 0; i < 3; i++) expect((await start()).status).toBe(200);
            const blocked = (await start()).body.error;
            expect(blocked.code).toBe('TOO_MANY_CODES');
            expect(blocked.details.retryAfterSeconds).toBeGreaterThan(0);
        });

        it('20 guesses at the same moment count as 20', async () => {
            const start = await request.post('/api/v1/auth/start').send({ identifier: 'guess@example.com', firstName: 'A' });
            const wrong = start.body.devCode === '000000' ? '111111' : '000000';
            const answers = await Promise.all(Array.from({ length: 20 }, () => request.post('/api/v1/auth/verify').send({ identifier: 'guess@example.com', code: wrong })));
            expect(answers.filter(a => a.body.error.code === 'INVALID_CODE')).toHaveLength(5);
            expect(answers.filter(a => a.body.error.code === 'TOO_MANY_ATTEMPTS')).toHaveLength(15);
        });
    });

    describe("the server's log", () => {
        it('hides most of every phone number and email', () => {
            expect(privateText('to 254712345678, +254712345678, 0712345678 and jane.doe@example.com')).toBe('to ***678, ***678, ***678 and j***@example.com');
            // Not ids, amounts or times.
            const id = '3f0712345678-0712-4712-8712-254712345678';
            expect(privateText(`payment ${id} 1712345678901 KES 9000`)).toBe(`payment ${id} 1712345678901 KES 9000`);
        });

        it('covers whatever is written: text, errors and objects', () => {
            const lines: string[] = [];
            const write = (...args: unknown[]) => { lines.push(args.join(' ')); };
            const fake = { log: write, info: write, warn: write, error: write };
            keepLogPrivate(fake);
            fake.error('Provider said no', new Error('550 jane@example.com refused'), { to: '254712345678' });
            expect(lines[0]).toContain('Provider said no');
            expect(lines[0]).toContain('j***@example.com');
            expect(lines[0]).not.toMatch(/jane@|712345678/);
        });
    });

    describe('raffle buyers', () => {
        const buy = (headers: Record<string, string>, body: object = {}) => request.post('/api/v1/raffle').set(headers).send({ firstName: 'Jane', lastName: 'B', phoneNumber: '0712345678', idNumber: '1', quantity: 20, ...body });

        it('can remove tickets they have not paid for, and buy again; never someone else\'s or paid ones', async () => {
            const s = await login();
            const other = await login();
            const { ticketIds } = (await buy(s.headers)).body;
            await buy(other.headers, { quantity: 1 });
            await prisma.raffleTicket.update({ where: { id: ticketIds[0] }, data: { status: 'PAID' } });
            const res = await request.delete('/api/v1/raffle/unpaid').set(s.headers);
            expect(res.body).toEqual({ removed: 19 });
            expect(await prisma.raffleTicket.count()).toBe(2);
            expect((await buy(s.headers, { quantity: 2 })).status).toBe(201);
        });

        it('not while a payment for them is on its way; money that comes later is not lost', async () => {
            const s = await login();
            const { ticketIds } = (await buy(s.headers, { quantity: 2 })).body;
            const ref = randomUUID();
            await prisma.payment.create({ data: { purpose: 'RAFFLE', raffleTicketIds: ticketIds, checkoutRequestId: ref, amount: 2000, phone: '254712345678', status: 'PENDING' } });
            const busy = await request.delete('/api/v1/raffle/unpaid').set(s.headers);
            expect(busy.status).toBe(409);
            expect(busy.body.error.code).toBe('PAYMENT_IN_PROGRESS');
            await prisma.payment.updateMany({ data: { status: 'FAILED' } });
            expect((await request.delete('/api/v1/raffle/unpaid').set(s.headers)).body).toEqual({ removed: 2 });
            await settlePayment({ ref, success: true, receipt: 'LATE123' });
            expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ status: 'PAID', problem: 'NO_ITEM' });
        });

        it('only an active code is kept on a ticket', async () => {
            await prisma.referral.createMany({ data: [{ code: 'GOOD', influencerName: 'G' }, { code: 'OLD', influencerName: 'O', isActive: false }] });
            for (const [referralCode, kept] of [['good ', 'GOOD'], ['OLD', null], ['MADEUP', null], [{ x: 1 }, null]] as const) {
                const s = await login();
                const { ticketIds } = (await buy(s.headers, { quantity: 1, referralCode })).body;
                expect((await prisma.raffleTicket.findUniqueOrThrow({ where: { id: ticketIds[0] } })).referralCode).toBe(kept);
            }
        });

        it('one visitor cannot push up the clicks of a code', async () => {
            process.env.RATE_LIMITS_FORCE = 'true';
            await prisma.referral.create({ data: { code: 'CLICK', influencerName: 'C' } });
            const click = (ip: string) => request.post('/api/v1/referrals/click').set('X-Forwarded-For', ip).send({ code: 'click' });
            for (let i = 0; i < 30; i++) expect((await click('203.0.113.77')).status).toBe(200);
            await click('203.0.113.78');
            expect((await prisma.referral.findUniqueOrThrow({ where: { code: 'CLICK' } })).clicks).toBe(11);
            expect((await request.post('/api/v1/referrals/click').send({ code: 5 })).status).toBe(400);
        });
    });

    it('an unpaid rider is never sent "confirmed"', async () => {
        const { headers } = await adminWith('admin');
        const id = randomUUID();
        await prisma.registration.create({ data: { id, eventYear: 2026, circuitId: 'recon', type: 'individual', status: 'UNPAID', firstName: 'Not', lastName: 'Paid', email: 'np@example.com', totalAmount: 0 } });
        expect((await request.post(`/api/v1/admin/email/send-confirmation/${id}`).set(headers)).status).toBe(404);
        const resend = await request.post(`/api/v1/admin/email/resend/${id}`).set(headers);
        expect(resend.status).toBe(409);
        expect(await prisma.notification.count()).toBe(0);
    });

    it('the waiting list is shown in order, with who to contact, and can be downloaded', async () => {
        const { headers } = await adminWith('admin');
        for (const [i, name] of ['First', 'Second', 'Third'].entries()) {
            const s = await login();
            await prisma.account.update({ where: { id: s.accountId }, data: { firstName: name } });
            const entry = await prisma.registrationGroup.create({ data: { id: randomUUID(), eventYear: 2026, circuitId: 'recon', type: 'individual', status: 'UNPAID', totalAmount: 0, accountId: s.accountId } });
            await prisma.waitlistEntry.create({ data: { eventYear: 2026, entryId: entry.id, accountId: s.accountId, riders: i + 1, createdAt: new Date(Date.now() + i * 1000) } });
        }
        const page = await request.get('/api/v1/admin/waitlist?year=2026&limit=2').set(headers);
        expect(page.body).toMatchObject({ year: 2026, riders: 6, pagination: { total: 3, pages: 2 } });
        expect(page.body.entries.map((e: { position: number; contact: { firstName: string } }) => [e.position, e.contact.firstName])).toEqual([[1, 'First'], [2, 'Second']]);
        expect((await request.get('/api/v1/admin/waitlist?year=2026&limit=2&page=2').set(headers)).body.entries[0]).toMatchObject({ position: 3, contact: { firstName: 'Third' } });
        const csv = await request.get('/api/v1/admin/exports/waitlist.csv?year=2026').set(headers);
        expect(csv.text.split('\r\n').filter(Boolean)).toHaveLength(4);
    });
});
