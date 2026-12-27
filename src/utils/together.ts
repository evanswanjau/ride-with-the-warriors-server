/**
 * Runs `work` for every item, a few at a time. For queuing thousands of messages: one by one takes
 * minutes, all at once would use up the database connections that payments need.
 */
export async function together<T>(items: readonly T[], work: (item: T) => Promise<unknown>, atOnce = 5): Promise<void> {
    const next = items.values();
    await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
        for (const item of next) await work(item);
    }));
}
