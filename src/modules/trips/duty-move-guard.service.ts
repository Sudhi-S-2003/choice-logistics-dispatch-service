import { ForbiddenException, Injectable } from '@nestjs/common';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';

/**
 * A duty moves only as the close of a real handover. auth-staff-service calls the owner's route with the caller's token
 * while the request is still open, so the request is read here: same duty, same trip, same two people. The caller must be
 * its named receiver, or the supervisor forcing it. Naming yourself on this route without a request gets nowhere.
 */
@Injectable()
export class DutyMoveGuardService {
  constructor(private readonly staff: StaffReaderService) {}

  async assertBackedByHandover(user: RequestUser, kind: 'LOAD_CHECK' | 'TRIP', tripId: string, companyId: string, dto: { fromUserId: string; toUserId: string; handoverId: string }) {
    const perms = user.permissions ?? [];
    const forcing = perms.includes('*') || perms.includes('*.*') || perms.includes(PERMISSIONS.HANDOVER_FORCE);
    if (dto.toUserId !== user.id && !forcing) {
      throw new ForbiddenException({ error: ERROR_CODES.DUTY_MOVE_REFUSED, message: 'Only the receiver accepts a handover; only the supervisor forces one.' });
    }
    const open = await this.staff.findOpenHandover(dto.handoverId);
    if (!open || open.kind !== kind || open.tripId !== tripId || open.companyId !== companyId || open.fromUserId !== dto.fromUserId || open.toUserId !== dto.toUserId) {
      throw new ForbiddenException({ error: ERROR_CODES.DUTY_MOVE_REFUSED, message: 'No open handover asks for this move.' });
    }
  }
}
