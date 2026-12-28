/** "in a minute", "in 12 minutes", "in 2 hours": when a blocked person may try again. */
export function waitText(seconds: number): string {
    if (seconds <= 60) return 'in a minute';
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `in ${minutes} minutes`;
    const hours = Math.ceil(minutes / 60);
    return hours === 1 ? 'in an hour' : `in ${hours} hours`;
}

/** Whole seconds from now until `at`, never less than 1. */
export const secondsUntil = (at: Date, now = Date.now()) => Math.max(1, Math.ceil((at.getTime() - now) / 1000));
