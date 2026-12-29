/**
 * Notification outbox: every email and SMS is a row in Notification.
 *
 * - enqueue() inserts a PENDING row and returns. Nothing is sent inside the request
 *   (or the payment callback) that caused it.
 * - processOutbox() is the worker. It runs every minute on the server (services/jobs.ts), from
 *   GET /api/cron/notifications, and on demand from the admin API. It sends SEND_TOGETHER
 *   messages at a time; messages to everyone ("bulk") wait until the others are out. Each row is claimed with a conditional update (PENDING -> SENDING), so two
 *   workers never send the same row.
 * - A failed send is retried after 1 min, 5 min, 30 min, 2 h, 6 h, 12 h; after MAX_ATTEMPTS the row
 *   is FAILED and shows up in GET /api/v1/admin/notifications.
 * - dedupeKey is unique: queuing the same key twice keeps the first row and sends once.
 *   Use a stable key for anything a retry or a duplicate callback could trigger again
 *   (e.g. "sms:payment-confirmed:<paymentId>").
 * - sendRightAway(fn) runs fn and then sends, at once, the rows fn queued (payment
 *   confirmations go out within seconds of the callback). Each row is claimed the same way
 *   the worker claims it, so a row is never sent twice; one that fails stays in the queue
 *   with the normal retry delays.
 * - sendNow() is for login codes: it sends at once (codes expire in 10 minutes) and
 *   records the row with a redacted payload, so the code is never stored.
 * - Links that open something without a password, and unsubscribe links (LINK below), are hidden
 *   from admins and forgotten once the message is sent.
 * - Announcements (services/announcements.ts) wait for the day when it is night in Kenya, also
 *   when they are tried again, and are not sent to someone who asked to stop in the meantime.
 *   They also wait while announcements are switched off or registration is closed
 *   (services/announcementHold.ts). Waiting uses up no attempt.
 * - expiresAt: a message that makes no sense later ("the ride is tomorrow") is not sent after it.
 * - MESSAGING_DISABLED=true: rows are still written, but end as SUPPRESSED and nothing
 *   leaves the server.
 */
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import type { Notification, Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { messagingDisabled, logSuppressed } from '../utils/messaging.js';
import { newsHours, slotPrefix, slotsToSend } from './announcementHold.js';
import { optedOut } from './optOut.js';

export type Channel = 'EMAIL' | 'SMS';

export type SerializedAttachment = { filename?: string; contentType?: string; encoding: 'base64'; content: string };
/** A nodemailer message as JSON (Buffers become base64). */
export type EmailPayload = {
    from?: string; to: string | string[]; cc?: string | string[]; bcc?: string | string[]; replyTo?: string;
    subject?: string; text?: string; html?: string; attachments?: SerializedAttachment[];
    /** Extra mail headers, e.g. List-Unsubscribe. */
    headers?: Record<string, string>;
};

/** Delay before attempt n+1, indexed by the number of attempts made so far minus one. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 12 * 3600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** Messages sent at the same time, and the most in one run (one run a minute). */
export const SEND_TOGETHER = 10;
const RUN_LIMIT = 300;
const ANNOUNCEMENTS = ['sms:announcement', 'email:announcement'];
/** Messages to everyone: sent after the ones to one person. */
const BULK_TEMPLATES = ['sms:bulk', 'email:bulk'];
const TOO_LATE = 'Too late to send';
/** A SENDING row older than this was left by a worker that died; it is put back in the queue. */
export const STUCK_AFTER_MS = 10 * 60_000;
/** SENT and SUPPRESSED rows are deleted after this long (daily cleanup). */
export const KEEP_SENT_MS = 90 * 24 * 3600_000;
/**
 * Template of rows written by sendNow (login codes). Their stored payload is redacted, so the
 * worker must never send them: a stuck one is marked FAILED and an admin cannot retry it.
 */
export const IMMEDIATE_TEMPLATE = 'otp';

/** A team invite, pay link, admin invite or unsubscribe link (both its addresses): whoever has the last part can use it. */
const LINK = /\/(join|pay|admin\/invite|u|api\/v1\/unsubscribe)\/[\w-]{10,}/g;

/** The same payload with secret links blanked out. */
export function hideLinks<T>(payload: T): T {
    return JSON.parse(JSON.stringify(payload ?? null).replace(LINK, '/$1/hidden'));
}

/** What a sent row keeps; nothing to write when it carried no link. */
function withoutLinks(row: Pick<Notification, 'payload'>): { payload?: Prisma.InputJsonValue } {
    const hidden = hideLinks(row.payload);
    return JSON.stringify(hidden) === JSON.stringify(row.payload) ? {} : { payload: hidden as Prisma.InputJsonValue };
}

const errorText = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 500);

