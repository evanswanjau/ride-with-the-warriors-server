/** The SMS and email a rider gets when an admin could not confirm the payment they reported. */
import type { PaymentReport } from '../../generated/client/index.js';
import { normalizeEmail, normalizePhone } from '../../utils/identity.js';
import { EMAIL_FROM, SUPPORT_EMAIL, escapeHtml, getEmailTemplate, mailEvent } from '../emailLayout.js';
import { enqueue, serializeMail } from '../outbox.js';
import { smsService } from '../smsService.js';
import { senderOf } from './sender.js';

const SUPPORT_PHONE = '0703 752 118';

/** Queues both. A problem here is logged: the decision stands, and the rider sees the reason on the page. */
export async function tellRejected(report: PaymentReport): Promise<void> {
    try {
        const [event, to] = await Promise.all([mailEvent(report.eventYear), senderOf(report)]);
        const email = normalizeEmail(to.email);
        // Someone who left no contact details: the phone that paid.
        const phone = normalizePhone(to.phone) ?? to.phone ?? (email ? null : report.phone);
        const hi = to.name ? `Hi ${to.name.split(/\s+/)[0]}, we` : 'We';
        const reason = /[.!?]$/.test(report.reason ?? '') ? report.reason : `${report.reason}.`;
        const text = `${hi} could not confirm your M-Pesa payment ${report.mpesaCode} for ${event.name}. ${reason}`;
        const key = `payment-report-rejected:${report.id}`;
        if (phone) await smsService.sendSMS([phone], `${text} Questions? Call ${SUPPORT_PHONE}.`, { template: 'sms:payment-report-rejected', dedupeKey: `sms:${key}` });
        if (email) {
            const all = `${text} You can send the details again from the payment page. Questions? Call ${SUPPORT_PHONE} or write to ${SUPPORT_EMAIL}.`;
            await enqueue({
                channel: 'EMAIL', recipient: email, template: 'email:payment-report-rejected', dedupeKey: `email:${key}`,
                payload: serializeMail({
                    from: EMAIL_FROM, to: email, subject: `We could not confirm your payment — ${event.name}`, text: all,
                    html: getEmailTemplate(`<p style="margin: 0; font-size: 15px; line-height: 1.6;">${escapeHtml(all)}</p>`, 'Payment not confirmed', escapeHtml(text), event),
                }),
            });
        }
    } catch (err) {
        console.error('[Payment reports] Could not queue the message about a rejected report:', err);
    }
}
