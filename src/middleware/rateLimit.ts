/**
 * Request limits. Many riders share one internet address (office Wi-Fi, mobile networks), so:
 *
 * - the strict limit belongs to the person: the logged-in account, the email or phone in the
 *   form, or the pay link;
 * - the limit per IP address is high and only stops abuse.
 *
 * Counts are kept in memory, per server copy. On Vercel each copy counts for itself and a new
 * copy starts at zero, so these are a first line only. The limits that protect login codes
 * and SMS credit are counted in the database instead (services/otpService.ts).
 *
 * Every refusal says when to try again, in the message, in details.retryAfterSeconds and in
 * the Retry-After header.
 */
import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { parseIdentifier } from '../utils/identity.js';
import { secondsUntil, waitText } from '../utils/retryAfter.js';
import type { UserRequest } from './userAuth.js';
import { SUPPORT_PHONE } from '../utils/support.js';

/**
 * Limits are off in the test suite and when RATE_LIMITS_DISABLED=true
 * (local E2E runs log in many times from one machine). src/config.ts refuses
 * RATE_LIMITS_DISABLED in UAT and production. Tests that check a limiter set
 * RATE_LIMITS_FORCE=true.
 */
export const rateLimitsOff = () =>
  process.env.RATE_LIMITS_FORCE !== 'true' &&
  (process.env.NODE_ENV === 'test' || process.env.RATE_LIMITS_DISABLED === 'true');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** The caller's address as a limit key (an IPv6 network counts as one address). */
export const ipKey = (req: Request) => ipKeyGenerator(req.ip ?? '');

type Options = {
  windowMs: number;
  max: number;
  /** What there was too much of, e.g. "Too many raffle purchases". */
  what: string;
  /** Who is counted. Null: this limit does not apply to the request. Default: the IP address. */
  who?: (req: Request) => string | null;
  /** Count failures only. */
  failuresOnly?: boolean;
  /** Do not count requests answered with this status. */
  notCounted?: number;
};

function limiter({ windowMs, max, what, who = ipKey, failuresOnly = false, notCounted }: Options) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: failuresOnly,
    ...(notCounted && { skipFailedRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== notCounted }),
    keyGenerator: (req) => who(req) ?? '',
    skip: (req) => rateLimitsOff() || who(req) === null,
    message: (req: Request) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retryAfterSeconds = secondsUntil(resetTime ?? new Date(Date.now() + windowMs));
      return {
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: `${what}. Please try again ${waitText(retryAfterSeconds)}.`,
          details: { retryAfterSeconds },
        },
      };
    },
  });
}

const account = (req: Request) => (req as UserRequest).account?.id ?? null;
const bodyContact = (field: string) => (req: Request) => {
  const value = req.body?.[field];
  return typeof value === 'string' ? parseIdentifier(value)?.value ?? null : null;
};

const CONNECTION = 'Too many requests from your internet connection';

// ─── Login (the limits per phone, email and code are in services/otpService.ts) ───────────

/** Asking for a code. A new rider makes two calls: one before and one after giving a name. */
export const loginStartLimiter = limiter({ windowMs: HOUR, max: 300, what: CONNECTION });
/** Checking a code. Guessing is stopped by the 5 tries per code. */
export const loginVerifyLimiter = limiter({ windowMs: 15 * MINUTE, max: 300, what: CONNECTION });
/** Changing the account's own email or phone (needs a login): 5 per hour per account. */
export const contactLimiter = limiter({ windowMs: HOUR, max: 5, what: 'Too many changes to your contact details', who: account });

// ─── Logged-in actions: use after requireUser or optionalUser ─────────────────────────────

/** Raffle tickets: 5 purchases per minute per account. */
export const raffleIpLimiter = limiter({ windowMs: MINUTE, max: 100, what: CONNECTION });
export const raffleLimiter = limiter({ windowMs: MINUTE, max: 5, what: 'Too many raffle purchases', who: account });

