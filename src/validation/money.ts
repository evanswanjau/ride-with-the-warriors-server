/** Checks shared by everything that takes an M-Pesa code or an amount. */
import { z } from 'zod';

/** Spaces and small letters are how people copy a code from an SMS, not mistakes. */
export const mpesaCode = z.string({ required_error: 'Enter the M-Pesa code, like TLS4ABC123' })
    .transform(v => v.replace(/\s+/g, '').toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{8,15}$/, 'Enter the M-Pesa code, like TLS4ABC123'));

export const wholeShillings = z.number({ invalid_type_error: 'Enter the amount in whole shillings', required_error: 'Enter the amount' })
    .int('Enter the amount in whole shillings').min(1, 'Enter the amount').max(10_000_000, 'Check the amount');
