/**
 * CSV for admin exports. Every value is quoted; values that a spreadsheet would run as a
 * formula (starting with = + - @ or a tab/return) get a leading apostrophe. Times are Kenyan:
 * "2027-07-04 08:30:00", which Excel reads as a date and time.
 */
export type CsvValue = string | number | boolean | Date | null | undefined;

export function csvCell(v: CsvValue): string {
    if (v === null || v === undefined) return '""';
    let s = v instanceof Date ? new Date(v.getTime() + 3 * 3600_000).toISOString().slice(0, 19).replace('T', ' ') : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
}

export function toCsv(header: string[], rows: CsvValue[][]): string {
    return [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
