import { describe, expect, it } from 'vitest';
import PDFDocument from 'pdfkit';
import { bibQrUrl, fitBibNumber, fitFooterText, generateBibPdf, registerBibFonts, type BibEntry } from '../../../services/bibPdfService.js';

const bib = (i: number): BibEntry => ({ id: `${7000 + i}`, firstName: 'Ann', lastName: 'Rider', category: 'Blitz Team', hexColor: '#336633', circuitId: 'blitz', teamName: 'Falcons', type: 'team', eventYear: 2027 });

describe('bib PDF', () => {
    it("the code on a bib opens that rider's check-in", () => {
        expect(bibQrUrl('https://example.com/rwtw/', { ...bib(1), id: '7001-3' })).toBe('https://example.com/rwtw/admin/checkin?year=2027&search=7001-3');
    });

    describe('fitting', () => {
        const doc = new PDFDocument({ size: 'A4', margin: 0 });
        registerBibFonts(doc);
        const mm = 72 / 25.4;

        // "10000-12": a team past a full range (numbering.ts, overflowBib) with a two-digit rider.
        it.each(['1', '7001', '8888', '7001-3', 'C1000', 'T10000', '10000-12'])('number %s fills the bib and stays inside it', id => {
            const { width, capH } = fitBibNumber(doc, id);
            expect(width).toBeLessThanOrEqual(190 * mm + 0.1);
            expect(capH).toBeLessThanOrEqual(90.5 * mm * 0.8 + 0.1);
            expect(Math.max(width / (190 * mm), capH / (90.5 * mm * 0.8))).toBeCloseTo(1, 2);
        });

        it('footer text stops before the QR code', () => {
            const qrLeft = 595.28 - 30 - (30 * mm - 4.5);
            doc.font('ExtraBold');
            expect(fitFooterText(doc, 'ANN RIDER', 13.5)).toBe('ANN RIDER');
            for (const name of ['OLUWASEUN BARTHOLOMEW-CHRISTOPHER WANJIKU-FEATHERSTONEHAUGH', 'W'.repeat(120)]) {
                const text = fitFooterText(doc, name, 13.5);
                expect(30 + doc.widthOfString(text)).toBeLessThan(qrLeft);
                expect(text.endsWith('...')).toBe(name.startsWith('WW'));
            }
        });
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
