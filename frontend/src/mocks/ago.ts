/** ISO timestamp `minutes` before now — keeps seeded "4m ago"-style data fresh on every load. */
export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
