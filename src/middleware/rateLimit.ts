import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { UserRequest } from './userAuth.js';

/**
 * Per-IP limits are off in the test suite and when RATE_LIMITS_DISABLED=true
 * (local E2E runs log in many times from one machine). src/config.ts refuses
 * RATE_LIMITS_DISABLED in UAT and production. Tests that check a limiter set
 * RATE_LIMITS_FORCE=true.
 */
export const rateLimitsOff = () =>
  process.env.RATE_LIMITS_FORCE !== 'true' &&
  (process.env.NODE_ENV === 'test' || process.env.RATE_LIMITS_DISABLED === 'true');

// Limits per internet address are wide on purpose: a whole office, or thousands of phones on one
// mobile network, share an address. They only stop programs. What protects a person or a
// phone number is counted per phone, email or account (services/otpService.ts for login codes).

const limit = (windowMs: number, max: number, message: string, keyGenerator?: (req: Request) => string) => rateLimit({
  windowMs,
  limit: max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'TOO_MANY_REQUESTS', message } },
  skip: rateLimitsOff,
  ...(keyGenerator ? { keyGenerator } : {}),
});

const HOUR = 60 * 60 * 1000;
const QUARTER = 15 * 60 * 1000;
const perAccount = (req: Request) => `account:${(req as UserRequest).account?.id}`;

/** Asking for a login code: 1,000 per hour per IP (and 8 per 10 minutes per phone or email). */
export const loginStartLimiter = limit(HOUR, 1000, 'Too many attempts. Please try again later.');

/** Entering a login code: 2,000 per 15 minutes per IP (and 5 guesses per code). */
export const loginVerifyLimiter = limit(QUARTER, 2000, 'Too many attempts. Please try again later.');

/** Changing the account's phone or email: 20 per hour per account. */
export const contactLimiter = limit(HOUR, 20, 'Too many attempts. Please try again later.', perAccount);

/** Buying raffle tickets: 20 purchases per minute per account. */
export const raffleRateLimiter = limit(60 * 1000, 20, 'Too many raffle purchase attempts. Please try again after a minute.', perAccount);

/** Contact form: 30 per hour per IP. */
export const enquiryLimiter = limit(HOUR, 30, 'Too many messages. Please try again in an hour, or call 0703 752 118.');

/** Donations (create and pay) and pay-link prompts: 200 per 15 minutes per IP. */
export const donationLimiter = limit(QUARTER, 200, 'Too many donation attempts. Please try again later.');

/** Price quotes, invite pages and pay-link pages (asked again and again while paying): 2,000 per 15 minutes per IP. */
export const quoteLimiter = limit(QUARTER, 2000, 'Too many requests. Please wait a few minutes and try again.');

/** Feedback and notify-me forms: 200 per hour per IP. */
export const publicFormLimiter = limit(HOUR, 200, 'Too many submissions. Please try again later.');

/**
 * Admin login: 10 failed attempts per 15 minutes for one email from one IP.
 * Successful logins do not count.
 */
export const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${String(req.body?.email ?? '').toLowerCase()}`,
  message: {
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many failed logins. Please wait 15 minutes and try again.'
    }
  },
  skip: rateLimitsOff,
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
