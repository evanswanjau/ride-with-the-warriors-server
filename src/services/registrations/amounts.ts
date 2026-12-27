import type { Prisma } from '../../generated/client/index.js';

/** What the entry costs in whole KES: the price quoted (with a bike), else its riders' total. */
export function amountDue(entry: { pricing: Prisma.JsonValue; totalAmount: number }): number {
    const quoted = (entry.pricing as { totalAmount?: number } | null)?.totalAmount;
    return Math.round(Number(quoted ?? entry.totalAmount ?? 0));
}
