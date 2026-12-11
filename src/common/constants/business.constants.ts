import { StopStatus, TripStatus } from '@prisma/client';
import { PERMISSIONS } from './permissions.constant';

/**
 * Choice ERP Logistics & Dispatch business constants.
 */

export const COMPANIES = ['CTL', 'FS'];
export const DEFAULT_COMPANY = 'CTL';

export const DOCUMENT_SERIES = {
  TRIP: 'TRIP',
} as const;

// Trips not yet closed or cancelled
export const ACTIVE_TRIP_STATUSES: TripStatus[] = ['LOADING', 'LOAD_CHECKED', 'STAGED', 'OUT_FOR_DELIVERY'];
// Before release: no invoices yet, stops can be freely changed
export const PRE_RELEASE_STATUSES: TripStatus[] = ['LOADING', 'LOAD_CHECKED'];

// A trip's driver can change only before the trip starts
export const BEFORE_START_STATUSES: TripStatus[] = ['LOADING', 'LOAD_CHECKED', 'STAGED'];

// Stops still occupying a seat on their trip
export const LIVE_STOP_STATUSES: StopStatus[] = ['PENDING', 'RECHECK', 'DELIVERED'];

// Order statuses (order-sales-service) eligible for vehicle assignment
export const ASSIGNABLE_ORDER_STATUSES = ['VERIFIED', 'RETURNED_TO_DEPOT'];
// Order statuses that mean the goods are not ready for the truck: the stop waits, and choice.order.verified releases it
export const NOT_LOADABLE_ORDER_STATUSES = ['DRAFT', 'PENDING_INVENTORY', 'RECHECK', 'CREDIT_HOLD', 'PRICE_HOLD', 'DISCREPANCY_FLAGGED'];

export const COLLECTION_MODES = ['CASH', 'UPI', 'CHEQUE'];

/**
 * Who may collect a driver's cash at the trip's return, and who is the billing counter itself, by permission. The demo
 * named roles (anyone but Billing and the MD); here a role is only a label for permissions, so a supervisor can grant
 * collecting to any role, and no rule reads a role's name.
 */
export const COLLECTOR_PERMISSION = PERMISSIONS.TRIP_CASH_COLLECT;
export const COUNTER_PERMISSION = PERMISSIONS.CASH_DESK_CLOSE;

// e-Way Bill Part B reason code for a change of vehicle that is neither a breakdown nor transhipment
export const EWB_PART_B_REASON_OTHER = '3';

export const VEHICLE_STATE_LABEL = {
  FREE: 'Free',
  LOADING: 'Loading',
  LOAD_CHECKED: 'Load checked',
  RELEASED: 'Released',
  ON_ROAD: 'On the road',
  IN_TRANSIT: 'Transfer in transit',
} as const;
export type VehicleState = keyof typeof VEHICLE_STATE_LABEL;

export const KAFKA_TOPICS = {
  LOGISTICS_TRIP_EVENTS: 'logistics-trip-events',
  ORDER_LIFECYCLE: 'order-lifecycle-events',
  SCAN_OCR_EVENTS: 'scan-ocr-events',
  INVENTORY_STOCK_EVENTS: 'inventory-stock-events',
} as const;

