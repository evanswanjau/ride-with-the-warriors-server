/** What happens around one real SMS send; TextSMS itself is faked. Needs a local test database. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../storage/prisma.js';
import { processOutbox } from '../../services/outbox.js';
import { smsService } from '../../services/smsService.js';

const answer = (code: number, text: string) => vi.fn(async () => new Response(JSON.stringify({
    responses: [{ 'respose-code': code, 'response-description': text, mobile: '254700000001', messageid: 8290842 }],
})));

describe.skipIf(!process.env.DATABASE_URL)('sending an SMS', () => {
    const clean = async () => { await prisma.notification.deleteMany({}); await prisma.smsLog.deleteMany({}); };
    beforeEach(async () => {
        await clean();
        vi.stubEnv('MESSAGING_DISABLED', '');
        vi.stubEnv('SMS_DRIVER', 'textsms');
        vi.stubEnv('MESSAGING_ALLOWLIST', '0700000001');
        vi.stubEnv('TEXTSMS_API_KEY', 'test');
        vi.stubEnv('TEXTSMS_PARTNER_ID', '1');
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
    afterAll(clean);

    it('is not sent again when only our own record of it could not be saved', async () => {
        // Postgres refuses a NUL character, so the log row cannot be written.
        const fetch = answer(200, 'Success\u0000');
        vi.stubGlobal('fetch', fetch);
        await smsService.sendSMS(['0700000001'], 'Hello');
        await processOutbox();
        expect((await prisma.notification.findFirstOrThrow()).status).toBe('SENT');
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("a refused SMS says why, in the company's words", async () => {
        vi.stubGlobal('fetch', answer(1004, 'Low bulk credits'));
        await smsService.sendSMS(['0700000001'], 'Hello');
        await processOutbox();
        expect(await prisma.notification.findFirstOrThrow()).toMatchObject({ status: 'PENDING', lastError: expect.stringContaining('Low bulk credits') });
    });

    it('keeps no secret link in the SMS log', async () => {
        vi.stubGlobal('fetch', answer(200, 'Success'));
        await smsService.sendSMS(['0700000001'], 'Pay here https://example.test/pay/abcdefghijklmnop1234');
        await processOutbox();
        const log = await prisma.smsLog.findFirstOrThrow();
        expect(log.messageId).toBe('8290842');
        expect(log.message).not.toContain('abcdefghijklmnop1234');
    });
});