// ─── Delivery ────────────────────────────────────────────────────────────────

export type Deliverer = (n: { recipient: string; payload: unknown; template: string }) => Promise<void>;

/**
 * How each channel is sent. Registered by emailService and smsService when they load,
 * so this module does not import them (and tests can swap a deliverer).
 */
const deliverers: Partial<Record<Channel, Deliverer>> = {};
export function registerDeliverer(channel: Channel, deliver: Deliverer) {
    deliverers[channel] = deliver;
}

async function deliver(n: Pick<Notification, 'channel' | 'recipient' | 'payload' | 'template'>) {
    const fn = deliverers[n.channel as Channel];
    if (!fn) throw new Error(`No deliverer registered for channel ${n.channel}`);
    await fn({ recipient: n.recipient, payload: n.payload, template: n.template });
}

// ─── Queueing ────────────────────────────────────────────────────────────────

export type EnqueueInput = {
    channel: Channel;
    recipient: string;
    template: string;
    payload: unknown;
    /** Stable key for idempotency. Omit only for one-off messages. */
    dedupeKey?: string;
    meta?: Record<string, unknown>;
    /** Send no earlier than this. */
    notBefore?: Date;
    /** Not sent after this: by then it would be wrong or useless. */
    expiresAt?: Date;
};

export type EnqueueResult = { id: string; queued: boolean };

/** The row of a queued message. */
const rowOf = (input: EnqueueInput, dedupeKey: string) => ({
    channel: input.channel,
    recipient: input.recipient.slice(0, 500),
    template: input.template,
    payload: input.payload as Prisma.InputJsonValue,
    dedupeKey,
    meta: (input.expiresAt ? { ...input.meta, expiresAt: input.expiresAt.toISOString() } : input.meta) as Prisma.InputJsonValue | undefined,
    nextAttemptAt: input.notBefore ?? new Date(),
});

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === 'P2002';

/** Queues a message. With a dedupeKey that already exists, nothing new is queued. */
export async function enqueue(input: EnqueueInput): Promise<EnqueueResult> {
    const dedupeKey = input.dedupeKey ?? `once:${randomUUID()}`;
    try {
        const row = await prisma.notification.create({
            data: rowOf(input, dedupeKey),
            select: { id: true },
        });
        collecting.getStore()?.push(row.id);
        return { id: row.id, queued: true };
    } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const existing = await prisma.notification.findUnique({ where: { dedupeKey }, select: { id: true } });
        console.log(`[Outbox] ${input.template} to ${mask(input.recipient)} already queued (${dedupeKey}); skipped`);
        return { id: existing?.id ?? '', queued: false };
    }
}

export type KeyedInput = EnqueueInput & { dedupeKey: string };

/**
 * Queues a few hundred messages in one go, all or none of them. A key that is there already, also
 * from another run at the same moment, keeps its row. The worker sends them: sendRightAway does not.
 */
export async function enqueueMany(inputs: KeyedInput[]): Promise<void> {
    await prisma.notification.createMany({ data: inputs.map(input => rowOf(input, input.dedupeKey)), skipDuplicates: true });
}