export const KAFKA_EVENTS = {
  TRIP_ASSIGNED: 'choice.logistics.trip_assigned',
  TRIP_LOAD_CHECKED: 'choice.logistics.trip_load_checked',
  LOAD_FLAGGED: 'choice.logistics.load_flagged',
  TRIP_RELEASED: 'choice.logistics.trip_released',
  TRIP_STARTED: 'choice.logistics.trip_started',
  DELIVERED: 'choice.logistics.delivered',
  STOP_ADDED: 'choice.logistics.stop_added',
  STOP_REMOVED: 'choice.logistics.stop_removed',
  STOP_UNASSIGNED: 'choice.logistics.stop_unassigned',
  STOP_MOVED: 'choice.logistics.stop_moved',
  STOPS_RESEQUENCED: 'choice.logistics.stops_resequenced',
  TRIP_CLOSED: 'choice.logistics.trip_closed',
  TRIP_DUTY_MOVED: 'choice.logistics.trip_duty_moved',
  // A trip's driver changed after assignment: { tripId, driverId, orderIds } (the orders on its live stops)
  TRIP_DRIVER_CHANGED: 'choice.logistics.trip_driver_changed',
  TRIP_CANCELLED: 'choice.logistics.trip_cancelled',
  ORDER_CREDIT_HOLD: 'choice.order.credit_hold',
  ORDER_CREDIT_REJECTED: 'choice.order.credit_rejected',
  TRANSFER_DISPATCHED: 'choice.inventory.transfer_dispatched',
  TRANSFER_RECEIVED: 'choice.inventory.transfer_received',
  ORDER_VERIFIED: 'choice.order.verified',
  ORDER_RECHECK_REQUESTED: 'choice.order.recheck_requested',
  ORDER_REVOKED: 'choice.order.revoked',
  ORDER_ADJUSTED: 'choice.order.adjusted',
  ORDER_PRICE_HOLD: 'choice.order.price_hold',
  ORDER_PRICE_APPROVED: 'choice.order.price_approved',
  ORDER_PRICE_REJECTED: 'choice.order.price_rejected',
  ORDER_CANCELLED: 'choice.order.cancelled',
  SCAN_POD_VERIFIED: 'choice.scan.pod_verified',
} as const;

