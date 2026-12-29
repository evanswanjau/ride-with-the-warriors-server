/**
 * The timed jobs of the server. It runs as one long-lived process (PM2), so the timers live here.
 * The same work can also be started from outside through /api/cron/* (routes/cron.ts).
 *
 * All times are Kenyan (Africa/Nairobi), whatever clock the server itself uses.
 * A job that is still running when its next turn comes is not started twice.
 */
import cron from 'node-cron';
import { runAnnouncements } from './announcements.js';
import { cleanupExpiredLogins } from './cleanup.js';
import { cleanupNotifications, processOutbox } from './outbox.js';
import { expireStalePayments, finishPaidItems } from './payments.js';
import { closePaidReports } from './paymentReports/open.js';
import { reconcilePayments } from './reconciliation.js';
import { runReminders } from './reminderScheduler.js';
import { smsService } from './smsService.js';
import { messagingDisabled } from '../utils/messaging.js';

export const TIME_ZONE = 'Africa/Nairobi';

/** Every minute: finish paid items a stopped server left half done, close reports of paid items, queue an announcement that is due, then send queued messages. */
export async function runMinuteJobs() {
    // One failing job must not hold up the others: messages still go out.
    const finished = await finishPaidItems().catch(err => { console.error('[Jobs] finishing paid items failed:', err); return 0; });
    const reportsClosed = await closePaidReports().catch(err => { console.error('[Jobs] closing payment reports failed:', err); return 0; });
    await runAnnouncements().catch(err => console.error('[Jobs] announcements failed:', err));
    const outbox = await processOutbox();
    return { finished, reportsClosed, outbox };
}

/** Every five minutes: ask the bank about payments without an answer. */
export async function runPaymentCheck() {
    const { details: _details, ...summary } = await reconcilePayments({ trigger: 'cron' });
    return summary;
}

/** At night: old login codes, sessions and sent messages, prompts nobody answered, and the SMS credit. */
export async function runDailyJobs() {
    const expired = await expireStalePayments();
    const logins = await cleanupExpiredLogins();
    const notificationsRemoved = await cleanupNotifications();
    const smsCredit = await smsService.checkCredit().catch(err => { console.error('[Jobs] SMS credit check failed:', err); return null; });
    return { expired, ...logins, notificationsRemoved, smsCredit };
}

/** Wraps a job so that it never overlaps itself and never throws into the timer. */
function job(name: string, run: () => Promise<unknown>): () => Promise<void> {
    let running = false;
    return async () => {
        if (running) return;
        running = true;
        try {
            await run();
        } catch (err) {
            console.error(`[Jobs] ${name} failed:`, err);
        } finally {
            running = false;
        }
    };
}

export function startJobs() {
    const at = (when: string, name: string, run: () => Promise<unknown>) => cron.schedule(when, job(name, run), { timezone: TIME_ZONE });
    // Runs even with MESSAGING_DISABLED, so queued rows end as SUPPRESSED instead of piling up.
    at('* * * * *', 'minute', runMinuteJobs);
    at('*/5 * * * *', 'payment check', runPaymentCheck);
    at('15 3 * * *', 'daily', runDailyJobs);

    if (messagingDisabled()) {
        console.log('[Jobs] MESSAGING_DISABLED: reminders not started');
        return;
    }
    // 05:30 reaches riders before the first start on the ride day; on other days the 08:00 run
    // does the work. Each reminder is sent once, however often this runs.
    at('30 5 * * *', 'ride day reminder', () => runReminders({ only: 'ride-day' }));
    at('0 8 * * *', 'reminders', () => runReminders());
}
