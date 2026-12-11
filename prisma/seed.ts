import { FuelType, PrismaClient, VehicleDocumentKind, VehicleStatus, YardKind, TripStatus } from '@prisma/client';
import { nameKey } from '../src/common/utils/name-key.util';
import { seedId } from './seed-ids';

const prisma = new PrismaClient();

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
// A DATE column's value, `days` from today (negative: in the past)
const dateIn = (days: number) => new Date(`${new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000Z`);

const yards = [
  { id: seedId('yard-01-chackai'), name: 'Chackai Yard', kind: YardKind.PARKING },
  { id: seedId('yard-02-pettah'), name: 'Pettah Depot', kind: YardKind.PARKING },
  { id: seedId('bay-01'), name: 'Gate Staging Bay 1', kind: YardKind.STAGING_BAY },
  { id: seedId('bay-02'), name: 'Gate Staging Bay 2', kind: YardKind.STAGING_BAY },
  { id: seedId('bay-03'), name: 'Gate Staging Bay 3 (Chilled)', kind: YardKind.STAGING_BAY },
];

const vehicles = [
  { id: seedId('veh-tata-ace'), regNumber: 'KL-01-BR-7567', model: 'Tata Ace Gold', payloadCapacity: 750, currentOdometer: 48250, currentYardId: seedId('yard-01-chackai'), fuelType: FuelType.DIESEL },
  { id: seedId('veh-dost'), regNumber: 'KL-01-CD-2231', model: 'Ashok Leyland Dost+', payloadCapacity: 1500, currentOdometer: 63410, currentYardId: seedId('yard-01-chackai'), fuelType: FuelType.DIESEL },
  { id: seedId('veh-eicher-reefer'), regNumber: 'KL-22-AF-9087', model: 'Eicher Pro 2049 Reefer', payloadCapacity: 2500, currentOdometer: 91877, currentYardId: seedId('yard-02-pettah'), fuelType: FuelType.DIESEL },
  { id: seedId('veh-bolero-pickup'), regNumber: 'KL-01-AZ-4410', model: 'Mahindra Bolero Pik-Up', payloadCapacity: 1300, currentOdometer: 120540, currentYardId: seedId('yard-02-pettah'), status: VehicleStatus.MAINTENANCE, fuelType: FuelType.DIESEL },
];

// Each vehicle's papers in force. The Dost's PUC has run out and the reefer's insurance is due within the month, so the
// vehicles page and the assign dialog show both warnings on staging
const papers: { vehicleId: string; kind: VehicleDocumentKind; number: string; from: number; until: number }[] = [
  ...[seedId('veh-tata-ace'), seedId('veh-dost'), seedId('veh-eicher-reefer'), seedId('veh-bolero-pickup')].flatMap((vehicleId, n) => [
    { vehicleId, kind: VehicleDocumentKind.RC, number: `RC-KL-${4410 + n}`, from: -1800, until: 3600 },
    { vehicleId, kind: VehicleDocumentKind.FITNESS, number: `FC-${7700 + n}`, from: -200, until: 530 },
    { vehicleId, kind: VehicleDocumentKind.PERMIT, number: `GP-KL-${2200 + n}`, from: -300, until: 1460 },
  ]),
  { vehicleId: seedId('veh-tata-ace'), kind: VehicleDocumentKind.INSURANCE, number: 'POL-UI-88213', from: -120, until: 245 },
  { vehicleId: seedId('veh-dost'), kind: VehicleDocumentKind.INSURANCE, number: 'POL-UI-88214', from: -60, until: 305 },
  { vehicleId: seedId('veh-eicher-reefer'), kind: VehicleDocumentKind.INSURANCE, number: 'POL-NI-50177', from: -345, until: 20 },
  { vehicleId: seedId('veh-bolero-pickup'), kind: VehicleDocumentKind.INSURANCE, number: 'POL-NI-50178', from: -90, until: 275 },
  { vehicleId: seedId('veh-tata-ace'), kind: VehicleDocumentKind.PUC, number: 'PUC-KL01-3391', from: -100, until: 80 },
  { vehicleId: seedId('veh-dost'), kind: VehicleDocumentKind.PUC, number: 'PUC-KL01-3392', from: -190, until: -10 },
  { vehicleId: seedId('veh-eicher-reefer'), kind: VehicleDocumentKind.PUC, number: 'PUC-KL22-1180', from: -40, until: 140 },
  { vehicleId: seedId('veh-bolero-pickup'), kind: VehicleDocumentKind.PUC, number: 'PUC-KL01-3395', from: -30, until: 150 },
];

