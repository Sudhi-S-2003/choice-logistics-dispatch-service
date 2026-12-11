/**
 * Permission codes enforced by logistics-dispatch-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  // Parked Kafka events (0.2.0 F8, N1): read with the settings' view, replayed or dismissed with their manage
  PARKED_EVENTS_VIEW: 'admin:settings:view',
  PARKED_EVENTS_MANAGE: 'admin:settings:manage',
  MANIFEST_ASSIGN: 'dispatch:manifest_assign',
  TRIP_OVERRIDE: 'dispatch:trip_override',
  GATE_CHECK: 'dispatch:gate_check',
  TRIP_RELEASE: 'dispatch:trip_release',
  TRIP_READ: 'trip:read',
  DRIVER_RUN_VIEW: 'trip:driver_run_view',
  // Who drives (0.2.0 D2-31b): held by DRIVER only. A helper sees the run sheet (DRIVER_RUN_VIEW) and is never a trip's driver
  DRIVE: 'trip:drive',
  ODOMETER_LOG: 'trip:odometer_log',
  POD_UPLOAD: 'delivery:pod_upload',
  CHEQUE_PHOTO_UPLOAD: 'delivery:cheque_photo_upload',
  CASH_COLLECT: 'delivery:cash_collect',
  FLEET_MANAGE: 'logistics:fleet_manage',
  YARD_MANAGE: 'logistics:yard_manage',
  // Add, edit, retire and service vehicles and keep their papers. Not logistics:fleet_manage, which the MD holds to read the board
  VEHICLE_MANAGE: 'logistics:vehicle_manage',
  TRANSFER: 'inventory:transfer',
  STAFF_HANDOVER: 'staff:handover',
  HANDOVER_FORCE: 'staff:handover_force', // The supervisor forcing a handover: the receiver need not be the caller
  // Not route guards: who the trip-return screen offers as the cash collector, and who is the counter itself
  TRIP_CASH_COLLECT: 'dispatch:trip_cash_collect',
  CASH_DESK_CLOSE: 'cash_desk:close',
} as const;

/** The supervisor's wildcard holds every code; both spellings are accepted everywhere, as PermissionsGuard does. */
export const isWildcard = (permissions: string[] | undefined): boolean => !!permissions && (permissions.includes('*') || permissions.includes('*.*'));

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
