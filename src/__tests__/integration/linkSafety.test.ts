/**
 * Messages that carry a secret link (team invite, pay link, admin invite): nobody can read the
 * link in the admin, a sent message forgets it, and sending has sensible limits that a normal
 * captain never meets. Needs a local test database.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { enqueue, MAX_ATTEMPTS, processOutbox, registerDeliverer } from '../../services/outbox.js';
import { adult, cleanEntries, enter, login, request } from '../fixtures/entryFlows.js';
import { adminWith, removeTestAdmins } from './adminHelpers.js';

const LINK = /\/(join|pay|admin\/invite)\/[\w-]{10,}/;
const secondsAgo = (s: number) => new Date(Date.now() - s * 1000);

describe.skipIf(!process.env.DATABASE_URL)('link safety', () => {
    const delivered: string[] = [];
    beforeEach(async () => {
        await cleanEntries();
        await prisma.notification.deleteMany({});
        await removeTestAdmins();
        delivered.length = 0;
        for (const c of ['SMS', 'EMAIL'] as const) registerDeliverer(c, async n => { delivered.push(JSON.stringify(n.payload)); });
        process.env.MESSAGING_DISABLED = 'false';
        process.env.SMTP_HOST = 'localhost';
        process.env.SMS_DRIVER = 'mailpit';
    });
    afterAll(async () => {
        process.env.MESSAGING_DISABLED = 'true';
        delete process.env.SMTP_HOST;
        delete process.env.SMS_DRIVER;
        await cleanEntries();
        await prisma.notification.deleteMany({});
        await removeTestAdmins();
    });

    async function saved() {
        const s = await login();
        const res = await enter(s.headers, { circuitId: 'blitz', type: 'individual' }, [adult()]);
        return { ...s, entryId: res.body.entryId as string, send: (body: object = {}) => request.post(`/api/v1/entries/${res.body.entryId}/pay-link`).set(s.headers).send(body) };
    }
    async function captain() {
        const s = await login();
        await request.put('/api/v1/entries/draft').set(s.headers).send({ circuitId: 'blitz', type: 'team', teamName: 'Owls' });
        return {
            ...s,
            invite: (body: object) => request.post('/api/v1/entries/draft/invites').set(s.headers).send(body),
            again: (body: object = {}) => request.post('/api/v1/entries/draft/invites/send').set(s.headers).send(body),
        };
    }

    it('the link goes out, but no admin can read it and it is forgotten once sent', async () => {
        const e = await saved();
        expect((await e.send()).status).toBe(200);
        const row = await prisma.notification.findFirstOrThrow({ where: { template: 'email:pay-later' } });
        for (const role of ['viewer', 'super_admin'] as const) {
            const { headers } = await adminWith(role);
            const res = await request.get(`/api/v1/admin/notifications/${row.id}`).set(headers);
            expect(res.status).toBe(200);
            expect(JSON.stringify(res.body)).not.toMatch(LINK);
            expect(JSON.stringify(res.body)).toContain('entry is saved');
        }
        await processOutbox();
        expect(delivered.some(d => LINK.test(d))).toBe(true);
        const after = await prisma.notification.findMany();
        expect(after.every(n => n.status === 'SENT')).toBe(true);
        expect(JSON.stringify(after)).not.toMatch(LINK);
        expect(JSON.stringify(await prisma.smsLog.findMany())).not.toMatch(LINK);
    });

    it('a message that failed keeps its link, so it can be tried again', async () => {
        const e = await saved();
        await e.send();
        await prisma.notification.updateMany({ data: { status: 'FAILED', attempts: MAX_ATTEMPTS } });
        delivered.length = 0; // the login code
        const { headers } = await adminWith('admin');
        expect((await request.post('/api/v1/admin/notifications/retry-failed').set(headers)).body).toEqual({ requeued: await prisma.notification.count({ where: { template: { not: 'otp' } } }) });
        await processOutbox();
        expect(delivered.length).toBeGreaterThan(0);
        expect(delivered.every(d => LINK.test(d))).toBe(true);
    });

    it('the same pay link can be sent again after a minute, not before; copying it is never held back', async () => {
        const e = await saved();
        const first = await e.send();
        expect((await e.send({ send: false })).status).toBe(200);
        const token = (await e.send({ send: false })).body.link;
        const second = await e.send();
        expect(second.status).toBe(429);
        expect(second.body.error).toMatchObject({ code: 'SENT_JUST_NOW', details: { retryAfterSeconds: expect.any(Number) } });
        expect(second.body.error.details.retryAfterSeconds).toBeGreaterThan(50);
        // The refusal did not replace the link the person holds.
        expect((await request.get(`/api/v1/pay/${token.split('/pay/')[1]}`)).status).toBe(200);
        expect(first.status).toBe(200);
        await prisma.notification.updateMany({ data: { createdAt: secondsAgo(61) } });
        expect((await e.send()).status).toBe(200);
    });

    it('a captain may invite one member after another; only the same person twice within a minute waits', async () => {
        const c = await captain();
        const a = await c.invite({ members: [{ firstName: 'Jo', phone: '0712000091' }] });
        const b = await c.invite({ members: [{ firstName: 'Al', phone: '0712000092' }] });
        expect([a.status, b.status]).toEqual([201, 201]);
        const jo = a.body.invites[0].id;
        const again = await c.again({ inviteIds: [jo] });
        expect(again.status).toBe(429);
        await prisma.notification.updateMany({ where: { recipient: '254712000091' }, data: { createdAt: secondsAgo(61) } });
        // Both asked for: the one that may go goes, the other keeps its link.
        const both = await c.again({ inviteIds: [jo, b.body.invites[0].id] });
        expect(both.body.invites.map((i: { id: string }) => i.id)).toEqual([jo]);
    });

    it('stops at 100 link messages a day for one account, and other people are not held back', async () => {
        const c = await captain();
        await prisma.notification.createMany({
            data: Array.from({ length: 99 }, () => ({ channel: 'SMS', recipient: '254712000000', template: 'sms:team-invite', payload: {}, dedupeKey: randomUUID(), status: 'SENT', createdAt: secondsAgo(3600), meta: { accountId: c.accountId, link: randomUUID() } })),
        });
        const over = await c.invite({ members: [{ phone: '0712000093', email: 'x@example.com' }] });
        expect(over.status).toBe(429);
        expect(over.body.error.code).toBe('TOO_MANY_MESSAGES');
        expect(await prisma.teamInvite.count()).toBe(0);
        expect((await c.invite({ members: [{ phone: '0712000093' }] })).status).toBe(201);
        const other = await captain();
        expect((await other.invite({ members: [{ phone: '0712000094' }] })).status).toBe(201);
    });

    it('retry-failed leaves login codes and messages whose time has passed, and viewers cannot use it', async () => {
        const make = (template: string, expiresAt?: Date) => enqueue({ channel: 'SMS', recipient: '254712000000', template, payload: { message: 'Hi' }, expiresAt });
        const ok = await make('sms:payment-confirmed');
        await make('otp');
        const late = await make('sms:reminder_1d', secondsAgo(60));
        await prisma.notification.updateMany({ data: { status: 'FAILED', attempts: MAX_ATTEMPTS } });
        expect((await request.post('/api/v1/admin/notifications/retry-failed').set((await adminWith('viewer')).headers)).status).toBe(403);
        expect((await request.post('/api/v1/admin/notifications/retry-failed').set((await adminWith('admin')).headers)).body).toEqual({ requeued: 1 }); // not the login code, nor the late one
        await processOutbox();
        expect(delivered).toHaveLength(1);
        expect((await prisma.notification.findUniqueOrThrow({ where: { id: ok.id } })).status).toBe('SENT');
        expect(await prisma.notification.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ status: 'FAILED', attempts: MAX_ATTEMPTS });
        // Asked for by itself, it is still not sent late.
        await prisma.notification.update({ where: { id: late.id }, data: { status: 'PENDING', attempts: 0 } });
        await processOutbox();
        expect(delivered).toHaveLength(1);
        expect(await prisma.notification.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ status: 'FAILED', lastError: 'Too late to send' });
    });
});
