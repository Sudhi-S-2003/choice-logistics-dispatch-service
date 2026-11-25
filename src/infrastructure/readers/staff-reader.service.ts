import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inChunks } from '../../common/utils/bounded';
import { createReadPool, Pool, readQuery } from './pg-reader';

export interface StaffMember {
  id: string;
  name: string;
  isActive: boolean;
  /** What the person's roles grant, together. Rules read these; a role's name is only a label and is not read here */
  permissions: string[];
  /** The books the person may work in */
  companies: string[];
}

export interface OpenHandover {
  handoverId: string;
  companyId: string;
  kind: string;
  tripId: string | null;
  fromUserId: string;
  toUserId: string;
}

/** "Suresh Kumar (Driver)" reads "Suresh Kumar" in a sentence. */
export const shortName = (name: string) => name.split(' (')[0];

const COLUMNS = 'user_id, name, is_active, permissions, companies';

const toMember = (r: any): StaffMember => ({
  id: r.user_id,
  name: r.name,
  isActive: !!r.is_active,
  permissions: r.permissions ?? [],
  companies: r.companies ?? [],
});

/**
 * Reads auth-staff-service through its contract views: who a person is, and which handovers are open.
 */
@Injectable()
export class StaffReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(StaffReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = createReadPool(this.logger, config.get<string>('AUTH_READ_DATABASE_URL'), 'logistics-dispatch-service', Number(config.get<string>('READ_POOL_MAX', '10')));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findPeople(ids: string[]): Promise<Map<string, StaffMember>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const rows = await inChunks(unique, (run) =>
      readQuery<any>(this.pool, 'choice_auth_db', `SELECT ${COLUMNS} FROM v_staff_directory WHERE user_id = ANY($1::text[]) LIMIT $2`, [run, run.length]),
    );
    return new Map(rows.map((r) => [r.user_id, toMember(r)]));
  }

  /** Active staff, for the assign dialog. Staff are shared between the companies. */
  async activeStaff(): Promise<StaffMember[]> {
    const rows = await readQuery<any>(this.pool, 'choice_auth_db', `SELECT ${COLUMNS} FROM v_staff_directory WHERE is_active ORDER BY name, user_id LIMIT 500`, []);
    return rows.map(toMember);
  }

  /** Names only make a screen or a sentence easier to read, so a directory outage never stops the work: the id is shown instead. */
  async namesOf(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    try {
      const people = await this.findPeople(ids.filter((id): id is string => !!id));
      return new Map([...people.values()].map((p) => [p.id, shortName(p.name)]));
    } catch {
      return new Map();
    }
  }

  async findOpenHandover(handoverId: string): Promise<OpenHandover | null> {
    const rows = await readQuery<any>(
      this.pool,
      'choice_auth_db',
      `SELECT handover_id, company_id, kind, trip_id, from_user_id, to_user_id FROM v_open_handovers WHERE handover_id = $1 LIMIT 1`,
      [handoverId],
    );
    const r = rows[0];
    return r ? { handoverId: r.handover_id, companyId: r.company_id, kind: r.kind, tripId: r.trip_id, fromUserId: r.from_user_id, toUserId: r.to_user_id } : null;
  }
}
