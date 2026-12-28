/**
 * Prices and dates of an entry's riders (pure; no database). A team's price is split evenly over
 * its members (the first ones take any remainder); a family rider pays their category's price.
 */
import type { PricingResult } from '../pricing.js';
import { parseDob } from '../riderProfiles.js';

/** Splits a whole-KES total over n riders; the first riders take the remainder. */
export function splitEvenly(total: number, n: number): number[] {
    const base = Math.floor(total / n);
    const rest = total - base * n;
    return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

/** Price per rider of each family category, from the quote's line items. */
export function familyPrices(pricing: PricingResult): Record<'cubs' | 'champs' | 'tigers', number> {
    const out = { cubs: 0, champs: 0, tigers: 0 };
    for (const item of pricing.lineItems) {
        const cat = item.category?.toLowerCase();
        const each = (item.count ?? 0) > 0 ? item.amount / item.count! : 0;
        if (cat === 'cubs') out.cubs = each;
        else if (cat === 'champs') out.champs = each;
        else if (cat === 'parent') out.tigers = each;
    }
    return out;
}

/** The date column of a rider: dob as a real date (null when it is not one). */
export const dobDateOf = (dob: string | null) => parseDob(dob);