/** Price quotes and duplicate checks: 60 per 15 minutes per account. */
export const quoteIpLimiter = limiter({ windowMs: 15 * MINUTE, max: 600, what: CONNECTION });
export const quoteLimiter = limiter({ windowMs: 15 * MINUTE, max: 60, what: 'Too many price checks', who: account });

/** Team invites: joining is 30 per 15 minutes per account. */
export const inviteIpLimiter = limiter({ windowMs: 15 * MINUTE, max: 600, what: CONNECTION });
export const inviteLimiter = limiter({ windowMs: 15 * MINUTE, max: 30, what: 'Too many attempts to join a team', who: account });

// ─── No login ─────────────────────────────────────────────────────────────────────────────

/** The pay-link page asks for the status every few seconds while a rider pays. */
export const payPageLimiter = limiter({ windowMs: 15 * MINUTE, max: 3000, what: CONNECTION });
/**
 * M-Pesa prompts without a login (pay links, donations): 10 per 15 minutes per phone. A request
 * refused because a prompt is already out (409, services/payments.ts) is not counted: no prompt was
 * sent. So a rider who sends a new prompt each time the 90 seconds are over never meets this limit.
 */
export const promptIpLimiter = limiter({ windowMs: 15 * MINUTE, max: 200, what: CONNECTION });
export const promptLimiter = limiter({ windowMs: 15 * MINUTE, max: 10, what: 'Too many M-Pesa prompts for this phone', who: bodyContact('phoneNumber'), notCounted: 409 });

/** "I paid, but got no confirmation": 10 per hour per account, pay link or donation. */
export const reportIpLimiter = limiter({ windowMs: 15 * MINUTE, max: 200, what: CONNECTION });
export const reportLimiter = limiter({
  windowMs: HOUR, max: 10, what: 'Too many payment details sent',
  who: (req) => account(req) ?? String(req.body?.payToken ?? req.body?.donationId ?? ipKey(req)),
});

/** New donations: 20 per 15 minutes per email. */
export const donationIpLimiter = limiter({ windowMs: 15 * MINUTE, max: 200, what: CONNECTION });
export const donationLimiter = limiter({ windowMs: 15 * MINUTE, max: 20, what: 'Too many donation attempts', who: bodyContact('email') });

/** Contact form: 5 messages per hour per email. It emails the organisers, so the IP limit is lower. */
export const enquiryIpLimiter = limiter({ windowMs: HOUR, max: 40, what: CONNECTION });
export const enquiryLimiter = limiter({ windowMs: HOUR, max: 5, what: `Too many messages. You can also call ${SUPPORT_PHONE}`, who: bodyContact('email') });

/**
 * Unsubscribe (POST and DELETE). High on purpose: mail providers press "unsubscribe" for many
 * people from a few addresses, and a refused press means more unwanted messages. The ids are
 * 72 random bits, so guessing is no risk.
 */
export const unsubscribeIpLimiter = limiter({ windowMs: HOUR, max: 2000, what: CONNECTION });

/** Feedback and notify-me forms: 200 per hour per IP, 10 per hour per email. */
export const publicFormIpLimiter = limiter({ windowMs: HOUR, max: 200, what: CONNECTION });
export const publicFormLimiter = limiter({
  windowMs: HOUR, max: 10, what: 'Too many submissions',
  who: (req) => bodyContact('email')(req) ?? bodyContact('notifyEmail')(req),
});

/**
 * Admin login: 10 failed attempts per 15 minutes for one email from one IP.
 * Successful logins do not count.
 */
export const adminLoginLimiter = limiter({
  windowMs: 15 * MINUTE, max: 10, what: 'Too many failed logins', failuresOnly: true,
  who: (req) => `${ipKey(req)}|${String(req.body?.email ?? '').toLowerCase()}`,
});

/**
 * Clicks on a referral link: 10 per hour per visitor and code are counted. More are answered as
 * usual, so the visitor notices nothing, but not counted.
 */
export const referralClickLimiter = rateLimit({
  windowMs: HOUR,
  limit: 10,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${String(req.body?.code ?? '').toUpperCase().trim()}`,
  handler: (_req, res) => { res.json({ ok: true }); },
  skip: rateLimitsOff,
});
