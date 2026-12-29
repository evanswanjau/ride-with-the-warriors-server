/** "Ready to open": what must be in place before registration for a year opens (admin Events page). */
import { prisma } from '../storage/prisma.js';
import { ANNOUNCEMENT_YEAR } from './announcementHold.js';
import { circuitsForYear } from './circuits.js';
import type { EventRow } from './events.js';
import { parseBibRange } from './numbering.js';

export type ReadinessCheck = { key: 'date' | 'place' | 'riderCap' | 'circuits' | 'prices' | 'bibRanges' | 'announcements'; ok: boolean; message: string };

export async function readiness(event: EventRow): Promise<{ ready: boolean; checks: ReadinessCheck[] }> {
    const [circuits, prices] = await Promise.all([
        circuitsForYear(event.year),
        prisma.pricingCategory.findMany({ where: { eventYear: event.year }, orderBy: { regRange: 'asc' } }),
    ]);

    const unpriced = circuits.flatMap(c => c.entryTypes
        .filter(t => !prices.some(p => p.circuitId === c.slug && p.type === t.toLowerCase() && p.price > 0))
        .map(t => `${c.title} (${t.toLowerCase()})`));

    const ranges = prices.map(p => ({ name: p.categoryName, range: parseBibRange(p.regRange) }));
    const badRanges = ranges.filter(r => !r.range).map(r => `${r.name} has no usable range`);
    ranges.forEach((a, i) => ranges.slice(i + 1).forEach((b) => {
        if (a.range && b.range && a.range.prefix === b.range.prefix && a.range.start <= b.range.end && b.range.start <= a.range.end) {
            badRanges.push(`${a.name} and ${b.name} share numbers`);
        }
    }));

    const check = (key: ReadinessCheck['key'], ok: boolean, good: string, bad: string): ReadinessCheck => ({ key, ok, message: ok ? good : bad });
    const checks = [
        check('date', !!event.date, 'The ride date is set.', 'Set the ride date. Ages and categories are counted on it.'),
        check('place', !!event.location?.trim(), 'The place is set.', 'Set the place. Tickets and messages show it.'),
        check('riderCap', event.riderCap !== null, `The limit is ${event.riderCap?.toLocaleString('en-KE')} riders.`, 'Set the most riders you can take.'),
        check('circuits', circuits.length > 0, `${circuits.length} circuits are set up.`, 'This year has no circuits.'),
        check('prices', prices.length > 0 && unpriced.length === 0, 'Every circuit has its prices.', unpriced.length ? `No price for: ${unpriced.join(', ')}.` : 'This year has no prices.'),
        check('bibRanges', badRanges.length === 0, 'Bib numbers are set up.', `Bib numbers need fixing: ${badRanges.join('; ')}.`),
    ];
    // Only the year the announcements are written for.
    if (event.year === ANNOUNCEMENT_YEAR) {
        checks.push(check('announcements', event.announcementsOn || !!event.openingSentAt,
            'The opening-day message goes out by itself.', 'The opening-day message is switched off. Turn on announcements to send it.'));
    }
    return { ready: checks.every(c => c.ok), checks };
}
