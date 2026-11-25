/**
 * Bounds on what one statement is given (the paging audit, 24 Nov 2026). An IN list is one bind per value: past 32,767 the
 * statement fails, and long before that it is planned badly. test/bounded-queries.ts checks that every IN list in the
 * service is fixed in the code, a filter the DTO bounds, or goes through inList.
 */
export const MAX_IN = 1_000;

/** The values of an IN list, at most MAX_IN of them. More is a fault in the code that built it: read them in chunks. */
export function inList<T>(values: T[]): T[] {
  if (values.length > MAX_IN) throw new Error(`An IN list of ${values.length} values: at most ${MAX_IN}, read them in chunks`);
  return values;
}

/** The values in runs of at most `size`, in order. */
export function chunks<T>(values: T[], size: number = MAX_IN): T[][] {
  const out: T[][] = [];
  for (let n = 0; n < values.length; n += size) out.push(values.slice(n, n + size));
  return out;
}

/** Reads the rows of any number of keys, one statement per MAX_IN distinct keys, one after another (a transaction has one connection). */
export async function inChunks<K, R>(keys: K[], read: (run: K[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (const run of chunks([...new Set(keys)])) out.push(...(await read(run)));
  return out;
}
