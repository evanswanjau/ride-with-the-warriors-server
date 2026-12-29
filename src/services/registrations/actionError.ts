/** A refusal of something an admin or rider asked for; routes answer with its status and code. */
export class RegistrationActionError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}
