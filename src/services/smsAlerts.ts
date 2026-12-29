/**
 * Tells the organisers by email when SMS stops working, the credit runs low, or an announcement
 * is due but cannot go, at ALERT_EMAIL (comma-separated; SUPPORT_EMAIL when empty). By email
 * only: an SMS about SMS failing would not arrive.
 */
import { messagingDisabled } from '../utils/messaging.js';
import type { AnnouncementKind } from './announcementTexts.js';
import { sendAlertEmail } from './emailService.js';
import { queuedKeys, sendRightAway } from './outbox.js';

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_LOW_CREDIT = 500;

/** The last alert that had no address to go to: said once, not every minute. */
let saidNoAddress = '';

async function alertOrganisers(key: string, subject: string, message: string) {
    const emails = (process.env.ALERT_EMAIL || process.env.SUPPORT_EMAIL || '').split(',').map(e => e.trim()).filter(Boolean);
    if (emails.length === 0) {
        if (saidNoAddress !== key) console.warn(`[Alert] No ALERT_EMAIL or SUPPORT_EMAIL; not sent: ${subject}`);
        saidNoAddress = key;
        return;
    }
    const keyFor = (email: string) => `alert:${key}:${email}`;
    // The key is unique in the outbox, so each alert goes out once however often this is called.
    const queued = await queuedKeys(emails.map(keyFor));
    await sendRightAway(async () => {
        for (const email of emails) if (!queued.has(keyFor(email))) await sendAlertEmail(email, subject, message, keyFor(email));
    }, { budgetMs: 5_000 });
}

/** An SMS was refused by the provider. At most one email per 6 hours. Never throws. */
export async function alertSmsFailing(reason: string, now = new Date()) {
    try {
        await alertOrganisers(
            `sms-failing:${Math.floor(now.getTime() / (6 * HOUR_MS))}`,
            'RWTW: text messages are not being sent',
            `TextSMS did not accept a text message.\nReason: ${reason}\n\n`
            + 'Riders who log in by phone may not get their code. They are told to log in with their email address instead.\n\n'
            + 'What to do: check the SMS credit in the admin site (Messages) and top it up if it is low. If there is credit, contact TextSMS.\n\n'
            + 'You get this email at most once every 6 hours while the problem lasts.',
        );
    } catch (err) {
        console.error('[SMS Alert] Could not send the alert:', err instanceof Error ? err.message : err);
    }
}

/**
 * Emails the organisers once a day while the credit is under SMS_LOW_CREDIT (default 500).
 * `balance` is the provider's answer, { credit: "123.45", … }. Returns the credit, or null
 * when the answer has none. Never throws.
 */
export async function warnIfLowCredit(balance: unknown, now = new Date()): Promise<number | null> {
    const raw = (balance as { credit?: unknown } | null)?.credit;
    const credit = raw === undefined || raw === null || raw === '' ? NaN : Number(String(raw).replace(/,/g, ''));
    if (!Number.isFinite(credit)) return null;
    const low = Number(process.env.SMS_LOW_CREDIT) || DEFAULT_LOW_CREDIT;
    if (credit < low) {
        try {
            await alertOrganisers(
                `sms-low-credit:${now.toISOString().slice(0, 10)}`,
                `RWTW: SMS credit is low (${credit})`,
                `The TextSMS credit is ${credit}. This warning is sent below ${low}.\n\nTop it up from the admin site: Messages, Top Up Credits. When it runs out, riders cannot get login codes by phone.`,
            );
        } catch (err) {
            console.error('[SMS Alert] Could not send the low credit warning:', err instanceof Error ? err.message : err);
        }
    }
    return credit;
}

const ANNOUNCEMENT_NAMES: Record<AnnouncementKind, string> = {
    opening: 'Registration is open',
    fewPlaces: 'Few places left',
    lastWeek: 'One week left',
    thanks: 'Thank you',
};

/**
 * An announcement is due but cannot go: SMS is switched off on this server (`off`), or queuing it
 * failed (`failed`). At most one email a day for each announcement and each of the two. Never throws.
 *
 * While email itself is switched off nothing is queued: the outbox would throw the alert away and
 * count it as sent for that day. The server log is then the only sign (services/announcements.ts).
 */
export async function alertAnnouncementStuck(kind: AnnouncementKind, problem: 'off' | 'failed', reason: string, now = new Date()) {
    if (messagingDisabled('email')) return;
    const name = ANNOUNCEMENT_NAMES[kind];
    const [wrong, todo] = problem === 'off'
        ? ['Text messages (SMS) are switched off on the server, so the announcement waits.',
            'switch SMS on in the settings of the server and restart it.']
        : ['The server tried to send it, but something went wrong. Some people may have got it already; nobody gets it twice.',
            'check in the admin site (Messages) if it has gone since. If not, give the reason above to the developer.'];
    try {
        await alertOrganisers(
            `announcement:${kind}:${problem}:${now.toISOString().slice(0, 10)}`,
            `RWTW: the "${name}" announcement is not going out`,
            `The announcement "${name}" should go out now, but it cannot.\n\n${wrong}\nReason: ${reason.trim().slice(-300)}\n\n`
            + `What to do: ${todo} The server tries again every minute from 8:00 to 19:00, so it goes by itself once this is fixed.\n\n`
            + (kind === 'opening' ? 'Do it soon: this one only goes within 3 days after registration opens. After that it is not sent at all.\n\n' : '')
            + 'You get this email at most once a day while the problem lasts.',
        );
    } catch (err) {
        console.error('[Alert] Could not send the announcement alert:', err instanceof Error ? err.message : err);
    }
}
