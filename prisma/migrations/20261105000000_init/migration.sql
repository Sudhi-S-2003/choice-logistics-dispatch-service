-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "TripStatus" AS ENUM ('LOADING', 'LOAD_CHECKED', 'STAGED', 'OUT_FOR_DELIVERY', 'TRIP_CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "VehicleStatus" AS ENUM ('AVAILABLE', 'ON_TRIP', 'MAINTENANCE');

-- CreateEnum
CREATE TYPE "VehicleOwnership" AS ENUM ('OWN', 'HIRED');

-- CreateEnum
CREATE TYPE "FuelType" AS ENUM ('DIESEL', 'PETROL', 'CNG', 'ELECTRIC');

-- CreateEnum
CREATE TYPE "VehicleDocumentKind" AS ENUM ('RC', 'INSURANCE', 'FITNESS', 'PERMIT', 'PUC', 'ROAD_TAX');

-- CreateEnum
CREATE TYPE "YardKind" AS ENUM ('PARKING', 'STAGING_BAY');

-- CreateEnum
CREATE TYPE "StopStatus" AS ENUM ('PENDING', 'RECHECK', 'DELIVERED', 'RETURNED_TO_DEPOT', 'REMOVED', 'MOVED');

-- CreateEnum
CREATE TYPE "VehicleEventType" AS ENUM ('TRIP_ASSIGNED', 'TRIP_STARTED', 'YARD_MISMATCH', 'TRIP_CLOSED', 'RELOCATED', 'TRANSFER_DISPATCHED', 'TRANSFER_RECEIVED', 'ADDED', 'EDITED', 'RETIRED', 'REINSTATED', 'MAINTENANCE_STARTED', 'MAINTENANCE_ENDED');

-- CreateEnum
CREATE TYPE "OverrideAction" AS ENUM ('ADD_STOP', 'REMOVE_STOP', 'MOVE_STOP', 'RESEQUENCE');

-- CreateTable
CREATE TABLE "vehicles" (
    "id" TEXT NOT NULL,
    "regNumber" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "payloadCapacity" DECIMAL(10,2) NOT NULL,
    "currentOdometer" DECIMAL(10,2) NOT NULL,
    "status" "VehicleStatus" NOT NULL DEFAULT 'AVAILABLE',
    "currentYardId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "retiredAt" TIMESTAMP(3),
    "retiredReason" TEXT,
    "ownership" "VehicleOwnership" NOT NULL DEFAULT 'OWN',
    "ownerName" TEXT,
    "fuelType" "FuelType",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_documents" (
    "id" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "kind" "VehicleDocumentKind" NOT NULL,
    "number" TEXT NOT NULL,
    "validFrom" DATE,
    "validUntil" DATE NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "removedAt" TIMESTAMP(3),
    "removedBy" TEXT,
    "removedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_maintenance" (
    "id" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedBy" TEXT NOT NULL,
    "startOdometer" DECIMAL(10,2) NOT NULL,
    "expectedBackOn" DATE,
    "endedAt" TIMESTAMP(3),
    "endedBy" TEXT,
    "endOdometer" DECIMAL(10,2),
    "workshop" TEXT,
    "cost" DECIMAL(12,2),
    "note" TEXT,

    CONSTRAINT "vehicle_maintenance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "yards" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "YardKind" NOT NULL DEFAULT 'PARKING',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "yards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_trips" (
    "id" TEXT NOT NULL,
    "tripNumber" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "vehicleId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "routeName" TEXT NOT NULL,
    "startOdometer" DECIMAL(10,2),
    "endOdometer" DECIMAL(10,2),
    "totalDistance" DECIMAL(10,2),
    "status" "TripStatus" NOT NULL DEFAULT 'LOADING',
    "assignedBy" TEXT NOT NULL,
    "loadCheckedBy" TEXT,
    "loadCheckedAt" TIMESTAMP(3),
    "releasedBy" TEXT,
    "releasedAt" TIMESTAMP(3),
    "securityId" TEXT,
    "collectorId" TEXT,
    "stagingBayId" TEXT,
    "takenFromYardId" TEXT,
    "recordedYardId" TEXT,
    "yardMismatch" BOOLEAN NOT NULL DEFAULT false,
    "parkedAtYardId" TEXT,
    "cashCollected" DECIMAL(12,2),
    "upiCollected" DECIMAL(12,2),
    "chequeCollected" DECIMAL(12,2),
    "startedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_trips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_stops" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "priority" INTEGER NOT NULL,
    "extraCharges" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "status" "StopStatus" NOT NULL DEFAULT 'PENDING',
    "orderNo" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT,
    "customerAddress" TEXT,
    "customerGstin" TEXT,
    "customerStateCode" TEXT,
    "distanceKm" DECIMAL(8,2),
    "paymentMode" TEXT NOT NULL,
    "grandTotal" DECIMAL(12,2) NOT NULL,
    "collectable" DECIMAL(12,2) NOT NULL,
    "isInterState" BOOLEAN NOT NULL DEFAULT false,
    "channel" TEXT,
    "seriesPrefix" TEXT,
    "invoiceNo" TEXT,
    "einvoice" JSONB,
    "ewayBill" JSONB,
    "statusNote" TEXT,
    "movedToTrip" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_stops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_stop_lines" (
    "id" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "orderLineId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "uom" TEXT NOT NULL,
    "qty" DECIMAL(12,3) NOT NULL,
    "loaded" BOOLEAN NOT NULL DEFAULT false,
    "loadedBy" TEXT,
    "loadedAt" TIMESTAMP(3),
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "flagIssue" TEXT,
    "flagReason" TEXT,
    "foundQty" DECIMAL(12,3),

    CONSTRAINT "trip_stop_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proofs_of_delivery" (
    "id" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "receiverName" TEXT NOT NULL,
    "podPhotoUrl" TEXT NOT NULL,
    "geo" TEXT,
    "geoLat" DECIMAL(9,6),
    "geoLng" DECIMAL(9,6),
    "notes" TEXT,
    "deliveredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "podVerifiedAt" TIMESTAMP(3),
    "podVerifiedBy" TEXT,
    "podDocumentId" TEXT,
    "sourceRequestId" TEXT,

    CONSTRAINT "proofs_of_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_collections" (
    "id" TEXT NOT NULL,
    "podId" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reference" TEXT,
    "bankName" TEXT,
    "chequeDate" DATE,
    "photoUrl" TEXT,

    CONSTRAINT "delivery_collections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_history" (
    "id" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "eventType" "VehicleEventType" NOT NULL,
    "tripId" TEXT,
    "fromYardId" TEXT,
    "toYardId" TEXT,
    "odometer" DECIMAL(10,2),
    "reason" TEXT,
    "byUserId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_override_logs" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "orderId" TEXT,
    "action" "OverrideAction" NOT NULL,
    "toTripId" TEXT,
    "reason" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_override_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_audit_logs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT,
    "action" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "tripId" TEXT,
    "fromTripId" TEXT,
    "orderId" TEXT,
    "vehicleId" TEXT,
    "yardId" TEXT,
    "transferId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_transfers" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "challanNo" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "route" TEXT,
    "takenFromYardId" TEXT,
    "recordedYardId" TEXT,
    "yardMismatch" BOOLEAN NOT NULL DEFAULT false,
    "parkedAtYardId" TEXT,
    "createdBy" TEXT NOT NULL,
    "receivedBy" TEXT,
    "dispatchedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3),

    CONSTRAINT "vehicle_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_sequences" (
    "key" TEXT NOT NULL,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_sequences_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "topic" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "headers" JSONB,
    "traceId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vehicles_regNumber_key" ON "vehicles"("regNumber");

-- CreateIndex
CREATE INDEX "vehicles_status_regNumber_idx" ON "vehicles"("status", "regNumber");

-- CreateIndex
CREATE INDEX "vehicles_currentYardId_idx" ON "vehicles"("currentYardId");

-- CreateIndex
CREATE INDEX "vehicles_active_regNumber_idx" ON "vehicles"("active", "regNumber");

-- CreateIndex
CREATE INDEX "vehicles_reg_number_trgm" ON "vehicles" USING GIN ("regNumber" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "vehicles_model_trgm" ON "vehicles" USING GIN ("model" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "vehicle_documents_vehicleId_kind_validUntil_idx" ON "vehicle_documents"("vehicleId", "kind", "validUntil" DESC);

-- CreateIndex
CREATE INDEX "vehicle_documents_validUntil_idx" ON "vehicle_documents"("validUntil");

-- CreateIndex
CREATE INDEX "vehicle_maintenance_vehicleId_startedAt_idx" ON "vehicle_maintenance"("vehicleId", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "vehicle_maintenance_endedAt_idx" ON "vehicle_maintenance"("endedAt");

-- CreateIndex
CREATE INDEX "yards_kind_active_idx" ON "yards"("kind", "active");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_trips_tripNumber_key" ON "delivery_trips"("tripNumber");

-- CreateIndex
CREATE INDEX "delivery_trips_companyId_status_createdAt_idx" ON "delivery_trips"("companyId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "delivery_trips_companyId_createdAt_id_idx" ON "delivery_trips"("companyId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "delivery_trips_companyId_driverId_status_idx" ON "delivery_trips"("companyId", "driverId", "status");

-- CreateIndex
CREATE INDEX "delivery_trips_driverId_createdAt_idx" ON "delivery_trips"("driverId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "delivery_trips_companyId_closedAt_idx" ON "delivery_trips"("companyId", "closedAt" DESC);

-- CreateIndex
CREATE INDEX "delivery_trips_driverId_status_idx" ON "delivery_trips"("driverId", "status");

-- CreateIndex
CREATE INDEX "delivery_trips_vehicleId_status_idx" ON "delivery_trips"("vehicleId", "status");

-- CreateIndex
CREATE INDEX "delivery_trips_vehicleId_startedAt_idx" ON "delivery_trips"("vehicleId", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "delivery_trips_stagingBayId_status_idx" ON "delivery_trips"("stagingBayId", "status");

-- CreateIndex
CREATE INDEX "delivery_trips_trip_number_trgm" ON "delivery_trips" USING GIN ("tripNumber" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "delivery_trips_route_name_trgm" ON "delivery_trips" USING GIN ("routeName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "trip_stops_orderId_status_idx" ON "trip_stops"("orderId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trip_stops_tripId_orderId_key" ON "trip_stops"("tripId", "orderId");

-- CreateIndex
CREATE INDEX "trip_stop_lines_orderLineId_idx" ON "trip_stop_lines"("orderLineId");

-- CreateIndex
CREATE UNIQUE INDEX "trip_stop_lines_stopId_orderLineId_key" ON "trip_stop_lines"("stopId", "orderLineId");

-- CreateIndex
CREATE UNIQUE INDEX "proofs_of_delivery_stopId_key" ON "proofs_of_delivery"("stopId");

-- CreateIndex
CREATE INDEX "proofs_of_delivery_tripId_idx" ON "proofs_of_delivery"("tripId");

-- CreateIndex
CREATE INDEX "proofs_of_delivery_orderId_idx" ON "proofs_of_delivery"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "proofs_of_delivery_driverId_sourceRequestId_key" ON "proofs_of_delivery"("driverId", "sourceRequestId");

-- CreateIndex
CREATE INDEX "delivery_collections_tripId_mode_idx" ON "delivery_collections"("tripId", "mode");

-- CreateIndex
CREATE INDEX "delivery_collections_podId_idx" ON "delivery_collections"("podId");

-- CreateIndex
CREATE INDEX "vehicle_history_vehicleId_eventType_at_idx" ON "vehicle_history"("vehicleId", "eventType", "at" DESC);

-- CreateIndex
CREATE INDEX "vehicle_history_eventType_at_idx" ON "vehicle_history"("eventType", "at" DESC);

-- CreateIndex
CREATE INDEX "vehicle_history_vehicleId_at_idx" ON "vehicle_history"("vehicleId", "at" DESC);

-- CreateIndex
CREATE INDEX "vehicle_history_tripId_idx" ON "vehicle_history"("tripId");

-- CreateIndex
CREATE INDEX "trip_override_logs_tripId_at_idx" ON "trip_override_logs"("tripId", "at");

-- CreateIndex
CREATE INDEX "trip_audit_logs_companyId_at_idx" ON "trip_audit_logs"("companyId", "at" DESC);

-- CreateIndex
CREATE INDEX "trip_audit_logs_at_id_idx" ON "trip_audit_logs"("at", "id");

-- CreateIndex
CREATE INDEX "trip_audit_logs_tripId_at_idx" ON "trip_audit_logs"("tripId", "at");

-- CreateIndex
CREATE INDEX "trip_audit_logs_orderId_at_idx" ON "trip_audit_logs"("orderId", "at");

-- CreateIndex
CREATE INDEX "trip_audit_logs_action_at_idx" ON "trip_audit_logs"("action", "at" DESC);

-- CreateIndex
CREATE INDEX "vehicle_transfers_vehicleId_status_idx" ON "vehicle_transfers"("vehicleId", "status");

-- CreateIndex
CREATE INDEX "vehicle_transfers_vehicleId_dispatchedAt_idx" ON "vehicle_transfers"("vehicleId", "dispatchedAt" DESC);

-- CreateIndex
CREATE INDEX "vehicle_transfers_yardMismatch_idx" ON "vehicle_transfers"("yardMismatch");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_seq_key" ON "outbox_events"("seq");

-- CreateIndex
CREATE INDEX "outbox_events_publishedAt_nextAttemptAt_idx" ON "outbox_events"("publishedAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "outbox_events_topic_key_seq_idx" ON "outbox_events"("topic", "key", "seq");

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_currentYardId_fkey" FOREIGN KEY ("currentYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_maintenance" ADD CONSTRAINT "vehicle_maintenance_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_trips" ADD CONSTRAINT "delivery_trips_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_trips" ADD CONSTRAINT "delivery_trips_stagingBayId_fkey" FOREIGN KEY ("stagingBayId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_trips" ADD CONSTRAINT "delivery_trips_takenFromYardId_fkey" FOREIGN KEY ("takenFromYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_trips" ADD CONSTRAINT "delivery_trips_recordedYardId_fkey" FOREIGN KEY ("recordedYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_trips" ADD CONSTRAINT "delivery_trips_parkedAtYardId_fkey" FOREIGN KEY ("parkedAtYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_stops" ADD CONSTRAINT "trip_stops_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "delivery_trips"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_stop_lines" ADD CONSTRAINT "trip_stop_lines_stopId_fkey" FOREIGN KEY ("stopId") REFERENCES "trip_stops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proofs_of_delivery" ADD CONSTRAINT "proofs_of_delivery_stopId_fkey" FOREIGN KEY ("stopId") REFERENCES "trip_stops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_collections" ADD CONSTRAINT "delivery_collections_podId_fkey" FOREIGN KEY ("podId") REFERENCES "proofs_of_delivery"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_history" ADD CONSTRAINT "vehicle_history_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_history" ADD CONSTRAINT "vehicle_history_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "delivery_trips"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_history" ADD CONSTRAINT "vehicle_history_fromYardId_fkey" FOREIGN KEY ("fromYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_history" ADD CONSTRAINT "vehicle_history_toYardId_fkey" FOREIGN KEY ("toYardId") REFERENCES "yards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_override_logs" ADD CONSTRAINT "trip_override_logs_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "delivery_trips"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_transfers" ADD CONSTRAINT "vehicle_transfers_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

