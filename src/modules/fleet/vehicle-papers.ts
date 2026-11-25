import { Prisma, VehicleDocumentKind } from '@prisma/client';
import { businessToday, fromDbDate } from '../../common/utils/date.util';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** A paper in force: the latest validity of its kind. A renewal is a new paper, so older ones of the kind no longer count. */
export interface PaperInForce {
  id: string;
  kind: VehicleDocumentKind;
  number: string;
  validUntil: string;
  /** Run out before today (business date). */
  expired: boolean;
}

/** Days a paper counts as "due soon" on the vehicle list and the dispatch warning. */
export const PAPER_DUE_DAYS = 30;

/** The papers in force of each vehicle asked for, from the rows given (any order). Removed rows must already be left out. */
export function papersInForce(
  rows: { id: string; vehicleId: string; kind: VehicleDocumentKind; number: string; validUntil: Date }[],
  today: string = businessToday(),
): Map<string, PaperInForce[]> {
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = `${row.vehicleId}:${row.kind}`;
    const seen = latest.get(key);
    if (!seen || row.validUntil > seen.validUntil || (row.validUntil.getTime() === seen.validUntil.getTime() && row.id > seen.id)) latest.set(key, row);
  }
  const byVehicle = new Map<string, PaperInForce[]>();
  for (const row of latest.values()) {
    const validUntil = fromDbDate(row.validUntil)!;
    const paper: PaperInForce = { id: row.id, kind: row.kind, number: row.number, validUntil, expired: validUntil < today };
    byVehicle.set(row.vehicleId, [...(byVehicle.get(row.vehicleId) ?? []), paper]);
  }
  for (const papers of byVehicle.values()) papers.sort((a, b) => a.validUntil.localeCompare(b.validUntil) || a.kind.localeCompare(b.kind));
  return byVehicle;
}

/** The paper that runs out first (already run out first), or null when the vehicle has none on record. */
export function nextPaperDue(papers: PaperInForce[] | undefined): PaperInForce | null {
  return papers?.[0] ?? null;
}

/** The latest paper of each kind, on [vehicleId, kind, validUntil desc, id desc]: renewals of years past are not read. */
export const LATEST_PAPER = (vehicleId: Prisma.Sql) => Prisma.sql`
  unnest(enum_range(NULL::"VehicleDocumentKind")) AS k(kind) CROSS JOIN LATERAL (
    SELECT d.id, d."vehicleId", d.kind, d.number, d."validUntil" FROM vehicle_documents d
     WHERE d."vehicleId" = ${vehicleId} AND d.kind = k.kind AND d."removedAt" IS NULL
     ORDER BY d."validUntil" DESC, d.id DESC
     LIMIT 1) p`;

/** Reads the papers in force of these vehicles: at most one of each kind. */
export async function readPapersInForce(db: Reader, vehicleIds: string[], today: string = businessToday()): Promise<Map<string, PaperInForce[]>> {
  if (vehicleIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ id: string; vehicleId: string; kind: VehicleDocumentKind; number: string; validUntil: Date }[]>`
    SELECT p.id, p."vehicleId", p.kind::text AS kind, p.number, p."validUntil"
      FROM unnest(${vehicleIds}::text[]) AS v(id) CROSS JOIN ${LATEST_PAPER(Prisma.sql`v.id`)}
     LIMIT ${vehicleIds.length * Object.keys(VehicleDocumentKind).length}`;
  return papersInForce(rows, today);
}
