import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { settlePayment } from '../services/payments.js';
import { appEnv } from '../config.js';

export const dtbCallbacksRouter = Router();

/**
 * Rejects callbacks that don't carry DTB_CALLBACK_SECRET (sent to DTB as the
 * `key` query param on UserCallback). The secret is mandatory in UAT and production:
 * src/config.ts refuses to start without it, and this check fails closed (503) if it
 * is missing anyway. Only local and test runs may skip it.
 */
export function verifyCallbackKey(req: Request, res: Response, next: NextFunction) {
    const secret = process.env.DTB_CALLBACK_SECRET;
    if (!secret) {
        const env = appEnv();
        if (env === 'uat' || env === 'production') {
            console.error('[DTB Callback] DTB_CALLBACK_SECRET is not set; callback refused');
            return res.status(503).json({ received: false, error: 'Callbacks are not configured' });
        }
        console.warn('[DTB Callback] DTB_CALLBACK_SECRET is not set — callback is NOT authenticated (local only)');
        return next();
    }
    const key = typeof req.query.key === 'string' ? req.query.key : '';
    const a = Buffer.from(key);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
        console.warn(`[DTB Callback] Rejected callback with invalid key from ${req.ip}`);
        return res.status(401).json({ received: false, error: 'Unauthorized' });
    }
    next();
}

const PAID_WORDS = ['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID', '0'];
const WAITING_WORDS = ['PENDING', 'PROCESSING', 'IN_PROGRESS', 'INITIATED', 'SUBMITTED'];

/**
 * What the bank's answer means. The status decides; the code counts only when there is no status
 * (`responseCode: "200"` next to `status: "FAILURE"` says the message is well formed, not that
 * the rider paid).
 */
export function callbackResult(status: unknown, code: unknown): 'paid' | 'failed' | 'waiting' {
    const word = status === undefined || status === null ? '' : String(status).trim().toUpperCase();
    if (word === '') return String(code) === '200' ? 'paid' : 'failed';
    if (PAID_WORDS.includes(word)) return 'paid';
    return WAITING_WORDS.includes(word) ? 'waiting' : 'failed';
}

/**
 * Unified DTB STK Push Callback Handler
 * POST /api/dtb/stkpush
 *
 * DTB Fiorano callback payload shape:
 * {
 *   "status": "SUCCESS" | "FAILURE",
 *   "responseCode": "200" | "400",
 *   "responseDescription": "...",
 *   "externalReference": "<the UUID we sent as TransactionRef>",
 *   "mnoReference": "...",
 *   "cbsReference": "...",
 *   "transactionId": "..."
 * }
 */
dtbCallbacksRouter.post('/stkpush', verifyCallbackKey, async (req, res) => {

    // DTB wraps in Body.stkCallback only for Safaricom direct; for Fiorano the body IS the payload.
    const callbackData = req.body.Body?.stkCallback || req.body.stkCallback || req.body;

    // DTB Fiorano uses "externalReference" as the key linking back to our TransactionRef
    const externalReference =
        callbackData.externalReference ||
        callbackData.ExternalReference ||
        callbackData.CheckoutRequestID ||
        callbackData.checkout_request_id;

    // Determine success: DTB uses status="SUCCESS" and responseCode="200"
    // `??`, not `||`: Daraja reports success as ResultCode 0, which is falsy.
    const rawStatus = callbackData.status ?? callbackData.ResultCode ?? callbackData.result_code;
    const rawCode = callbackData.responseCode || callbackData.ResponseCode;
    const result = callbackResult(rawStatus, rawCode);
    const isSuccess = result === 'paid';

    const resultDesc =
        callbackData.responseDescription ||
        callbackData.ResultDesc ||
        callbackData.result_desc ||
        callbackData.failure_reason ||
        req.body.message;

    // Daraja puts the M-Pesa receipt in CallbackMetadata.Item[{ Name, Value }].
    const metaItems: { Name?: string; Value?: unknown }[] = callbackData.CallbackMetadata?.Item ?? [];
    const darajaReceipt = metaItems.find(i => i.Name === 'MpesaReceiptNumber')?.Value;
    const mnoRef = callbackData.mnoReference || callbackData.MnoReference || (darajaReceipt ? String(darajaReceipt) : '');
    const cbsRef = callbackData.cbsReference || callbackData.CbsReference || '';

    // Checked against the Payment when present (see settlePayment); Daraja sends them in
    // CallbackMetadata, DTB as top-level fields if at all.
    const amount = callbackData.amount ?? callbackData.Amount ?? callbackData.TransAmount ?? metaItems.find(i => i.Name === 'Amount')?.Value ?? null;
    const phone = callbackData.phoneNumber ?? callbackData.PhoneNumber ?? callbackData.msisdn ?? callbackData.MSISDN ?? metaItems.find(i => i.Name === 'PhoneNumber')?.Value ?? null;

    console.log(
        `[DTB Callback] ExternalRef: ${externalReference}, Status: ${rawStatus}, Code: ${rawCode}, Result: ${result}`
    );

    if (!externalReference) {
        console.warn('[DTB Callback] Missing externalReference in payload');
        return res.json({ received: true, error: 'Missing externalReference' });
    }

    // Not the final answer: the payment stays open until that comes.
    if (result === 'waiting') return res.json({ received: true });

    try {
        const settled = await settlePayment({
            ref: String(externalReference),
            success: isSuccess,
            reason: isSuccess ? null : (resultDesc ?? null),
            receipt: mnoRef || null,
            mnoReference: mnoRef || null,
            cbsReference: cbsRef || null,
            amount: amount as number | string | null,
            phone: phone as string | number | null,
            source: 'callback',
            details: callbackData,
        });
        if (settled === 'unknown') {
            console.warn(`[DTB Callback] No payment found for externalReference: ${externalReference}${isSuccess ? '; kept for an admin' : ''}`);
            return res.json({ received: true, message: 'No record associated with this externalReference' });
        }
        // A flagged callback is acknowledged too: DTB must not retry it; an admin decides.
        return res.json({ received: true });
    } catch (err) {
        console.error('[DTB Callback] Processing Error:', err);
        return res.status(500).json({ error: 'Internal server error processing callback' });
    }
});
