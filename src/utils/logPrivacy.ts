/**
 * What the server writes to its log never holds a whole phone number or email address, whoever
 * writes it: our own lines, a provider's error text, a database error. Installed once, at start.
 */
import { format } from 'util';

const EMAIL = /([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
/** 0712345678, 254712345678, +254712345678; not part of a longer number or an id. */
const PHONE = /(?<![\w-])(?:\+?254|0)[17]\d{5}(\d{3})(?![\w-])/g;

export const privateText = (text: string) => text.replace(EMAIL, '$1***@$2').replace(PHONE, '***$1');

/** Makes a console write private text only. */
export function keepLogPrivate(target: Pick<Console, 'log' | 'info' | 'warn' | 'error'> = console) {
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
        const write = target[method].bind(target);
        target[method] = (...args: unknown[]) => write(privateText(format(...args)));
    }
}
