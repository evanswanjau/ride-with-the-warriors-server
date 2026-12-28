/**
 * Limits belong to the person, not to the internet address (middleware/rateLimit.ts and
 * services/otpService.ts), and what happens when an SMS is refused (services/smsAlerts.ts).
 * The TextSMS calls are stubbed; nothing is sent.
 *
 * Needs DATABASE_URL (npm run test:db). Skipped otherwise.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import supertest from 'supertest';
import { randomInt } from 'crypto';

import app from '../../index.js';
import { prisma } from '../../storage/prisma.js';
import { createSession } from '../../services/accountService.js';
import { issueOtp, verifyOtp, MAX_SENDS_PER_ADDRESS, MAX_SENDS_PER_HOUR } from '../../services/otpService.js';
import { processOutbox, registerDeliverer } from '../../services/outbox.js';
import { beginAttempt } from '../../services/payments.js';
import { smsService } from '../../services/smsService.js';

const request = supertest(app);
const hasDb = !!process.env.DATABASE_URL;
const newPhone = () => `2547${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
const from = (ip: string) => ({ 'X-Forwarded-For': ip });
const start = (identifier: string, ip: string) => request.post('/api/v1/auth/start').set(from(ip)).send({ identifier, firstName: 'Test' });

async function login() {
    const account = await prisma.account.create({ data: { firstName: 'Lim', lastName: 'It', phone: newPhone() } });
    const { token } = await createSession(account.id);
    return { Authorization: `Bearer ${token}` };
}

describe.skipIf(!hasDb)('Limits per person', () => {
    beforeEach(async () => {
        await prisma.otpCode.deleteMany({});
        process.env.RATE_LIMITS_FORCE = 'true';
    });
    afterEach(() => { delete process.env.RATE_LIMITS_FORCE; });

    it('25 riders on one connection can all get a login code', async () => {
        for (let i = 0; i < 25; i++) expect((await start(newPhone(), '203.0.113.1')).status).toBe(200);
    });

    it('one phone gets 3 codes in 10 minutes, from any connection, and is told when to try again', async () => {
        const phone = newPhone();
        for (let i = 0; i < 3; i++) expect((await start(phone, `203.0.113.${10 + i}`)).status).toBe(200);
        const blocked = await start(phone, '203.0.113.20');
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.code).toBe('TOO_MANY_CODES');
        expect(blocked.body.error.message).toMatch(/Please try again in 10 minutes, or log in with your email address instead\.$/);
        expect(blocked.body.error.details.retryAfterSeconds).toBeGreaterThan(590);
        expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(590);
    });

    it('codes asked for at the same moment cannot pass the limit', async () => {
        const phone = newPhone();
        const results = await Promise.allSettled(Array.from({ length: 8 }, () => issueOtp({ kind: 'phone', value: phone }, 'LOGIN')));
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(3);
    });

    it(`one phone gets ${MAX_SENDS_PER_HOUR} codes an hour`, async () => {
        const phone = newPhone();
        const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
        await prisma.otpCode.createMany({
            data: Array.from({ length: MAX_SENDS_PER_HOUR }, (_, i) => ({ channel: 'SMS', destination: phone, purpose: 'LOGIN', codeHash: 'x', expiresAt: at(10), createdAt: at(50 - i * 4) })),
        });
        const blocked = await start(phone, '203.0.113.30');
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.message).toContain('in 10 minutes');
    });

    it('one connection cannot use up the SMS credit on many numbers; email and other connections still work', async () => {
        const ip = '203.0.113.40';
        expect((await start(newPhone(), ip)).status).toBe(200);
        const { context } = await prisma.otpCode.findFirstOrThrow();
        expect(JSON.stringify(context)).not.toContain(ip);
        await prisma.otpCode.createMany({
            data: Array.from({ length: MAX_SENDS_PER_ADDRESS.SMS - 1 }, () => ({ channel: 'SMS', destination: newPhone(), purpose: 'SIGNUP', codeHash: 'x', expiresAt: new Date(), context: context as object })),
        });
        const blocked = await start(newPhone(), ip);
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.message).toContain('your internet connection');
        expect((await start('limits@example.com', ip)).status).toBe(200);
        expect((await start(newPhone(), '203.0.113.41')).status).toBe(200);
    });

    it('guesses sent at the same moment get 5 tries, not more', async () => {
        const id = { kind: 'phone' as const, value: newPhone() };
        const { devCode } = await issueOtp(id, 'LOGIN');
        const wrong = devCode === '000000' ? '111111' : '000000';
        const errors = await Promise.all(Array.from({ length: 12 }, () => verifyOtp(id, wrong).then(() => 'ok', e => e.code)));
        expect(errors.filter(c => c === 'INVALID_CODE')).toHaveLength(5);
        expect(errors.filter(c => c === 'TOO_MANY_ATTEMPTS')).toHaveLength(7);
        await expect(verifyOtp(id, devCode!)).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS' });
    });

    it('the raffle limit is per account: one rider is stopped, the next on the same connection is not', async () => {
        const ip = from('203.0.113.60');
        const [a, b] = [await login(), await login()];
        const buy = (auth: object) => request.post('/api/v1/raffle').set({ ...ip, ...auth }).send({});
        for (let i = 0; i < 5; i++) expect((await buy(a)).status).not.toBe(429);
        const blocked = await buy(a);
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.message).toBe('Too many raffle purchases. Please try again in a minute.');
        expect(blocked.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(60);
        expect((await buy(b)).status).not.toBe(429);
    });

    it('70 price checks and 70 invite views from one connection are fine', async () => {
        const ip = from('203.0.113.70');
        for (let i = 0; i < 70; i++) {
            expect((await request.post('/api/v1/registrations/quote').set(ip).send({})).status).not.toBe(429);
            expect((await request.get('/api/v1/invites/none').set(ip)).status).not.toBe(429);
        }
    });

    it('prompts without a login are limited per phone, however the number is written', async () => {
        const pay = (phoneNumber: string) => request.post('/api/v1/pay/none/stk-push').set(from('203.0.113.80')).send({ phoneNumber });
        for (let i = 0; i < 10; i++) expect((await pay(i % 2 ? '0711000999' : '+254 711 000 999')).status).toBe(404);
        expect((await pay('254711000999')).status).toBe(429);
        expect((await pay('0711000998')).status).toBe(404);
    });

    it('asking again while a prompt is out does not use up the phone\'s prompts', async () => {
        const ip = from('203.0.113.81');
        const phoneNumber = '0711000997';
        const { body } = await request.post('/api/v1/donations').set(ip).send({ name: 'Lim It', email: 'limit@example.com', phone: phoneNumber, amount: 100 });
        await beginAttempt({ purpose: 'DONATION', donationId: body.donationId }, 'limits-prompt-1', 100, '254711000997');
        for (let i = 0; i < 15; i++) {
            const res = await request.post('/api/v1/donations/pay/stk-push').set(ip).set('X-Donation-Token', body.donationToken).send({ donationId: body.donationId, phoneNumber });
            expect(res.status).toBe(409);
            expect(res.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(90);
        }
    });
});

describe.skipIf(!hasDb)('When SMS fails', () => {
    const PHONE = '254711000777';
    const emails: { recipient: string; payload: any }[] = [];
    let reply: object = {};
    const ENV = {
        MESSAGING_DISABLED: 'false', MESSAGING_ALLOWLIST: `${PHONE},organiser@example.com`, OTP_DEV_ECHO: 'false',
        TEXTSMS_API_KEY: 'test', TEXTSMS_PARTNER_ID: 'test', ALERT_EMAIL: 'organiser@example.com', CRON_SECRET: 'limits-secret',
    };
    const refused = (code: number, why: string) => ({ responses: [{ 'response-code': code, 'response-description': why, mobile: PHONE }] });

    beforeEach(async () => {
        await prisma.otpCode.deleteMany({});
        await prisma.notification.deleteMany({});
        emails.length = 0;
        for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
        vi.stubEnv('SMS_DRIVER', 'textsms');
        registerDeliverer('EMAIL', async (n) => { emails.push(n); });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply))));
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    it('the rider is told to use email, and the organisers get one alert', async () => {
        reply = refused(1004, 'Low bulk credits');
        for (let i = 0; i < 2; i++) {
            const res = await start(PHONE, '203.0.113.90');
            expect(res.status).toBe(502);
            expect(res.body.error).toEqual({ code: 'SEND_FAILED', message: 'We could not text your code right now. Please log in with your email address instead, or call 0703 752 118.' });
        }
        expect(emails).toHaveLength(1);
        expect(emails[0].recipient).toBe('organiser@example.com');
        expect(emails[0].payload.text).toContain('Low bulk credits (code 1004)');
    });

    it('a wrong number is not an alert', async () => {
        reply = refused(1003, 'Invalid mobile number');
        expect((await start(PHONE, '203.0.113.91')).status).toBe(502);
        expect(emails).toHaveLength(0);
    });

    it('a refused confirmation is retried by the every-minute job and sent once', async () => {
        reply = refused(1004, 'Low bulk credits');
        await smsService.sendSMS([PHONE], 'Paid', { template: 'sms:test', dedupeKey: 'sms:test:limits' });
        expect(await processOutbox()).toMatchObject({ retried: 1 });

        reply = refused(200, 'Success');
        await prisma.notification.updateMany({ where: { template: 'sms:test' }, data: { nextAttemptAt: new Date() } });
        const tick = () => request.get('/api/cron/notifications').set('Authorization', 'Bearer limits-secret');
        expect((await tick()).body).toMatchObject({ sent: 1 });
        expect((await tick()).body).toMatchObject({ sent: 0, claimed: 0 });
        expect(await prisma.notification.findFirstOrThrow({ where: { template: 'sms:test' } })).toMatchObject({ status: 'SENT', attempts: 2 });
        expect((await request.get('/api/cron/notifications')).status).toBe(401);
    });

    it('warns once a day when the credit is low, and not when it is fine or unknown', async () => {
        reply = { 'response-code': 200, credit: '1,200.50' };
        expect(await smsService.checkCredit()).toBe(1200.5);
        reply = { error: 'unknown' };
        expect(await smsService.checkCredit()).toBeNull();
        expect(emails).toHaveLength(0);
        reply = { 'response-code': 200, credit: '42' };
        await smsService.checkCredit();
        await smsService.checkCredit();
        expect(emails).toHaveLength(1);
        expect(emails[0].payload.subject).toBe('RWTW: SMS credit is low (42)');
    });
});
