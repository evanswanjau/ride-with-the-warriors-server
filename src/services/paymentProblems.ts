/**
 * Payments that need someone's attention, for the admin Overview and the Payments list
 * (GET /admin/payments?problem=...). One row per thing being paid for, by its newest prompt:
 *   FLAGGED  money came in but does not match, or could not do its job (`problem`: paid twice, for
 *            something cancelled or gone, too little, too much); waits for an admin's decision
 *   FAILED   tried to pay and it did not go through
 *   EXPIRED  the prompt was never answered
 * Left out: anything since paid or cancelled, prompts followed by a newer one, and mismatches an
 * admin already rejected. Every raffle or donation try makes a new ticket or donation, so those
 * are followed by phone number; entries and bike hires by the entry or hire itself.
 */
import { Prisma } from '../generated/client/index.js';
import { prisma } from '../storage/prisma.js';
import { PAYMENT_YEAR } from './paymentYear.js';

export const PROBLEM_KINDS = ['FLAGGED', 'FAILED', 'EXPIRED'] as const;
export type ProblemKind = typeof PROBLEM_KINDS[number];

export interface PaymentProblem {
    id: string;
    kind: ProblemKind;
    name: string | null;
    phone: string | null;
    amount: number;
    /** What went wrong, in plain words. */
    reason: string;
    purpose: string | null;
    /** Set when the payment is PAID but could not do its job (services/paymentEffects.ts). */
    problem: string | null;
    /** The rider to open, for entries and bike hires. */
    registrationId: string | null;
    createdAt: Date;
}

interface Row extends Omit<PaymentProblem, 'reason'> {
    failureReason: string | null;
    flagReason: string | null;
}

const kes = (n: unknown) => `KES ${Number(n).toLocaleString('en-KE')}`;

/** "AMOUNT_MISMATCH: expected {"amount":2000}, received {"amount":1500}" (services/payments.ts) -> plain words. */
function mismatch(flagReason: string | null): string {
    const parts = /expected (\{.*?\}), received (\{.*?\})$/.exec(flagReason ?? '');
    try {
        if (parts) {
            const [want, got] = [JSON.parse(parts[1]), JSON.parse(parts[2])];
            if (got.amount !== undefined) return `Paid ${kes(got.amount)}, not ${Number(want.amount).toLocaleString('en-KE')}`;
            if (got.phone !== undefined) return `Paid from another number, ${got.phone}`;
        }
    } catch { /* a cut-off reason: say it in general below */ }
    return 'Payment does not match what was asked';
}

/** The gateway's own wording varies; anything not listed here is said in general. */
const FAILURES: [RegExp, string][] = [
    [/cancel/i, 'Cancelled the M-Pesa prompt'],
    [/insufficient|balance/i, 'Not enough money in M-Pesa'],
    [/initiator|pin/i, 'Wrong M-Pesa PIN'],
    [/limit/i, 'Over their M-Pesa limit'],
    [/timeout|timed out|reach/i, 'Phone could not be reached'],
];

const MONEY_PROBLEMS: Record<string, string> = {
    DUPLICATE: 'Paid twice',
    CANCELLED: 'Paid for something cancelled',
    NO_ITEM: 'Paid for something that was deleted',
    SHORT: 'Paid less than the price',
    EXTRA: 'Paid more than the price',
};

export function plainReason(p: Pick<Row, 'kind' | 'failureReason' | 'flagReason'> & { problem?: string | null }): string {
    if (p.problem) return MONEY_PROBLEMS[p.problem] ?? 'Needs a decision';
    if (p.kind === 'FLAGGED') return mismatch(p.flagReason);
    if (p.kind === 'EXPIRED') return 'Prompt not answered';
    return FAILURES.find(([words]) => words.test(p.failureReason ?? ''))?.[1] ?? 'M-Pesa did not complete the payment';
}

export async function paymentProblems(year: number | undefined): Promise<PaymentProblem[]> {
    const rows = await prisma.$queryRaw<Row[]>`
        WITH tries AS (
            SELECT p.*, ROW_NUMBER() OVER (
                PARTITION BY CASE
                    WHEN p."bikeHireId" IS NOT NULL THEN 'bike:' || p."bikeHireId"
                    WHEN p."donationId" IS NOT NULL THEN 'donation:' || COALESCE(p."phone", p."donationId")
                    WHEN p."purposeType" = 'RAFFLE' THEN 'raffle:' || COALESCE(p."phone", p."id")
                    WHEN p."riderShare" THEN 'share:' || p."registrationId"
                    ELSE 'entry:' || COALESCE(p."registrationGroupId", p."id")
                END ORDER BY p."createdAt" DESC, p."id") AS nth
            FROM "Payment" p
            ${year ? Prisma.sql`WHERE ${PAYMENT_YEAR} = ${year}` : Prisma.empty}
        )
        SELECT t."id", CASE WHEN t."state" = 'PAID' THEN 'FLAGGED' ELSE t."state"::text END AS kind, t."problem", t."purposeType"::text AS purpose, t."registrationId", t."createdAt",
               COALESCE(t."amountKes", ROUND(t."amount"))::int AS amount, t."failureReason", t."flagReason",
               COALESCE(t."phone", r."phoneNumber", d."phone", k."phoneNumber") AS phone,
               NULLIF(TRIM(COALESCE(r."firstName" || ' ' || r."lastName", d."name", k."firstName" || ' ' || k."lastName")), '') AS name
        FROM tries t
        LEFT JOIN "Registration" r ON r."id" = t."registrationId"
        LEFT JOIN "RegistrationGroup" g ON g."id" = t."registrationGroupId"
        LEFT JOIN "Donation" d ON d."id" = t."donationId"
        LEFT JOIN "BikeHire" b ON b."id" = t."bikeHireId"
        LEFT JOIN LATERAL (
            SELECT rt."firstName", rt."lastName", rt."phoneNumber", rt."state"
            FROM "PaymentRaffleTicket" j JOIN "RaffleTicket" rt ON rt."id" = j."raffleTicketId"
            WHERE j."paymentId" = t."id" LIMIT 1
        ) k ON TRUE
        WHERE t."state" = 'FLAGGED'
           OR (t."state" = 'PAID' AND t."problem" IS NOT NULL AND t."problemResolvedAt" IS NULL)
           OR (t."state" IN ('FAILED', 'EXPIRED') AND t.nth = 1
               AND COALESCE(t."failureReason", '') NOT LIKE 'Rejected by admin%'
               AND CASE
                   WHEN t."bikeHireId" IS NOT NULL THEN b."status" = 'PENDING'
                   WHEN t."donationId" IS NOT NULL THEN d."status" <> 'PAID'
                   WHEN t."purposeType" = 'RAFFLE' THEN k."state" = 'UNPAID'
                   WHEN t."riderShare" THEN r."status" = 'UNPAID'
                   ELSE g."status" = 'UNPAID'
               END)
        ORDER BY t."createdAt" DESC`;
    return rows.map(({ failureReason, flagReason, ...p }) => ({ ...p, reason: plainReason({ kind: p.kind, failureReason, flagReason, problem: p.problem }) }));
}