/** Which of these keys were queued before. */
export async function queuedKeys(dedupeKeys: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (let i = 0; i < dedupeKeys.length; i += 5000) {
        const rows = await prisma.notification.findMany({ where: { dedupeKey: { in: dedupeKeys.slice(i, i + 5000) } }, select: { dedupeKey: true } });
        for (const r of rows) found.add(r.dedupeKey);
    }
    return found;
}

/**
 * Sends at once and records the row (status SENT, FAILED or SUPPRESSED). Not retried:
 * use it only where a late message is useless, i.e. login codes. `storedPayload` is what
 * the row keeps, so secrets in `payload` are never written to the database.
 */
export async function sendNow(input: EnqueueInput & { storedPayload: unknown }): Promise<boolean> {
    const row = await prisma.notification.create({
        data: {
            channel: input.channel,
            recipient: input.recipient.slice(0, 500),
            template: input.template,
            payload: input.storedPayload as Prisma.InputJsonValue,
            dedupeKey: input.dedupeKey ?? `now:${randomUUID()}`,
            meta: (input.meta ?? undefined) as Prisma.InputJsonValue | undefined,
            status: 'SENDING',
            attempts: 1,
        },
        select: { id: true },
    });
    if (messagingDisabled(input.channel === 'EMAIL' ? 'email' : 'sms')) {
        logSuppressed(input.channel === 'EMAIL' ? 'email' : 'sms', 1, input.template);
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'SUPPRESSED' } });
        return true;
    }
    try {
        await deliver({ channel: input.channel, recipient: input.recipient, payload: input.payload as Prisma.JsonValue, template: input.template });
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: new Date() } });
        return true;
    } catch (err) {
        console.error(`[Outbox] Immediate ${input.template} to ${mask(input.recipient)} failed:`, errorText(err));
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'FAILED', lastError: errorText(err) } });
        return false;
    }
}

// ─── Worker ──────────────────────────────────────────────────────────────────

export type ProcessResult = { claimed: number; sent: number; retried: number; failed: number; suppressed: number; reclaimed: number };

type Hooks = {
    /** Called after a row reaches SENT or FAILED (used for the admin email history). */
    onSettled?: (n: Notification, outcome: 'SENT' | 'FAILED', error?: string) => Promise<void>;
};
const hooks: Hooks = {};
export function setOutboxHooks(h: Hooks) {
    Object.assign(hooks, h);
}

/** The messages to everyone that may go out in this run: the announcements that are held stay out. */
async function bulkToSend(now: Date): Promise<Prisma.NotificationWhereInput> {
    const bulk = { template: { in: BULK_TEMPLATES } };
    const announcements = { template: { in: ANNOUNCEMENTS } };
    if (!newsHours(now)) return bulk;
    if (!await prisma.notification.findFirst({ where: { status: 'PENDING', nextAttemptAt: { lte: now }, ...announcements }, select: { id: true } })) return bulk;
    const slots = await slotsToSend(now).catch(err => {
        console.error('[Outbox] could not read the event; announcements wait:', errorText(err));
        return [];
    });
    return { OR: [bulk, ...slots.map(slot => ({ ...announcements, dedupeKey: { startsWith: slotPrefix(slot) } }))] };
}

/** Announcements whose time has passed end here, so that held ones do not wait for ever. Returns how many. */
async function endLateAnnouncements(now: Date): Promise<number> {
    const { count } = await prisma.notification.updateMany({
        where: { status: 'PENDING', template: { in: ANNOUNCEMENTS }, meta: { path: ['expiresAt'], lte: now.toISOString() } },
        data: { status: 'FAILED', lastError: TOO_LATE },
    });
    return count;
}

/**
 * Sends due rows. Stops after `limit` rows or `budgetMs`, whichever comes first, so a
 * serverless invocation finishes in time; the rest wait for the next run.
 */
