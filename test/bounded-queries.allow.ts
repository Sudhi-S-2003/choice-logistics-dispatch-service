const MASTER = 'a master: people add its rows one at a time, so it may keep numbered pages with a total';
const MASTER_COUNT = 'a count of a master, not of a table that grows';
const SHALLOW = 'the skip is a compositeKeyset one, at most MAX_SKIP';

/** Queries bounded another way, by file:function:kind: how many, and why each is bounded. */
export const ALLOWED: Record<string, [number, string]> = {
  // Masters
  'src/modules/fleet/fleet.service.ts:listVehicles:skip': [1, `the vehicles: ${MASTER}`],
  'src/modules/fleet/fleet.service.ts:listVehicles:count': [1, MASTER_COUNT],
  'src/modules/fleet/fleet.service.ts:board:skip': [1, `the vehicles: ${MASTER}`],
  'src/modules/fleet/fleet.service.ts:board:count': [1, MASTER_COUNT],
  'src/modules/fleet/fleet.service.ts:listYards:skip': [1, `the yards: ${MASTER}`],
  'src/modules/fleet/fleet.service.ts:listYards:count': [1, MASTER_COUNT],
  'src/modules/fleet/fleet.service.ts:listYards:relation-count': [1, 'the vehicles parked at each yard: adds up the vehicles, a master'],
  'src/modules/fleet/fleet.service.ts:assertUnused:count': [1, MASTER_COUNT],
  'src/modules/fleet/fleet.service.ts:lockYards:sql': [1, 'a lock: reads no table'],
  'src/modules/fleet/vehicles.service.ts:expiring:offset': [1, 'one paper of each kind of each vehicle in service: the fleet bounds it'],

  // Numbered pages of a table that grows: refused past MAX_SKIP
  'src/modules/trips/open-trips.ts:openTripPageSql:offset': [1, SHALLOW],
  'src/modules/trips/open-trips.ts:loadingTripPageSql:offset': [1, SHALLOW],
  'src/infrastructure/readers/order-reader.service.ts:pageOrders:offset': [1, SHALLOW],
  'src/modules/fleet/fleet.service.ts:vehicleLocations:offset': [1, 'the skip is at most MAX_SKIP (assertShallow)'],
  'src/common/dto/bounded-list.ts:boundedList:in': [1, 'the ids of one page, at most its limit (100)'],

  // One thing's own rows
  'src/modules/security/security.service.ts:markLoaded:count': [2, 'the lines of one stop'],
  'src/modules/trips/trip-core.service.ts:assertFree:sql': [1, 'a lock: reads no table'],
  'src/modules/health/health.controller.ts:readiness:sql': [1, 'reads no table'],
};
