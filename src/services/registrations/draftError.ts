/** A refusal about an entry, answered as is: { error: { code, message, details } }. */
export class DraftError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: Record<string, unknown>) {
        super(message);
    }
}