export async function processOutbox(opts: { limit?: number; budgetMs?: number; now?: () => Date } = {}): Promise<ProcessResult> {
    const limit = opts.limit ?? Number(process.env.OUTBOX_BATCH_SIZE || RUN_LIMIT);
    const budgetMs = opts.budgetMs ?? 40_000;
    const now = opts.now ?? (() => new Date());
    const started = Date.now();
    const result: ProcessResult = { claimed: 0, sent: 0, retried: 0, failed: 0, suppressed: 0, reclaimed: 0 };

    // A worker that died mid-send left its rows in SENDING. The attempt counts.
    // Login-code rows hold no code (redacted payload), so they are never sent again.
    const stale = { status: 'SENDING', updatedAt: { lt: new Date(now().getTime() - STUCK_AFTER_MS) } };
    const stuck = await prisma.notification.updateMany({
        where: { ...stale, attempts: { lt: MAX_ATTEMPTS }, template: { not: IMMEDIATE_TEMPLATE } },
        data: { status: 'PENDING', nextAttemptAt: now(), lastError: 'Worker stopped while sending' },
    });
    const stuckGiveUp = await prisma.notification.updateMany({
        where: { ...stale, OR: [{ attempts: { gte: MAX_ATTEMPTS } }, { template: IMMEDIATE_TEMPLATE }] },
        data: { status: 'FAILED', lastError: 'Worker stopped while sending' },
    });
    result.reclaimed = stuck.count;
    result.failed += stuckGiveUp.count + await endLateAnnouncements(now());

    const dueRows = (which: Prisma.NotificationWhereInput, take: number) => prisma.notification.findMany({
        where: { status: 'PENDING', nextAttemptAt: { lte: now() }, ...which },
        orderBy: { nextAttemptAt: 'asc' },
        take,
    });
    const due = await dueRows({ template: { notIn: [...BULK_TEMPLATES, ...ANNOUNCEMENTS] } }, limit);
    if (due.length < limit) due.push(...await dueRows(await bulkToSend(now()), limit - due.length));

    const sendOne = async (row: Notification) => {
        const claim = await prisma.notification.updateMany({
            where: { id: row.id, status: 'PENDING' },
            data: { status: 'SENDING', attempts: { increment: 1 } },
        });
        if (claim.count === 0) return; // another worker took it
        result.claimed++;
        result[await sendClaimed(row, now, WORKER_TIMEOUT_MS)]++;
    };
    // Each lane takes the next row as soon as it is free, so one slow send holds up nobody else.
    const next = due.values();
    let problem: unknown;
    await Promise.all(Array.from({ length: SEND_TOGETHER }, async () => {
        for (const row of next) {
            if (Date.now() - started > budgetMs) return;
            // A database problem with one row: it stays SENDING and is picked up again later.
            await sendOne(row).catch(err => { problem = err; });
        }
    }));
    if (problem) throw problem;
    return result;
}

type RowOutcome = 'sent' | 'retried' | 'failed' | 'suppressed';

/** Longest wait for one message inside a request (sendRightAway), and in the worker. */
export const SEND_TIMEOUT_MS = 8_000;
const WORKER_TIMEOUT_MS = 60_000;

class SendTimeout extends Error {}

/**
 * Delivers, giving up waiting after timeoutMs. A send that finishes after that (the provider took
 * it after all) still marks the row SENT if the worker has not picked it up again.
 */
function deliverWithin(row: Notification, timeoutMs: number | undefined, now: () => Date): Promise<void> {
    const sending = deliver(row);
    if (!timeoutMs) return sending;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SendTimeout(`No answer from the provider within ${timeoutMs} ms`)), timeoutMs); });
    return Promise.race([sending, late]).finally(() => clearTimeout(timer)).catch(async (err) => {
        if (err instanceof SendTimeout) {
            sending.then(
                () => prisma.notification.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'SENT', sentAt: now(), lastError: null, ...withoutLinks(row) } }),
                () => undefined,
            ).catch(() => undefined);
        }
        throw err;
    });
}

/** `expiresAt` has passed (see EnqueueInput). */
function isTooLate(meta: unknown, now: Date): boolean {
    const { expiresAt } = (meta ?? {}) as { expiresAt?: string };
    return !!expiresAt && new Date(expiresAt) <= now;
}

