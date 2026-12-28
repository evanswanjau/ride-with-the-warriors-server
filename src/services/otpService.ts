/**
 * One-time login codes sent by email or SMS.
 *
 * - 6-digit codes, valid for 10 minutes, max 5 wrong attempts per code.
 * - Only a peppered SHA-256 hash is stored; codes are never logged
 *   (SmsLog stores a placeholder instead of the message).
 * - At most 3 codes per destination per 10 minutes and 8 per hour.
 * - At most 100 SMS codes and 300 email codes per hour from one internet address, so nobody
 *   can use up the SMS credit by asking for codes to many numbers. Many riders share an
 *   address, so this is high. The address is stored only as a hash, in the code's context.
 * - These limits are counted in the database, so they hold across all server copies.
 * - OTP_DEV_ECHO=true (ignored in production) returns the code in the API
 *   response so the flow can be tested without sending anything.
 */
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import type { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { smsService } from './smsService.js';
import { sendOtpEmail } from './emailService.js';
import type { Identifier } from '../utils/identity.js';
import { secondsUntil, waitText } from '../utils/retryAfter.js';
import { rateLimitsOff } from '../middleware/rateLimit.js';
import { SUPPORT_PHONE } from '../utils/support.js';

export type OtpPurpose = 'LOGIN' | 'SIGNUP' | 'ADD_CONTACT' | 'CHANGE_CONTACT';

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const SEND_WINDOW_MS = 10 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 3;
const HOUR_MS = 60 * 60 * 1000;
export const MAX_SENDS_PER_HOUR = 8;
/** Per internet address and hour, by channel. */
export const MAX_SENDS_PER_ADDRESS = { SMS: 100, EMAIL: 300 };

export class OtpError extends Error {
    constructor(public code: 'TOO_MANY_CODES' | 'INVALID_CODE' | 'CODE_EXPIRED' | 'TOO_MANY_ATTEMPTS' | 'SEND_FAILED', message: string, public retryAfterSeconds?: number) {
        super(message);
    }
}

function hashCode(destination: string, code: string): string {
    const pepper = process.env.OTP_PEPPER || process.env.DTB_CALLBACK_SECRET || 'rwtw-otp';
    return createHash('sha256').update(`${pepper}:${destination}:${code}`).digest('hex');
}

export function devEchoEnabled(): boolean {
    return process.env.OTP_DEV_ECHO === 'true' && process.env.NODE_ENV !== 'production';
}

type Tx = Prisma.TransactionClient;

/** Seconds until another code may be sent, or 0: `max` codes matching `where` are allowed per window. */
async function secondsToWait(tx: Tx, where: Prisma.OtpCodeWhereInput, max: number, windowMs: number): Promise<number> {
    // The max-th newest code in the window is the one that has to leave it first.
    const [blocking] = await tx.otpCode.findMany({
        where: { ...where, createdAt: { gt: new Date(Date.now() - windowMs) } },
        orderBy: { createdAt: 'desc' }, skip: max - 1, take: 1, select: { createdAt: true },
    });
    return blocking ? secondsUntil(new Date(blocking.createdAt.getTime() + windowMs)) : 0;
}

const EMAIL_INSTEAD = 'or log in with your email address instead';

/** Throws when this destination, or this internet address, has had too many codes. */
async function checkSendLimits(tx: Tx, id: Identifier, login: boolean, ipHash: string | null) {
    const instead = id.kind === 'phone' && login ? `, ${EMAIL_INSTEAD}` : '';
    const to = { destination: id.value };
    let wait = await secondsToWait(tx, to, MAX_SENDS_PER_WINDOW, SEND_WINDOW_MS);
    if (!rateLimitsOff()) wait = Math.max(wait, await secondsToWait(tx, to, MAX_SENDS_PER_HOUR, HOUR_MS));
    if (wait) {
        throw new OtpError('TOO_MANY_CODES', `Too many codes requested for this ${id.kind === 'email' ? 'email address' : 'number'}. Please try again ${waitText(wait)}${instead}.`, wait);
    }
    if (!ipHash || rateLimitsOff()) return;
    const channel = id.kind === 'email' ? 'EMAIL' : 'SMS';
    wait = await secondsToWait(tx, { channel, context: { path: ['ipHash'], equals: ipHash } }, MAX_SENDS_PER_ADDRESS[channel], HOUR_MS);
    if (wait) {
        throw new OtpError('TOO_MANY_CODES', `Too many codes requested from your internet connection. Please try again ${waitText(wait)}${instead}.`, wait);
    }
}

/**
 * Creates and sends a code. Returns the code only when dev echo is on. `ip` is the
 * caller's address, for the limit per internet address.
 */
export async function issueOtp(id: Identifier, purpose: OtpPurpose, context?: Record<string, unknown>, ip?: string): Promise<{ devCode?: string }> {
    const login = purpose === 'LOGIN' || purpose === 'SIGNUP';
    const ipHash = ip ? hashCode('ip', ip) : null;
    const stored = ipHash ? { ...context, ipHash } : context;
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await prisma.$transaction(async (tx) => {
        // One request at a time per destination, so requests sent together cannot pass the limit.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`otp:${id.value}`}, 0))`;
        await checkSendLimits(tx, id, login, ipHash);
        // A new code replaces any earlier unused one for this destination.
        await tx.otpCode.updateMany({
            where: { destination: id.value, consumedAt: null },
            data: { consumedAt: new Date() },
        });
        await tx.otpCode.create({
            data: {
                channel: id.kind === 'email' ? 'EMAIL' : 'SMS',
                destination: id.value,
                purpose,
                codeHash: hashCode(id.value, code),
                context: (stored ?? undefined) as Prisma.InputJsonValue | undefined,
                expiresAt: new Date(Date.now() + CODE_TTL_MS),
            },
        });
    });

    const sent = id.kind === 'email'
        ? await sendOtpEmail(id.value, code)
        : (await smsService.sendSMS(
            [id.value],
            `${code} is your Ride With The Warriors login code. It expires in 10 minutes. Do not share it with anyone.`,
            { logAs: '[one-time login code]', immediate: true },
        )).success;

    if (!sent && !devEchoEnabled()) {
        throw new OtpError('SEND_FAILED', id.kind === 'phone'
            ? `We could not text your code right now. ${login ? 'Please log in with your email address instead' : 'Please try again later'}, or call ${SUPPORT_PHONE}.`
            : `We could not email your code right now. Please try again in a few minutes, or call ${SUPPORT_PHONE}.`);
    }
    return devEchoEnabled() ? { devCode: code } : {};
}

/** Checks a code. On success marks it used and returns its purpose and context. */
export async function verifyOtp(id: Identifier, code: string): Promise<{ purpose: OtpPurpose; context: Record<string, unknown> | null }> {
    const otp = await prisma.otpCode.findFirst({
        where: { destination: id.value, consumedAt: null },
        orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw new OtpError('INVALID_CODE', 'That code is not valid. Request a new one.');
    if (otp.expiresAt < new Date()) throw new OtpError('CODE_EXPIRED', 'That code has expired. Request a new one.');
    // Count the try before checking it, so guesses sent together cannot get more than MAX_ATTEMPTS.
    const counted = await prisma.otpCode.updateMany({ where: { id: otp.id, attempts: { lt: MAX_ATTEMPTS } }, data: { attempts: { increment: 1 } } });
    if (counted.count === 0) throw new OtpError('TOO_MANY_ATTEMPTS', 'Too many wrong attempts. Request a new code.');

    const expected = Buffer.from(otp.codeHash, 'hex');
    const actual = Buffer.from(hashCode(id.value, String(code).trim()), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new OtpError('INVALID_CODE', 'That code is not correct.');
    }

    // Mark used atomically so the same code can't be redeemed twice.
    const used = await prisma.otpCode.updateMany({ where: { id: otp.id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (used.count === 0) throw new OtpError('INVALID_CODE', 'That code has already been used.');
    return { purpose: otp.purpose as OtpPurpose, context: otp.context as Record<string, unknown> | null };
}
