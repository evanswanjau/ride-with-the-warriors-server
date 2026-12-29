import PDFDocument from 'pdfkit';
import path from 'path';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Public Sans: static cuts (PDFKit cannot use variable fonts); licence in assets/OFL-publicsans.txt.
const asset = (file: string) => path.join(__dirname, '../assets', file);
const FONT_NUMBER           = asset('BarlowCondensed-Bold.ttf');
const FONT_BOLD             = asset('PublicSans-Bold.ttf');
const FONT_EXTRABOLD        = asset('PublicSans-ExtraBold.ttf');
const FONT_EXTRABOLD_ITALIC = asset('PublicSans-ExtraBoldItalic.ttf');

// Unit converters matching pdfService.ts convention
const mm = (v: number) => v * 2.83465;   // mm → pt
const px = (v: number) => v * 0.75;      // css-px → pt  (96dpi → 72dpi)

// A4 / A5 dimensions
const A4_W   = mm(210);           // 595.28 pt
const A4_H   = mm(297);           // 841.89 pt
const BIB_H  = A4_H / 2;         // A5 half = 420.945 pt (148.5 mm)
const BAND_H = mm(28);            // top color band  (mirrors .color-band { height: 28mm })
const FOOT_H = mm(30);            // footer height   (mirrors .bib-footer { height: 30mm })
const CONT_H = BIB_H - BAND_H - FOOT_H;  // middle content area = 90.5 mm = 256.54 pt
const H_PAD  = px(40);           // footer horizontal padding (mirrors `padding: 0 40px`)
const QR_BOX = FOOT_H - px(6);   // white square of the QR code: as big as the footer allows
const TEXT_W = A4_W - H_PAD * 2 - QR_BOX - px(16);  // footer text stops short of the QR code
const NUM_W  = A4_W - mm(2.5) * 2;   // the number never comes closer than 2.5 mm to the bib's edges

/** The parts of PDFKit's internal font object we read for glyph metrics. */
type PdfKitFont = { unitsPerEm?: number; ascender?: number; capHeight?: number };

export interface BibEntry {
    id: string;
    firstName: string;
    lastName: string;
    category: string;
    hexColor: string;
    circuitId: string;
    teamName?: string | null;
    type: string;
    /** The ride it is for, printed beside the name of the event. */
    eventYear: number;
}

/** The code on a bib: opens the rider at the check-in desk (an admin page: others only see a login). */
export const bibQrUrl = (siteUrl: string, bib: Pick<BibEntry, 'id' | 'eventYear'>) =>
    `${siteUrl.replace(/\/$/, '')}/admin/checkin?year=${bib.eventYear}&search=${encodeURIComponent(bib.id)}`;

/** Lets payments and everything else have a turn. */
const breathe = () => new Promise<void>(resolve => setImmediate(resolve));

/** One A4 page per two bibs. The page is given back to the server after every one. */
export async function generateBibPdf(
    bibs: BibEntry[],
    siteUrl: string,
    onProgress?: (processed: number, total: number) => void,
): Promise<Buffer> {
    const doc = new PDFDocument({
        size: 'A4',
        margin: 0,
        info: { Title: `RWTW ${bibs[0]?.eventYear ?? ''} – Race Bibs`, Author: 'Ride With The Warriors' },
    });
    const chunks: Buffer[] = [];
    const finished = new Promise<Buffer>((resolve, reject) => {
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
    });

    registerBibFonts(doc);

    for (let first = 0; first < bibs.length; first += 2) {
        if (first > 0) doc.addPage();
        const pair = bibs.slice(first, first + 2);
        pair.forEach((bib, slot) => renderBib(doc, bib, bibQrUrl(siteUrl, bib), slot * BIB_H));

        // Dashed cut line between the two A5 halves (only when page is full)
        if (pair.length === 2) {
            doc.save()
               .dash(mm(1), { space: mm(1) })
               .strokeColor('#cccccc')
               .lineWidth(0.5)
               .moveTo(0, BIB_H)
               .lineTo(A4_W, BIB_H)
               .stroke()
               .restore();
        }
        onProgress?.(Math.min(first + 2, bibs.length), bibs.length);
        await breathe();
    }
    doc.end();
    return finished;
}

export function registerBibFonts(doc: PDFKit.PDFDocument) {
    doc.registerFont('Number', FONT_NUMBER);
    doc.registerFont('Bold', FONT_BOLD);
    doc.registerFont('ExtraBold', FONT_EXTRABOLD);
    doc.registerFont('ExtraBold-Italic', FONT_EXTRABOLD_ITALIC);
}

/**
 * Size of a bib number: 300pt up to 4 characters, smaller for longer ones, and smaller still only when
 * its measured width would come too near the edges. Leaves that font and size set.
 */
export function fitBibNumber(doc: PDFKit.PDFDocument, id: string): { size: number; width: number; capH: number } {
    const usual = px(id.length <= 4 ? 400 : Math.max(160, Math.floor(1600 / id.length)));
    const usualWidth = doc.font('Number').fontSize(usual).widthOfString(id);
    const size = usualWidth > NUM_W ? usual * NUM_W / usualWidth : usual;
    doc.fontSize(size);
    const { unitsPerEm = 1000, capHeight = 700 } = (doc as unknown as { _font: PdfKitFont })._font;
    return { size, width: doc.widthOfString(id), capH: size * capHeight / unitsPerEm };
}

