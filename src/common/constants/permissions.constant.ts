/**
 * Permission codes enforced by logistics-dispatch-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  MANIFEST_ASSIGN: 'dispatch:manifest_assign',
  TRIP_OVERRIDE: 'dispatch:trip_override',
  GATE_CHECK: 'dispatch:gate_check',
  TRIP_RELEASE: 'dispatch:trip_release',
  TRIP_READ: 'trip:read',
  DRIVER_RUN_VIEW: 'trip:driver_run_view',
  ODOMETER_LOG: 'trip:odometer_log',
  POD_UPLOAD: 'delivery:pod_upload',
  CHEQUE_PHOTO_UPLOAD: 'delivery:cheque_photo_upload',
  CASH_COLLECT: 'delivery:cash_collect',
  FLEET_MANAGE: 'logistics:fleet_manage',
  YARD_MANAGE: 'logistics:yard_manage',
  TRANSFER: 'inventory:transfer',
  SETTINGS_MANAGE: 'admin:settings:manage',
  STAFF_HANDOVER: 'staff:handover',
  HANDOVER_FORCE: 'admin:roles:manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
