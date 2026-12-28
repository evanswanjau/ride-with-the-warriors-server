/** The shared look of every email: 2027 colours and fonts, safe when a mail app ignores web fonts. */
import { describe, it, expect } from 'vitest';
import { formatBulkEmailBody, getEmailTemplate, renderButton, renderEyebrow, renderFacts, renderFields, renderHeading, renderIdBlock, renderText } from '../../../services/emailLayout.js';

const fontsIn = (html: string) => [...html.matchAll(/font-family: ([^;}]+)/g)].map(m => m[1]);

describe('the shared email look', () => {
    const html = getEmailTemplate(
        renderEyebrow('Now') + renderHeading('Hello') + renderText('Words') + renderIdBlock('Bib', '7001-3') + renderButton('https://x.example', 'Pay now'),
        'Title', 'Preview',
    );

    it('uses the 2027 fonts, each with a font every device has', () => {
        expect(html).toContain('family=Public+Sans');
        expect(html).toContain('family=Unbounded');
        for (const font of fontsIn(html)) expect(font).toMatch(/Arial.*sans-serif/);
        expect(html).not.toMatch(/Barlow|Courier/);
    });

    it('sets no text below 13px', () => {
        const sizes = [...html.replace(/display:none;font-size:1px/, '').matchAll(/font-size: ?(\d+)px/g)].map(m => Number(m[1]));
        expect(Math.min(...sizes)).toBeGreaterThanOrEqual(13);
    });

    it('never fixes a width a phone cannot show', () => {
        // The 600 is for Outlook only, inside its own comment.
        expect(html.replace(/<!--\[if mso\]>[\s\S]*?<!\[endif\]-->/g, '')).not.toMatch(/width="600"/);
        expect(html).toContain('max-width: 600px');
    });

    it('marks an unpaid amount with amber, and a bib with green', () => {
        const due = renderIdBlock('Amount Due', 'KES 1,000', undefined, true);
        expect(due).toContain('#e08a00');
        expect(due).not.toMatch(/#1f6b3a|#477537/);
        expect(renderIdBlock('Bib', '7001-3')).not.toContain('#e08a00');
        expect(renderEyebrow('Action Required', true)).toContain('#e08a00');
    });

    it('says why it was sent, unless that is left out', () => {
        expect(html).toContain('You received this because');
        expect(getEmailTemplate('', 'T', '', undefined, '')).not.toContain('You received this because');
    });

    it('puts facts under each other on a phone, and keeps typed line breaks', () => {
        const facts = renderFacts([{ label: 'A', value: '1' }, { label: 'B', value: '2' }]);
        expect(facts.match(/class="stack/g)).toHaveLength(2);
        expect(facts.match(/class="stack last"/g)).toHaveLength(1);
        expect(renderFields([{ label: 'M', value: 'a\nb', long: true }])).toContain('white-space: pre-wrap');
    });

    it("links the admin's own links and nothing else they typed", () => {
        const body = formatBulkEmailBody('Hi <b>Ada</b>,\nsee https://x.example/a.');
        expect(body).toMatch(/^Hi &lt;b&gt;Ada&lt;\/b&gt;,<br>see <a href="https:\/\/x\.example\/a" [^>]*>https:\/\/x\.example\/a<\/a>\.$/);
    });
});