/** Footer text that stays clear of the QR code: a little smaller when long, then cut with "...". Leaves the size set. */
export function fitFooterText(doc: PDFKit.PDFDocument, text: string, size: number): string {
    const width = doc.fontSize(size).widthOfString(text);
    if (width <= TEXT_W) return text;
    doc.fontSize(Math.max(size * 0.75, size * TEXT_W / width));
    let cut = text;
    while (cut && doc.widthOfString(cut === text ? cut : `${cut}...`) > TEXT_W) cut = cut.slice(0, -1).trimEnd();
    return cut === text ? text : `${cut}...`;
}

/** Draws a QR code as shapes: sharp at any size, and quicker than a picture. */
function drawQr(doc: PDFKit.PDFDocument, text: string, x: number, y: number, size: number) {
    const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const cell = size / modules.size;
    for (let row = 0; row < modules.size; row++) {
        for (let col = 0; col < modules.size; col++) {
            if (!modules.get(row, col)) continue;
            const from = col;
            while (col + 1 < modules.size && modules.get(row, col + 1)) col++;
            doc.rect(x + from * cell, y + row * cell, (col - from + 1) * cell, cell);
        }
    }
    doc.fill('#000000');
}

function renderBib(
    doc: PDFKit.PDFDocument,
    bib: BibEntry,
    qrText: string,
    y: number,       // top of this A5 bib in pt
): void {

    // ── Top color band ──────────────────────────────────────────────────────────
    doc.rect(0, y, A4_W, BAND_H).fill(bib.hexColor);

    // ── Bib number ──────────────────────────────────────────────────────────────
    const { size: fontSizePt, width: numW, capH } = fitBibNumber(doc, bib.id);
    doc.fillColor('#000000');

    // Read real font metrics from the loaded TTF via PDFKit's internal font ref.
    // Digits are lining figures (cap-top → baseline, no descenders), so we centre
    // only that visible range — not the full line box which includes descender space.
    const f         = (doc as unknown as { _font: PdfKitFont })._font;
    const upm       = f.unitsPerEm || 1000;
    const asc       = f.ascender   || 900;
    const ascOffset = asc * fontSizePt / upm - capH; // gap above cap inside line-box

    const contStart = y + BAND_H;
    // Place line-box so visible cap is centred in CONT_H:
    //   cap_top  = numY + ascOffset  = contStart + (CONT_H − capH) / 2
    //   cap_bot  = cap_top + capH    = contStart + (CONT_H + capH) / 2
    const numY      = contStart + (CONT_H - capH) / 2 - ascOffset;

    // PDFKit auto-pages when (y + font_line_height) > page.maxY(). For the second
    // A5 slot the large number's line metrics push past 841pt, triggering a spurious
    // page break. Extend maxY just for this one call by making the bottom margin
    // deeply negative, then restore it immediately after.
    const savedMarginBottom = doc.page.margins.bottom;
    (doc.page.margins as { bottom: number }).bottom = -(A4_H * 2);
    doc.text(bib.id, (A4_W - numW) / 2, numY, { lineBreak: false });
    (doc.page.margins as { bottom: number }).bottom = savedMarginBottom;

    // ── Footer background ───────────────────────────────────────────────────────
    const footerY = y + BIB_H - FOOT_H;
    doc.rect(0, footerY, A4_W, FOOT_H).fill(bib.hexColor);

    // ── Footer text block (left side) ──────────────────────────────────────────
    // Mirrors: brand 24px ExtraBold / name 18px ExtraBold / category 13px Bold
    const brandSz = px(24);
    const nameSz  = px(18);
    const catSz   = px(13);
    const gap     = px(2);

    // Vertically center the three-line block inside the footer
    const textBlockH  = brandSz + gap + nameSz + gap + catSz;
    const textStartY  = footerY + (FOOT_H - textBlockH) / 2;

    const displayCat = bib.type === 'team'
        ? `${(bib.teamName || 'Team').substring(0, 25)} - ${bib.category}`
        : `${bib.circuitId} - ${bib.category}`;

    // Brand line — ExtraBold Italic white
    doc.font('ExtraBold-Italic').fillColor('#ffffff');
    doc.text(fitFooterText(doc, `RIDE WITH THE WARRIORS ${bib.eventYear}`, brandSz), H_PAD, textStartY, { lineBreak: false });

    // Name line — ExtraBold white
    doc.font('ExtraBold').fillColor('#ffffff');
    doc.text(
        fitFooterText(doc, `${bib.firstName} ${bib.lastName}`.toUpperCase(), nameSz),
        H_PAD,
        textStartY + brandSz + gap,
        { lineBreak: false },
    );

    // Category line — Bold, white 80% opacity (rgba(255,255,255,0.8) → fillColor + opacity)
    doc.save();
    doc.font('Bold').fillColor('#ffffff').fillOpacity(0.8);
    doc.text(
        fitFooterText(doc, displayCat.toUpperCase(), catSz),
        H_PAD,
        textStartY + brandSz + gap + nameSz + gap,
        { lineBreak: false },
    );
    doc.restore(); // resets opacity to 1

    // ── QR code (right side of footer) ─────────────────────────────────────────
    // The white frame is the quiet zone a scanner needs.
    const bgSize = QR_BOX;
    const qrPad  = px(8);
    const bgX    = A4_W - H_PAD - bgSize;
    const bgY    = footerY + (FOOT_H - bgSize) / 2;

    doc.roundedRect(bgX, bgY, bgSize, bgSize, px(8)).fill('#ffffff');
    drawQr(doc, qrText, bgX + qrPad, bgY + qrPad, bgSize - qrPad * 2);
}
