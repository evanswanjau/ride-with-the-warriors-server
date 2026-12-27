import { Prisma } from '../generated/client/index.js';

/**
 * SQL: joins that give each payment `p` its event year as PAYMENT_YEAR (its entry, donation, bike
 * hire or first ticket). Joins, not a subquery per payment: on the 2026 data the recent-payments
 * query went from about 90 ms to 20 ms (docs/PHASE7_LOAD_AND_SPEED.md).
 */
export const PAYMENT_YEAR_JOIN = Prisma.sql`
    LEFT JOIN "RegistrationGroup" pyg ON pyg."id" = p."registrationGroupId"
    LEFT JOIN "Donation" pyd ON pyd."id" = p."donationId"
    LEFT JOIN "BikeHire" pyb ON pyb."id" = p."bikeHireId"
    LEFT JOIN LATERAL (
        SELECT MIN(t."eventYear") AS "eventYear" FROM "PaymentRaffleTicket" j JOIN "RaffleTicket" t ON t."id" = j."raffleTicketId" WHERE j."paymentId" = p."id"
    ) pyt ON TRUE`;
export const PAYMENT_YEAR = Prisma.sql`COALESCE(pyg."eventYear", pyd."eventYear", pyb."eventYear", pyt."eventYear")`;