async function main() {
  console.log('Starting database seed for logistics-dispatch-service...');

  for (const y of yards) {
    await prisma.yard.upsert({ where: { id: y.id }, update: {}, create: { ...y, nameKey: nameKey(y.name) } });
  }
  console.log(`Seeded ${yards.length} yards & staging bays`);

  for (const v of vehicles) {
    await prisma.vehicle.upsert({ where: { id: v.id }, update: {}, create: v });
  }
  console.log(`Seeded ${vehicles.length} delivery vehicles`);

  for (const [n, p] of papers.entries()) {
    const id = seedId(`vdoc-${String(n + 1).padStart(3, '0')}`);
    await prisma.vehicleDocument.upsert({
      where: { id },
      update: {},
      create: { id, vehicleId: p.vehicleId, kind: p.kind, number: p.number, validFrom: dateIn(p.from), validUntil: dateIn(p.until), createdBy: seedId('usr-arun') },
    });
  }
  console.log(`Seeded ${papers.length} vehicle papers`);

  // The Bolero is in the workshop: its open stay, so it can be brought back from the vehicles page
  await prisma.vehicleMaintenance.upsert({
    where: { id: seedId('vmnt-001') },
    update: {},
    create: { id: seedId('vmnt-001'), vehicleId: seedId('veh-bolero-pickup'), reason: 'Clutch plate and brake pads', startedAt: daysAgo(3), startedBy: seedId('usr-arun'), startOdometer: 120540, expectedBackOn: dateIn(4), workshop: 'Pettah Motors' },
  });

  // Historical closed trip matching order-sales seed ord-2026-0005 (delivered, invoiced FW-05601/26-27)
  if (!(await prisma.deliveryTrip.findUnique({ where: { id: seedId('trip-0041') } }))) {
    await prisma.deliveryTrip.create({
      data: {
        id: seedId('trip-0041'),
        tripNumber: 'TRIP-2026-0041',
        vehicleId: seedId('veh-tata-ace'),
        driverId: seedId('usr-suresh'),
        routeName: 'Route 3: Statue & East Fort',
        status: TripStatus.TRIP_CLOSED,
        assignedBy: seedId('usr-anjali'),
        loadCheckedBy: seedId('usr-vinod'),
        loadCheckedAt: daysAgo(2),
        securityId: seedId('usr-vinod'),
        releasedBy: seedId('usr-anjali'),
        releasedAt: daysAgo(2),
        stagingBayId: seedId('bay-01'),
        takenFromYardId: seedId('yard-01-chackai'),
        recordedYardId: seedId('yard-01-chackai'),
        parkedAtYardId: seedId('yard-01-chackai'),
        startOdometer: 48228,
        endOdometer: 48250,
        totalDistance: 22,
        cashCollected: 0,
        upiCollected: 0,
        chequeCollected: 0,
        startedAt: daysAgo(2),
        closedAt: daysAgo(2),
        createdAt: daysAgo(3),
        stops: {
          create: [
            {
              orderId: seedId('ord-2026-0005'),
              priority: 1,
              status: 'DELIVERED',
              orderNo: 'ORD-2026-0005',
              customerId: seedId('cust-001'),
              customerName: 'Hotel Royal Suites',
              customerPhone: '+91 98470 22334',
              customerAddress: 'MG Road, Statue Junction, Statue, 695001',
              customerGstin: '32AABCR1234F1Z1',
              customerStateCode: '32',
              distanceKm: 6,
              paymentMode: 'CREDIT',
              grandTotal: 6090,
              collectable: 0,
              invoiceNo: 'FW-05601/26-27',
              deliveredAt: daysAgo(2),
              lines: {
                create: [{ orderLineId: seedId('oi-008'), sku: 'CTL1001', itemName: 'Chicken Breast Boneless 2kg', uom: 'Pack', qty: 10, loaded: true, loadedBy: seedId('usr-vinod'), loadedAt: daysAgo(2) }],
              },
            },
          ],
        },
      },
    });
    const stop = await prisma.tripStop.findUniqueOrThrow({ where: { tripId_orderId: { tripId: seedId('trip-0041'), orderId: seedId('ord-2026-0005') } } });
    await prisma.proofOfDelivery.create({
      data: {
        stopId: stop.id,
        tripId: seedId('trip-0041'),
        orderId: seedId('ord-2026-0005'),
        driverId: seedId('usr-suresh'),
        receiverName: 'Front office store',
        podPhotoUrl: '/media/trip-TRIP-2026-0041/pod-ORD-2026-0005.jpeg',
        geoLat: 8.4977,
        geoLng: 76.9497,
        notes: 'Signed & stamped by stores',
        deliveredAt: daysAgo(2),
      },
    });
    await prisma.vehicleHistory.createMany({
      data: [
        { vehicleId: seedId('veh-tata-ace'), eventType: 'TRIP_ASSIGNED', tripId: seedId('trip-0041'), byUserId: seedId('usr-anjali'), at: daysAgo(3) },
        { vehicleId: seedId('veh-tata-ace'), eventType: 'TRIP_STARTED', tripId: seedId('trip-0041'), fromYardId: seedId('yard-01-chackai'), odometer: 48228, byUserId: seedId('usr-suresh'), at: daysAgo(2) },
        { vehicleId: seedId('veh-tata-ace'), eventType: 'TRIP_CLOSED', tripId: seedId('trip-0041'), toYardId: seedId('yard-01-chackai'), odometer: 48250, byUserId: seedId('usr-suresh'), reason: '22.0 km', at: daysAgo(2) },
      ],
    });
    console.log('Seeded historical trip TRIP-2026-0041');
  }

  // Keep the trip series ahead of the seeded trips
  await prisma.documentSequence.upsert({ where: { key: 'TRIP:CTL:2026' }, update: {}, create: { key: 'TRIP:CTL:2026', lastValue: 44 } });

  console.log('logistics-dispatch-service seed completed successfully!');
}

// Demo data. A real deployment never loads it: the test server opts in by name
if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
  console.error('Refused: this seed loads demo data and NODE_ENV=production. Set ALLOW_DEMO_SEED=true only on a test server.');
  process.exit(1);
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
