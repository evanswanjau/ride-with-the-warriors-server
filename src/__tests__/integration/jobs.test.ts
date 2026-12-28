/** The timed jobs of the server itself (services/jobs.ts), and the database's own lock. */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { prisma } from '../../storage/prisma.js';
import { smsService } from '../../services/smsService.js';
import { runDailyJobs, runMinuteJobs } from '../../services/jobs.js';
import { syncRiderModel } from '../../services/backfills/riderModel.js';
import { cleanEntries } from '../fixtures/entryFlows.js';

describe.skipIf(!process.env.DATABASE_URL)('timed jobs', () => {
    beforeEach(cleanEntries);
    afterAll(cleanEntries);

    it('finish a paid entry that was left unpaid', async () => {
        const id = randomUUID();
        await prisma.registration.create({ data: { id, eventYear: 2026, circuitId: 'recon', type: 'individual', status: 'UNPAID', firstName: 'Half', lastName: 'Done', category: 'Individual', totalAmount: 2000, position: 0, dob: '1990-01-01', gender: 'male' } });
        await syncRiderModel([id]);
        const before = new Date(Date.now() - 5 * 60_000);
        await prisma.payment.create({ data: { purpose: 'REGISTRATION', registrationId: id, amount: 2000, status: 'PAID', createdAt: before } });
        await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = ${before}`;

        await runMinuteJobs();

        const rider = await prisma.registration.findUniqueOrThrow({ where: { id } });
        expect(rider.status).toBe('PAID');
        expect(rider.bibNumber).toMatch(/^2\d{3}$/);
    });

    it('remove old login codes', async () => {
        const old = new Date(Date.now() - 3 * 86_400_000);
        await prisma.otpCode.create({ data: { channel: 'EMAIL', destination: 'old@example.com', purpose: 'LOGIN', codeHash: 'x', expiresAt: old } });
        await runDailyJobs();
        expect(await prisma.otpCode.count()).toBe(0);
    });

    it('check the SMS credit every night, so the organisers hear when it is low', async () => {
        const check = vi.spyOn(smsService, 'checkCredit').mockResolvedValue(42);
        expect(await runDailyJobs()).toMatchObject({ smsCredit: 42 });
        check.mockRejectedValue(new Error('no answer'));
        expect(await runDailyJobs()).toMatchObject({ smsCredit: null });
        check.mockRestore();
    });

    it('every table is closed to anyone but the server', async () => {
        const open = await prisma.$queryRaw<{ relname: string }[]>`
            SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`;
        expect(open.map(t => t.relname)).toEqual([]);
    });

    it('a payment keeps its event year when its item is gone', async () => {
        const donation = await prisma.donation.create({ data: { amount: 500, eventYear: 2026 } });
        const p = await prisma.payment.create({ data: { purpose: 'DONATION', donationId: donation.id, amount: 500 } });
        await prisma.donation.delete({ where: { id: donation.id } });
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: p.id } })).eventYear).toBe(2026);
        await prisma.payment.delete({ where: { id: p.id } });
    });
});
