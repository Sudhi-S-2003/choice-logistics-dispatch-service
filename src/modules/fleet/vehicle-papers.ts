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

/**
 * The papers in force of each vehicle, grouped in the order read. The rows are readPapersInForce's: PostgreSQL keeps the latest of each
 * kind (LATEST_PAPER) and orders them by vehicle, then the first to run out, then kind.
 */
export function papersInForce(
  rows: { id: string; vehicleId: string; kind: VehicleDocumentKind; number: string; validUntil: Date }[],
  today: string = businessToday(),
): Map<string, PaperInForce[]> {
  const byVehicle = new Map<string, PaperInForce[]>();
  for (const row of rows) {
    const validUntil = fromDbDate(row.validUntil)!;
    const paper: PaperInForce = { id: row.id, kind: row.kind, number: row.number, validUntil, expired: validUntil < today };
    const papers = byVehicle.get(row.vehicleId);
    if (papers) papers.push(paper);
    else byVehicle.set(row.vehicleId, [paper]);
  }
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
     WHERE d."vehicleId" = ${vehicleId}::uuid AND d.kind = k.kind AND d."removedAt" IS NULL
     ORDER BY d."validUntil" DESC, d.id DESC
     LIMIT 1) p`;

/** Reads the papers in force of these vehicles: at most one of each kind. */
export async function readPapersInForce(db: Reader, vehicleIds: string[], today: string = businessToday()): Promise<Map<string, PaperInForce[]>> {
  if (vehicleIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ id: string; vehicleId: string; kind: VehicleDocumentKind; number: string; validUntil: Date }[]>`
    SELECT p.id, p."vehicleId", p.kind::text AS kind, p.number, p."validUntil"
      FROM unnest(${vehicleIds}::uuid[]) AS v(id) CROSS JOIN ${LATEST_PAPER(Prisma.sql`v.id`)}
     ORDER BY p."vehicleId", p."validUntil", p.kind::text COLLATE "C"
     LIMIT ${vehicleIds.length * Object.keys(VehicleDocumentKind).length}`;
  return papersInForce(rows, today);
}