export const ERROR_CODES = {
  TRIP_NOT_FOUND: 'TRIP_NOT_FOUND',
  TRIP_INVALID_STATE: 'TRIP_INVALID_STATE',
  TRIP_RELEASING: 'TRIP_RELEASING',
  // 0.2.0 step 5-11b: an order invoiced already goes out on its own e-Way Bill, and that one has expired: refused before any claim
  EWAY_BILL_EXPIRED_ON_STOP: 'EWAY_BILL_EXPIRED_ON_STOP',
  REQUEST_ID_REUSED: 'REQUEST_ID_REUSED',
  GATE_ROLE_REQUIRED: 'GATE_ROLE_REQUIRED',
  LOAD_CHECK_CLAIMED: 'LOAD_CHECK_CLAIMED',
  DUTY_HOLDER_CHANGED: 'DUTY_HOLDER_CHANGED',
  DUTY_MOVE_REFUSED: 'DUTY_MOVE_REFUSED',
  TRIP_STARTED: 'TRIP_STARTED',
  DRIVER_BUSY: 'DRIVER_BUSY',
  TRIP_NOT_LOAD_CHECKED: 'TRIP_NOT_LOAD_CHECKED',
  TRIP_HAS_PENDING_STOPS: 'TRIP_HAS_PENDING_STOPS',
  LOAD_CHECK_INCOMPLETE: 'LOAD_CHECK_INCOMPLETE',
  STOP_NOT_FOUND: 'STOP_NOT_FOUND',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  ORDER_NOT_ASSIGNABLE: 'ORDER_NOT_ASSIGNABLE',
  ORDER_ALREADY_ON_TRIP: 'ORDER_ALREADY_ON_TRIP',
  LINE_NOT_FOUND: 'LINE_NOT_FOUND',
  VEHICLE_NOT_FOUND: 'VEHICLE_NOT_FOUND',
  VEHICLE_UNAVAILABLE: 'VEHICLE_UNAVAILABLE',
  YARD_NOT_FOUND: 'YARD_NOT_FOUND',
  YARD_IN_USE: 'YARD_IN_USE',
  NOT_TRIP_DRIVER: 'NOT_TRIP_DRIVER',
  ODOMETER_INVALID: 'ODOMETER_INVALID',
  POD_PHOTO_MANDATORY: 'POD_PHOTO_MANDATORY',
  POD_GEOTAG_MANDATORY: 'POD_GEOTAG_MANDATORY',
  CHEQUE_PHOTO_MANDATORY: 'CHEQUE_PHOTO_MANDATORY',
  CHEQUE_DETAILS_REQUIRED: 'CHEQUE_DETAILS_REQUIRED',
  COLLECTION_MISMATCH: 'COLLECTION_MISMATCH',
  OVERRIDE_REASON_REQUIRED: 'OVERRIDE_REASON_REQUIRED',
  DOWNSTREAM_UNAVAILABLE: 'DOWNSTREAM_UNAVAILABLE',
  MEDIA_TOO_LARGE: 'MEDIA_TOO_LARGE',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  PHOTO_NOT_FOUND: 'PHOTO_NOT_FOUND',
  INVALID_COMPANY: 'INVALID_COMPANY',
  ORDER_OTHER_COMPANY: 'ORDER_OTHER_COMPANY',
  ROUTE_NAME_REQUIRED: 'ROUTE_NAME_REQUIRED',
  VEHICLE_BUSY: 'VEHICLE_BUSY',
  DRIVER_NOT_FOUND: 'DRIVER_NOT_FOUND',
  COLLECTOR_NOT_FOUND: 'COLLECTOR_NOT_FOUND',
  COLLECTOR_IS_DRIVER: 'COLLECTOR_IS_DRIVER',
  // Was COLLECTOR_MD: the rule now asks the collector's permissions, not whether they are the MD
  COLLECTOR_NOT_ALLOWED: 'COLLECTOR_NOT_ALLOWED',
  COLLECTOR_IS_BILLING: 'COLLECTOR_IS_BILLING',
  DUPLICATE_PRIORITY: 'DUPLICATE_PRIORITY',
  TRIP_EMPTY: 'TRIP_EMPTY',
  NOT_RELEASED: 'NOT_RELEASED',
  NOT_ON_ROAD: 'NOT_ON_ROAD',
  PAPERS_PENDING: 'PAPERS_PENDING',
  SUPERVISOR_ONLY: 'SUPERVISOR_ONLY',
  ALREADY_DELIVERED: 'ALREADY_DELIVERED',
  NOT_ON_TRIP: 'NOT_ON_TRIP',
  SAME_TRIP: 'SAME_TRIP',
  // A stop added or moved to a trip that already carries MAX_STOPS_PER_TRIP live stops (A6: the boards show that many)
  TRIP_FULL: 'TRIP_FULL',
  NOT_LOADING: 'NOT_LOADING',
  NOT_SHORT: 'NOT_SHORT',
  ORDER_LOCKED: 'ORDER_LOCKED',
  NOTHING_DUE: 'NOTHING_DUE',
  RECEIVER_REQUIRED: 'RECEIVER_REQUIRED',
  NAME_TAKEN: 'NAME_TAKEN',
  YARD_INACTIVE: 'YARD_INACTIVE',
  YARD_ACTIVE: 'YARD_ACTIVE',
  LAST_YARD: 'LAST_YARD',
  SAME_YARD: 'SAME_YARD',
  REASON_REQUIRED: 'REASON_REQUIRED',
  // Vehicle master (vehicles.service.ts)
  VEHICLE_EXISTS: 'VEHICLE_EXISTS',
  VEHICLE_RETIRED: 'VEHICLE_RETIRED',
  VEHICLE_ACTIVE: 'VEHICLE_ACTIVE',
  VEHICLE_IN_MAINTENANCE: 'VEHICLE_IN_MAINTENANCE',
  NOT_IN_MAINTENANCE: 'NOT_IN_MAINTENANCE',
  MAINTENANCE_NOT_FOUND: 'MAINTENANCE_NOT_FOUND',
  REG_NUMBER_INVALID: 'REG_NUMBER_INVALID',
  REG_NUMBER_LOCKED: 'REG_NUMBER_LOCKED',
  OWNER_NAME_REQUIRED: 'OWNER_NAME_REQUIRED',
  DOCUMENT_NOT_FOUND: 'DOCUMENT_NOT_FOUND',
  DOCUMENT_DATES_INVALID: 'DOCUMENT_DATES_INVALID',
  DATE_INVALID: 'DATE_INVALID',
} as const;
