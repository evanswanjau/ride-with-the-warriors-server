import { describe, it, expect } from 'vitest';
import { idNumberString, isIdNumber } from '../../../validation/idNumber.js';
import { draftRiderSchema } from '../../../validation/draftSchemas.js';

describe('ID numbers', () => {
    it('take a national ID (4 to 10 digits) or a passport number (6 to 12 letters and digits)', () => {
        for (const ok of ['1234', '1234567890', 'A12345', 'AK1234567', 'AB1234567890', '123456789012']) expect(isIdNumber(ok)).toBe(true);
        for (const bad of ['123', 'A1234', 'AB12345678901', '1234567890123', 'AB-12345', 'ab12345']) expect(isIdNumber(bad)).toBe(false);
    });

    it('are stored upper case without spaces', () => {
        expect(idNumberString().parse(' ak 123 4567 ')).toBe('AK1234567');
        expect(idNumberString().parse('')).toBe('');
    });

    it('a draft rider takes a passport number; an empty one is cleared', () => {
        const base = { firstName: 'Ada', lastName: 'Lovelace' };
        expect(draftRiderSchema.parse({ ...base, idNumber: 'a1234567' }).idNumber).toBe('A1234567');
        expect(draftRiderSchema.parse({ ...base, idNumber: '' }).idNumber).toBeNull();
        expect(draftRiderSchema.safeParse({ ...base, idNumber: 'AB-1' }).success).toBe(false);
    });
});
