/** Replies to any email reach support, or the visitor when support gets a contact message. Mail goes to a stand-in. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as { subject?: string; replyTo?: string }[]);
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async (mail: object) => { sent.push(mail); return { messageId: 'x' }; } }) } }));

import { prisma } from '../../storage/prisma.js';
import { SUPPORT_EMAIL } from '../../services/emailLayout.js';
import { sendBulkCustomEmail, sendEnquiryEmails, sendOtpEmail, sendRaffleConfirmationEmail } from '../../services/emailService.js';
import { processOutbox } from '../../services/outbox.js';

describe.skipIf(!process.env.DATABASE_URL)('replies', () => {
    beforeEach(async () => {
        sent.length = 0;
        await prisma.notification.deleteMany({});
        vi.stubEnv('MESSAGING_DISABLED', 'false');
        vi.stubEnv('SMTP_HOST', 'localhost');
    });
    afterAll(async () => {
        vi.unstubAllEnvs();
        await prisma.notification.deleteMany({});
    });

    it('go to support', async () => {
        await sendOtpEmail('a@example.com', '123456');
        await sendBulkCustomEmail([{ email: 'a@example.com', subject: 'Hello', message: 'Hi', dedupeKey: 'reply-to-bulk' }]);
        await sendRaffleConfirmationEmail({ id: 'AA001', ids: ['AA001'], firstName: 'Ada', lastName: 'Rider', email: 'a@example.com', quantity: 1, totalAmount: 1000 });
        await processOutbox();
        expect(sent).toHaveLength(3);
        expect(sent.map(m => m.replyTo)).toEqual([SUPPORT_EMAIL, SUPPORT_EMAIL, SUPPORT_EMAIL]);
    });

    it('go to the visitor when support gets their message', async () => {
        await sendEnquiryEmails({ name: 'Visitor', email: 'visitor@example.com', phone: '0711000222', subject: 'Parking', message: 'Where?' });
        await processOutbox();
        expect(sent.find(m => m.subject?.startsWith('[Enquiry]'))?.replyTo).toBe('visitor@example.com');
        expect(sent.find(m => m.subject === 'We received your message')?.replyTo).toBe(SUPPORT_EMAIL);
    });
});
