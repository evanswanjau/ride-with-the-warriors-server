/**
 * Messages about an entry that carry a link: a team invite and the pay-later link. Every one is
 * queued in the outbox (services/outbox.ts), so the messaging lock and MESSAGING_ALLOWLIST apply
 * and nothing is sent inside the request. The dedupe key names the send, so a retried request
 * queues each message once.
 */
import { createHash, randomBytes } from 'crypto';
import { prisma } from '../../storage/prisma.js';
import { enqueue, serializeMail } from '../outbox.js';
import { DraftError } from './draftError.js';
import { smsService } from '../smsService.js';
import { EMAIL_FROM, WEBSITE_URL, escapeHtml, getEmailTemplate, renderButton } from '../emailLayout.js';

/** A link token (shown once, in the message) and the hash that is stored. */
export function newToken(bytes = 16): { token: string; hash: string } {
    const token = randomBytes(bytes).toString('base64url');
    return { token, hash: hashToken(token) };
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Website pages the links open (built by the registration screens). */
export const inviteLink = (token: string) => `${WEBSITE_URL}/join/${token}`;
export const payLink = (token: string) => `${WEBSITE_URL}/pay/${token}`;

/** One link is sent again after a minute at the earliest: the message before is still on its way. */
const RESEND_AFTER_MS = 60_000;
/** SMS and emails with a link one account can cause in a day. A full team is about 24. */
const MOST_A_DAY = 100;

/**
 * Which of these links (`linkKey`) the account may send now: not the ones sent within the last
 * minute. Refuses (429) when that leaves none, or when the day's messages are used up.
 */
export async function sendableLinks<T extends { linkKey: string; messages: number }>(accountId: string, wanted: T[], now = new Date()): Promise<T[]> {
    if (wanted.length === 0) return [];
    const rows = await prisma.notification.findMany({
        where: { createdAt: { gt: new Date(now.getTime() - 24 * 3600_000) }, meta: { path: ['accountId'], equals: accountId } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, meta: true },
    });
    const lastSent = new Map(rows.map(r => [(r.meta as { link?: string }).link, r.createdAt.getTime()]));
    const wait = (w: T) => (lastSent.get(w.linkKey) ?? 0) + RESEND_AFTER_MS - now.getTime();
    const ready = wanted.filter(w => wait(w) <= 0);
    if (ready.length === 0) {
        throw new DraftError(429, 'SENT_JUST_NOW', 'This was sent less than a minute ago. Give it a moment to arrive.', { retryAfterSeconds: Math.ceil(Math.min(...wanted.map(wait)) / 1000) });
    }
    if (rows.length + ready.reduce((sum, w) => sum + w.messages, 0) > MOST_A_DAY) {
        throw new DraftError(429, 'TOO_MANY_MESSAGES', 'You have sent many links today. Copy the link and share it yourself, or try again tomorrow.');
    }
    return ready;
}

/** How many messages a person gets: one by SMS, one by email. */
export const messagesTo = (p: { phone?: string | null; email?: string | null }) => (p.phone ? 1 : 0) + (p.email ? 1 : 0);

type LinkMessage = {
    /** Who asked for it, and which link it is (sendableLinks). */
    accountId: string;
    linkKey: string;
    phone?: string | null;
    email?: string | null;
    sms: string;
    subject: string;
    heading: string;
    body: string;
    link: string;
    button: string;
    /** Outbox template, e.g. "team-invite"; the channel is prefixed. */
    template: string;
    dedupeKey: string;
};

/** Queues the message by SMS and email, to whichever the person has. Returns the channels used. */
export async function queueLinkMessage(m: LinkMessage): Promise<('SMS' | 'EMAIL')[]> {
    const used: ('SMS' | 'EMAIL')[] = [];
    const meta = { accountId: m.accountId, link: m.linkKey };
    if (m.phone) {
        await smsService.sendSMS([m.phone], `${m.sms} ${m.link}`, { template: `sms:${m.template}`, dedupeKey: `sms:${m.dedupeKey}`, meta });
        used.push('SMS');
    }
    if (m.email) {
        const content = `<p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6;">${escapeHtml(m.body)}</p>${renderButton(m.link, m.button)}`;
        await enqueue({
            channel: 'EMAIL', recipient: m.email, template: `email:${m.template}`, dedupeKey: `email:${m.dedupeKey}`, meta,
            payload: serializeMail({ from: EMAIL_FROM, to: m.email, subject: m.subject, text: `${m.body}\n\n${m.link}`, html: getEmailTemplate(content, m.heading, m.heading) }),
        });
        used.push('EMAIL');
    }
    return used;
}