/** Sends a row this worker has just claimed (PENDING -> SENDING) and records the outcome. */
async function sendClaimed(row: Notification, now: () => Date, timeoutMs?: number): Promise<RowOutcome> {
    const attempts = row.attempts + 1;
    if (isTooLate(row.meta, now())) {
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'FAILED', lastError: TOO_LATE } });
        return 'failed';
    }
    if (messagingDisabled(row.channel === 'EMAIL' ? 'email' : 'sms')) {
        logSuppressed(row.channel === 'EMAIL' ? 'email' : 'sms', 1, row.template);
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'SUPPRESSED', ...withoutLinks(row) } });
        return 'suppressed';
    }
    // It can wait for hours: they may have asked to stop since it was queued.
    if (ANNOUNCEMENTS.includes(row.template) && (await optedOut([row.recipient])).size) {
        await prisma.notification.update({ where: { id: row.id }, data: { status: 'SUPPRESSED', lastError: 'Asked to stop', ...withoutLinks(row) } });
        return 'suppressed';
    }
    try {
        await deliverWithin(row, timeoutMs, now);
        const done = await prisma.notification.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: now(), lastError: null, ...withoutLinks(row) } });
        await hooks.onSettled?.(done, 'SENT').catch(e => console.error('[Outbox] onSettled hook failed:', errorText(e)));
        return 'sent';
    } catch (err) {
        const lastError = errorText(err);
        if (attempts >= MAX_ATTEMPTS) {
            const done = await prisma.notification.update({ where: { id: row.id }, data: { status: 'FAILED', lastError } });
            console.error(`[Outbox] Gave up on ${row.template} to ${mask(row.recipient)} after ${attempts} attempts: ${lastError}`);
            await hooks.onSettled?.(done, 'FAILED', lastError).catch(e => console.error('[Outbox] onSettled hook failed:', errorText(e)));
            return 'failed';
        }
        await prisma.notification.update({
            where: { id: row.id },
            data: { status: 'PENDING', lastError, nextAttemptAt: new Date(now().getTime() + RETRY_DELAYS_MS[attempts - 1]) },
        });
        console.warn(`[Outbox] ${row.template} to ${mask(row.recipient)} failed (attempt ${attempts}/${MAX_ATTEMPTS}), will retry: ${lastError}`);
        return 'retried';
    }
}

/** Ids of rows queued inside sendRightAway(). */
const collecting = new AsyncLocalStorage<string[]>();

/**
 * Runs fn, then sends the rows it queued straight away instead of waiting for the worker.
 * Stops after budgetMs; anything left (or failed) is sent by the worker with the usual retries.
 * A send problem never fails fn: the rows are already safely queued.
 */
export async function sendRightAway<T>(fn: () => Promise<T>, opts: { budgetMs?: number } = {}): Promise<T> {
    const ids: string[] = [];
    const value = await collecting.run(ids, fn);
    if (ids.length) {
        await sendQueued(ids, opts.budgetMs ?? 15_000).catch(err => console.error('[Outbox] immediate send failed; the worker will retry:', errorText(err)));
    }
    return value;
}

async function sendQueued(ids: string[], budgetMs: number) {
    const started = Date.now();
    const now = () => new Date();
    const rows = await prisma.notification.findMany({ where: { id: { in: ids }, status: 'PENDING' }, orderBy: { createdAt: 'asc' } });
    for (const row of rows) {
        if (Date.now() - started > budgetMs) return;
        if (row.nextAttemptAt > now()) continue; // queued for later on purpose (notBefore)
        const claim = await prisma.notification.updateMany({
            where: { id: row.id, status: 'PENDING' },
            data: { status: 'SENDING', attempts: { increment: 1 } },
        });
        if (claim.count === 0) continue; // the worker took it
        // Each send is bounded, so a slow provider sends the row back to the queue (PENDING, retried
        // by the worker) instead of leaving it SENDING for STUCK_AFTER_MS if the function is stopped.
        await sendClaimed(row, now, Math.max(1_000, Math.min(SEND_TIMEOUT_MS, budgetMs - (Date.now() - started))));
    }
}

