/** A name as it is stored and shown: trimmed, single spaces. */
export const cleanName = (name: string): string => name.trim().replace(/\s+/g, ' ');

/** What makes two names the same one (P6 rule 1): trimmed, single spaces, lower case. Unique in the database. */
export const nameKey = (name: string): string => cleanName(name).toLowerCase();
