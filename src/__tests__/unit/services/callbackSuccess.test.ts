import { describe, it, expect } from 'vitest';
import { callbackResult } from '../../../routes/dtbCallbacks.js';

describe('reading the bank\'s answer', () => {
    it.each([
        ['SUCCESS', '200', 'paid'], ['success', undefined, 'paid'], [0, undefined, 'paid'], ['0', undefined, 'paid'], [undefined, '200', 'paid'], [undefined, 200, 'paid'],
        // The status wins over the code: a failure sent with code 200 is not a payment.
        ['FAILURE', '200', 'failed'], ['FAILED', 200, 'failed'], ['FAILURE', '400', 'failed'], [1032, undefined, 'failed'], [undefined, '400', 'failed'], ['CANCELLED', '200', 'failed'],
        // Not an answer yet.
        ['PENDING', '200', 'waiting'], ['PROCESSING', undefined, 'waiting'],
    ])('status %s with code %s is %s', (status, code, result) => {
        expect(callbackResult(status, code)).toBe(result);
    });
});