/**
 * Puts a FAILED row back in the queue with a fresh set of attempts (admin action).
 * Login-code rows cannot be retried: their stored payload has no code.
 */
export async function retryNotification(id: string): Promise<boolean> {
    const { count } = await prisma.notification.updateMany({
        where: { id, status: 'FAILED', template: { not: IMMEDIATE_TEMPLATE } },
        data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null },
    });
    return count === 1;
}

/** How far back "retry all" goes: an older message would only confuse. */
const RETRY_ALL_WITHIN_MS = 7 * 24 * 3600_000;

/** Every FAILED message of the last week that is still worth sending, e.g. after the SMS credit ran out. Returns how many. */
export async function retryAllFailed(now = new Date()): Promise<number> {
    const failed = await prisma.notification.findMany({
        where: { status: 'FAILED', template: { not: IMMEDIATE_TEMPLATE }, createdAt: { gt: new Date(now.getTime() - RETRY_ALL_WITHIN_MS) } },
        select: { id: true, meta: true },
    });
    const ids = failed.filter(n => !isTooLate(n.meta, now)).map(n => n.id);
    let requeued = 0;
    for (let i = 0; i < ids.length; i += 5000) {
        const { count } = await prisma.notification.updateMany({
            where: { id: { in: ids.slice(i, i + 5000) }, status: 'FAILED' },
            data: { status: 'PENDING', attempts: 0, nextAttemptAt: now, lastError: null },
        });
        requeued += count;
    }
    return requeued;
}

/** Deletes SENT and SUPPRESSED rows older than KEEP_SENT_MS. FAILED rows are kept. */
export async function cleanupNotifications(now = new Date()): Promise<number> {
    const { count } = await prisma.notification.deleteMany({
        where: { status: { in: ['SENT', 'SUPPRESSED'] }, createdAt: { lt: new Date(now.getTime() - KEEP_SENT_MS) } },
    });
    return count;
}

/** For logs: keeps the first 3 and last 2 characters. */
function mask(recipient: string): string {
    return recipient.length <= 6 ? '***' : `${recipient.slice(0, 3)}***${recipient.slice(-2)}`;
}

// ─── Email serialisation ─────────────────────────────────────────────────────

const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;

/** Turns a nodemailer message into JSON. Throws if it cannot be stored. */
export type MailInput = Partial<Omit<EmailPayload, 'attachments'>> & {
    attachments?: { path?: string; href?: string; content?: unknown; encoding?: string; filename?: string; contentType?: string }[];
};

export function serializeMail(mail: MailInput): EmailPayload {
    const attachments: SerializedAttachment[] = [];
    for (const a of mail.attachments ?? []) {
        if (a?.path || a?.href) throw new Error('Outbox emails cannot reference attachment files; pass the content');
        const buf = Buffer.isBuffer(a?.content) ? a.content : Buffer.from(String(a?.content ?? ''), (a?.encoding ?? 'utf8') as BufferEncoding);
        attachments.push({ filename: a?.filename, contentType: a?.contentType, encoding: 'base64', content: buf.toString('base64') });
    }
    const payload: EmailPayload = {
        from: mail.from, to: mail.to as EmailPayload['to'], cc: mail.cc, bcc: mail.bcc, replyTo: mail.replyTo,
        subject: mail.subject, text: mail.text, html: mail.html, headers: mail.headers,
        ...(attachments.length ? { attachments } : {}),
    };
    // JSON drops undefined keys, so the stored row only has what was set.
    const json = JSON.stringify(payload);
    if (json.length > MAX_PAYLOAD_BYTES) throw new Error('Email is too large for the outbox');
    return JSON.parse(json);
}

export function deserializeMail(payload: EmailPayload) {
    return {
        ...payload,
        attachments: payload.attachments?.map(a => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content, 'base64') })),
    };
}
