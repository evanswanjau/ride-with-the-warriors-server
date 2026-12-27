import { describe, expect, it } from 'vitest';
import { bibQrUrl, generateBibPdf, type BibEntry } from '../../../services/bibPdfService.js';

const bib = (i: number): BibEntry => ({ id: `${7000 + i}`, firstName: 'Ann', lastName: 'Rider', category: 'Blitz Team', hexColor: '#336633', circuitId: 'blitz', teamName: 'Falcons', type: 'team', eventYear: 2027 });

describe('bib PDF', () => {
    it("the code on a bib opens that rider's check-in", () => {
        expect(bibQrUrl('https://example.com/rwtw/', { ...bib(1), id: '7001-3' })).toBe('https://example.com/rwtw/admin/checkin?year=2027&search=7001-3');
    });

    it('lets other work run while it makes 600 bibs', async () => {
        await generateBibPdf([bib(0)], 'https://example.com'); // fonts loaded once
        let last = Date.now(), longest = 0, turns = 0;
        const timer = setInterval(() => { longest = Math.max(longest, Date.now() - last); last = Date.now(); turns++; }, 5);
        const seen: number[] = [];
        const pdf = await generateBibPdf(Array.from({ length: 600 }, (_, i) => bib(i)), 'https://example.com', n => seen.push(n));
        clearInterval(timer);
        expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
        expect(pdf.toString('latin1').match(/\/Type \/Page\b/g)).toHaveLength(300);
        expect(seen[seen.length - 1]).toBe(600);
        expect(turns).toBeGreaterThan(20);
        expect(longest).toBeLessThan(250);
    }, 60_000);
});
