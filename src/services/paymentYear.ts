import { Prisma } from '../generated/client/index.js';

/** SQL: the event year of a payment `p`. The database fills it when the payment is made, and it stays when the item is deleted. */
export const PAYMENT_YEAR = Prisma.sql`p."eventYear"`;
