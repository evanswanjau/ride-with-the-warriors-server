/** The short SMS and email a cancelled rider gets. One message per phone and per email. */
import { prisma } from '../../storage/prisma.js';
import { normalizeEmail, normalizePhone } from '../../utils/identity.js';
import { EMAIL_FROM, SUPPORT_EMAIL, escapeHtml, getEmailTemplate, mailEvent } from '../emailLayout.js';
import { enqueue, serializeMail } from '../outbox.js';
import { smsService } from '../smsService.js';

const SUPPORT_PHONE = '0703 752 118';

/** "Ann", "Ann and Ben", "Ann, Ben and Cy". */
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** Queues it for riders that were just cancelled. A problem here is logged: the cancel stands. */
export async function tellCancelled(riderIds: string[]): Promise<void> {
    if (riderIds.length === 0) return;
    try {
        const riders = await prisma.registration.findMany({
            where: { id: { in: riderIds }, status: 'CANCELLED' },
            orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
            select: { id: true, eventYear: true, firstName: true, phoneNumber: true, email: true, cancelledAt: true, registrationGroup: { select: { account: { select: { phone: true, email: true } } } } },
        });
        if (riders.length === 0) return;
        const event = await mailEvent(riders[0].eventYear);
        const byPhone = new Map<string, typeof riders>();
        const byEmail = new Map<string, typeof riders>();
        const add = (to: typeof byPhone, key: string | null, r: (typeof riders)[number]) => { if (key) to.set(key, [...(to.get(key) ?? []), r]); };
        for (const r of riders) {
            // A rider with no phone or email of their own: whoever entered them.
            const own = r.phoneNumber || r.email;
            const account = r.registrationGroup?.account;
            add(byPhone, normalizePhone(own ? r.phoneNumber : account?.phone) ?? (own ? r.phoneNumber : null), r);
            add(byEmail, normalizeEmail(own ? r.email : account?.email), r);
        }
        const words = (rs: typeof riders) => {
            const names = listed(rs.map(r => r.firstName));
            return `The ${event.name} ${rs.length === 1 ? 'place' : 'places'} for ${names} ${rs.length === 1 ? 'has' : 'have'} been cancelled.`;
        };
        const key = (rs: typeof riders) => `cancelled:${rs[0].id}:${rs[0].cancelledAt?.getTime() ?? 0}`;
        for (const [phone, rs] of byPhone) {
            await smsService.sendSMS([phone], `${words(rs)} Questions? Call ${SUPPORT_PHONE}.`, { template: 'sms:cancelled', dedupeKey: `sms:${key(rs)}` });
        }
        for (const [email, rs] of byEmail) {
            const text = `${words(rs)} Questions, also about a payment? Call ${SUPPORT_PHONE} or write to ${SUPPORT_EMAIL}.`;
            await enqueue({
                channel: 'EMAIL', recipient: email, template: 'email:cancelled', dedupeKey: `email:${key(rs)}`,
                payload: serializeMail({
                    from: EMAIL_FROM, to: email, subject: `Cancelled — ${event.name}`, text,
                    html: getEmailTemplate(`<p style="margin: 0; font-size: 15px; line-height: 1.6;">${escapeHtml(text)}</p>`, 'Cancelled', escapeHtml(words(rs)), event),
                }),
            });
        }
    } catch (err) {
        console.error('[Cancel] Could not queue the message to cancelled riders:', err);
    }
}
