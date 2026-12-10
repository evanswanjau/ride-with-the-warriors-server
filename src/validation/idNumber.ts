/**
 * A rider's ID number: a Kenyan national ID (4 to 10 digits) or a passport number (6 to 12
 * letters and digits). Spaces are removed and letters made upper case before it is checked
 * and stored, so duplicate checks compare like with like ("ak 123 456" is stored "AK123456").
 */
import { z } from 'zod';
import { normaliseIdNumber } from '../services/riderProfiles.js';

export const ID_NUMBER_MESSAGE = 'Enter a national ID (4 to 10 digits) or a passport number (6 to 12 letters and digits)';

const NATIONAL_ID = /^\d{4,10}$/;
const PASSPORT = /^[A-Z0-9]{6,12}$/;

/** True for a normalised national ID or passport number. */
export const isIdNumber = (v: string) => NATIONAL_ID.test(v) || PASSPORT.test(v);

/** A string field: normalised, then checked. '' stays '' for the caller to treat as empty. */
export const idNumberString = () => z.string().max(40)
    .transform(normaliseIdNumber)
    .refine(v => v === '' || isIdNumber(v), ID_NUMBER_MESSAGE);
