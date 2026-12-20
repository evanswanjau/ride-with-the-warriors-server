/**
 * Tells the organisers by email when SMS stops working or the credit runs low, at
 * ALERT_EMAIL (comma-separated; SUPPORT_EMAIL when empty). By email only: an SMS about
 * SMS failing would not arrive.
 */
import { sendAlertEmail } from './emailService.js';
import { sendRightAway } from './outbox.js';

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_LOW_CREDIT = 500;

async function alertOrganisers(key: string, subject: string, message: string) {
    const emails = (process.env.ALERT_EMAIL || process.env.SUPPORT_EMAIL || '').split(',').map(e => e.trim()).filter(Boolean);
    if (emails.length === 0) console.warn(`[SMS Alert] No ALERT_EMAIL or SUPPORT_EMAIL; not sent: ${subject}`);
    // The key is unique in the outbox, so each alert goes out once however many SMS fail.
    await sendRightAway(async () => {
        for (const email of emails) await sendAlertEmail(email, subject, message, `alert:${key}:${email}`);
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
