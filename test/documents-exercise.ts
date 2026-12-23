/**
 * Logistics' printed document (0.2.0 D2-48): the trip manifest, drawn by document-render-service instead of pdfkit, with the
 * render client faked. What is sent (the stops in run order with the customer as each stop froze it, the invoice value and
 * what to collect, the crew, the seller block, the version), another book's trip and another driver's trip answering the same
 * 404 as none, and the PDF answer's headers. The render client itself with fetch stubbed (the render service's 400 or 422 is 500
 * RENDER_REFUSED; no answer, a timeout, any other answer and no service key are 503 RENDER_UNAVAILABLE), and the manifest route
 * letting those through unchanged. No database, Redis or Kafka.
 *
 *   npx ts-node test/documents-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { generateKeyPairSync } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { HttpException, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DocumentRenderClient } from '../src/infrastructure/render/document-render.client';
import { DocumentsService } from '../src/modules/documents/documents.service';
import { DocumentsController } from '../src/modules/documents/documents.controller';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
}

const D = (v: string | number) => new Prisma.Decimal(v);
const at = (iso: string) => new Date(iso);
const stop = (over: Record<string, unknown>) => ({
  status: 'PENDING', priority: 1, orderNo: 'SO-1', invoiceNo: null, ewayBill: null, einvoice: null,
  customerName: 'Customer', customerAddress: null, customerPhone: null, customerGstin: null, customerStateCode: null,
  lines: [], grandTotal: D('100.00'), extraCharges: D('0.00'), paymentMode: 'CASH', collectable: D('100.00'), updatedAt: at('2026-12-01T18:00:00.000Z'),
  ...over,
});
const TRIP = {
  id: 'trip-1', companyId: 'CTL', tripNumber: 'TRIP-2026-0012', status: 'OUT_FOR_DELIVERY', routeName: 'East route', driverId: 'drv-1', collectorId: 'col-1', loadCheckedBy: 'sec-1',
  vehicle: { regNumber: 'KL-07-AB-1234', model: 'Light truck', payloadCapacity: D('750.00') },
  // Released 23:30 IST on 1 Dec (18:00 UTC)
  releasedAt: at('2026-12-01T18:00:00.000Z'), createdAt: at('2026-12-01T10:00:00.000Z'), updatedAt: at('2026-12-01T18:00:00.000Z'),
  stops: [
    stop({
      priority: 1, orderNo: 'SO-1', invoiceNo: 'CW/0001/26-27', customerName: 'First Customer & Co', customerAddress: '1 First Street', customerPhone: '0000000002', customerGstin: '32BBBBB0000B1Z5', customerStateCode: '32',
      einvoice: { irn: 'a'.repeat(64), ackNo: '1' }, ewayBill: { ewbNo: '361000000002' },
      lines: [{ itemName: 'Milk 1 L', qty: D('24.000'), uom: 'Nos' }, { itemName: 'Paneer', qty: D('1.500'), uom: 'Kg' }],
      grandTotal: D('1200.00'), extraCharges: D('50.00'), paymentMode: 'CASH', collectable: D('1250.00'),
    }),
    stop({ priority: 2, orderNo: 'SO-2', status: 'REMOVED' }),
    stop({ priority: 3, orderNo: 'SO-3', invoiceNo: 'CW/0002/26-27', ewayBill: { status: 'PENDING_RETRY' }, paymentMode: 'CREDIT', collectable: D('0.00'), updatedAt: at('2026-12-01T19:15:00.000Z'), status: 'DELIVERED' }),
    stop({ priority: 4, orderNo: 'SO-4', status: 'MOVED' }),
  ],
};
const SELLER = { name: 'Test Company', address: '1 Main Road', city: 'Testpur', pincode: '682001', stateCode: '32', gstin: '32AAAAA0000A1Z5', pan: null, phone: null, email: null, fssai: '11111111111111' };

function harness(over: { trip?: any; peopleFail?: boolean; client?: DocumentRenderClient } = {}) {
  const sent: { docType: string; req: any }[] = [];
  const trip = over.trip ?? TRIP;
  const core = {
    findCompanyTripOrThrow: async (id: string, companyId: string) => {
      if (id !== trip.id || companyId !== trip.companyId) throw new NotFoundException({ error: 'TRIP_NOT_FOUND', message: 'no' });
      return trip;
    },
  };
  const compliance = { sellerOf: async () => SELLER };
  const staff = {
    findPeople: async () => {
      if (over.peopleFail) throw new Error('down');
      return new Map([['drv-1', { id: 'drv-1', name: 'Driver One (Driver)' }], ['col-1', { id: 'col-1', name: 'Collector One (Accounts)' }], ['sec-1', { id: 'sec-1', name: 'Gate Keeper (Security)' }]]);
    },
  };
  const render = {
    render: async (docType: string, req: any) => {
      sent.push({ docType, req });
      return { pdf: Buffer.from('%PDF-1.7 test'), fileName: `${docType}-${req.docId}.pdf`, pages: 1 };
    },
  };
  return { service: new DocumentsService(core as any, compliance as any, staff as any, (over.client ?? render) as any), sent };
}

// The render client for real, its fetch stubbed as the render service would answer; its service key made here
Logger.overrideLogger(false);
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
process.env.SERVICE_JWT_PRIVATE_KEY = PRIVATE_PEM;
const RENDER_URL = 'http://render.test';
const renderConfig: any = { get: (k: string, d?: string) => ({ DOCUMENT_RENDER_URL: RENDER_URL, DOCUMENT_RENDER_TIMEOUT_MS: '50' })[k] ?? d };
const fetchCalls: { url: string; init: any }[] = [];
const realFetch = globalThis.fetch;
function answer(with_: (init: any) => Promise<Response>) {
  fetchCalls.length = 0;
  (globalThis as any).fetch = (url: string, init: any) => (fetchCalls.push({ url, init }), with_(init));
}
const answerStatus = (code: number) => answer(async () => new Response(JSON.stringify({ error: 'X', message: 'from the render service' }), { status: code }));
const answerPdf = () => answer(async () => new Response(Buffer.from('%PDF-1.7 test'), { status: 200, headers: { 'Content-Disposition': 'inline; filename="trip-manifest-trip-1.pdf"', 'X-Render-Pages': '1' } }));
const unreachable = () => answer(async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })));
let aborted = false;
/** No answer until the client's own timeout aborts the call (a kept timer holds the process, and fails the call if no timeout came). */
const silent = () =>
  answer(
    (init) =>
      new Promise<Response>((_resolve, reject) => {
        aborted = false;
        const keep = setTimeout(() => reject(new Error('the client set no timeout')), 3000);
        init.signal.addEventListener('abort', () => (clearTimeout(keep), (aborted = true), reject(init.signal.reason)), { once: true });
      }),
  );
const REQUEST = { companyId: 'CTL', docId: 'trip-1', version: 'v1', final: true, data: { any: 'thing' } };

async function refuses(run: () => Promise<unknown>, status: number, code?: string, message?: RegExp) {
  try {
    await run();
  } catch (err: any) {
    assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.message}`);
    assert.strictEqual(err.getStatus(), status);
    if (code) assert.strictEqual((err.getResponse() as any).error, code);
    if (message) assert.match(String((err.getResponse() as any).message), message);
    return;
  }
  throw new Error(`expected ${status}`);
}

const DISPATCH = { id: 'disp-1', permissions: [PERMISSIONS.MANIFEST_ASSIGN] };

async function main() {
  await check('the manifest sends the stops on the trip in run order, each customer as the stop froze it, the value with delivery charges, what to collect, the crew and the seller', async () => {
    const { service, sent } = harness();
    await service.manifest(DISPATCH, 'trip-1', 'CTL');
    const { docType, req } = sent[0];
    assert.strictEqual(docType, 'trip-manifest');
    assert.strictEqual(req.companyId, 'CTL');
    assert.strictEqual(req.docId, 'trip-1');
    assert.strictEqual(req.version, 'OUT_FOR_DELIVERY:2026-12-01T19:15:00.000Z', 'the latest change, a stop delivered after release');
    assert.strictEqual(req.final, true);
    const d = req.data;
    assert.strictEqual(d.tripNo, 'TRIP-2026-0012');
    assert.strictEqual(d.kind, 'MANIFEST');
    assert.strictEqual(d.releasedAt, '2026-12-01T18:00:00.000Z');
    assert.strictEqual(d.createdAt, '2026-12-01T10:00:00.000Z');
    assert.strictEqual(d.seller.gstin, SELLER.gstin);
    assert.strictEqual(d.routeName, 'East route');
    assert.deepStrictEqual(d.vehicle, { regNumber: 'KL-07-AB-1234', model: 'Light truck', payloadKg: 750 });
    assert.deepStrictEqual(d.driver, { name: 'Driver One' });
    assert.strictEqual(d.collector, 'Collector One');
    assert.strictEqual(d.loadCheckedBy, 'Gate Keeper');
    assert.deepStrictEqual(d.stops.map((s: any) => s.orderNo), ['SO-1', 'SO-3'], 'removed and moved stops are not on it');
    assert.deepStrictEqual(d.stops[0], {
      priority: 1, orderNo: 'SO-1', invoiceNo: 'CW/0001/26-27', ewayBillNo: '361000000002', ewayBillRequired: false, irn: 'a'.repeat(64),
      customer: { name: 'First Customer & Co', address: '1 First Street', phone: '0000000002', gstin: '32BBBBB0000B1Z5', stateCode: '32' },
      items: [{ name: 'Milk 1 L', qty: 24, uom: 'Nos', qtyPrecision: 0 }, { name: 'Paneer', qty: 1.5, uom: 'Kg', qtyPrecision: 1 }],
      invoiceValue: 1250, paymentMode: 'CASH', collect: 1250,
    });
    assert.strictEqual(d.stops[1].ewayBillRequired, true, 'an e-Way Bill row waiting for its number');
    assert.strictEqual(d.stops[1].ewayBillNo, null);
    assert.strictEqual(d.stops[1].collect, 0);
    assert.strictEqual(d.stops[1].paymentMode, 'CREDIT');
  });

  await check('before release it is the loading list', async () => {
    const { service, sent } = harness({ trip: { ...TRIP, status: 'LOAD_CHECKED', releasedAt: null } });
    await service.manifest(DISPATCH, 'trip-1', 'CTL');
    assert.strictEqual(sent[0].req.data.kind, 'LOADING_LIST');
    assert.strictEqual(sent[0].req.final, false, 'a loading list is a draft (0.3.0 part D)');
    assert.strictEqual(sent[0].req.data.releasedAt, null);
  });

  await check("another book's trip, or none, is the same 404, and nothing is rendered", async () => {
    const { service, sent } = harness();
    await refuses(() => service.manifest(DISPATCH, 'trip-1', 'FS'), 404, 'TRIP_NOT_FOUND');
    await refuses(() => service.manifest(DISPATCH, 'trip-x', 'CTL'), 404, 'TRIP_NOT_FOUND');
    assert.strictEqual(sent.length, 0);
  });

  await check("a driver reads their own trip's manifest; another driver's trip is the same 404", async () => {
    const { service, sent } = harness();
    await service.manifest({ id: 'drv-1', permissions: [PERMISSIONS.DRIVER_RUN_VIEW] }, 'trip-1', 'CTL');
    assert.strictEqual(sent.length, 1);
    await refuses(() => service.manifest({ id: 'drv-2', permissions: [PERMISSIONS.DRIVER_RUN_VIEW] }, 'trip-1', 'CTL'), 404, 'TRIP_NOT_FOUND');
    assert.strictEqual(sent.length, 1);
    await service.manifest({ id: 'boss', permissions: ['*'] }, 'trip-1', 'CTL');
    assert.strictEqual(sent.length, 2);
  });

  await check('a trip with nothing on it is 422 TRIP_EMPTY; the staff names unreadable is 503 RENDER_UNAVAILABLE', async () => {
    const empty = harness({ trip: { ...TRIP, stops: [stop({ status: 'REMOVED' })] } });
    await refuses(() => empty.service.manifest(DISPATCH, 'trip-1', 'CTL'), 422, 'TRIP_EMPTY');
    const down = harness({ peopleFail: true });
    await refuses(() => down.service.manifest(DISPATCH, 'trip-1', 'CTL'), 503, 'RENDER_UNAVAILABLE');
    assert.strictEqual(empty.sent.length + down.sent.length, 0);
  });

  await check("the render client: the render service answering 400 or 422 (our own data does not fit its template) is 500 RENDER_REFUSED, a fault here, never the caller's (document-render.client.ts:88)", async () => {
    for (const code of [422, 400]) {
      answerStatus(code);
      await refuses(() => new DocumentRenderClient(renderConfig).render('trip-manifest', REQUEST), 500, 'RENDER_REFUSED', /does not fit the print/);
      assert.strictEqual(fetchCalls[0].url, `${RENDER_URL}/render/trip-manifest`);
    }
  });

  await check('the render client: no answer (connection refused), its own timeout, any other answer (500, 502, 503, 404, 401), or no service key (SERVICE_JWT_PRIVATE_KEY unset, nothing sent) is 503 RENDER_UNAVAILABLE (document-render.client.ts:54, :78, :91)', async () => {
    unreachable();
    await refuses(() => new DocumentRenderClient(renderConfig).render('trip-manifest', REQUEST), 503, 'RENDER_UNAVAILABLE', /just now/);
    silent();
    await refuses(() => new DocumentRenderClient(renderConfig).render('trip-manifest', REQUEST), 503, 'RENDER_UNAVAILABLE', /just now/);
    assert.ok(aborted, 'the call was given up at DOCUMENT_RENDER_TIMEOUT_MS');
    for (const code of [500, 502, 503, 404, 401]) {
      answerStatus(code);
      await refuses(() => new DocumentRenderClient(renderConfig).render('trip-manifest', REQUEST), 503, 'RENDER_UNAVAILABLE', /just now/);
    }
    delete process.env.SERVICE_JWT_PRIVATE_KEY;
    try {
      answerPdf();
      await refuses(() => new DocumentRenderClient(renderConfig).render('trip-manifest', REQUEST), 503, 'RENDER_UNAVAILABLE', /SERVICE_JWT_PRIVATE_KEY/);
      assert.strictEqual(fetchCalls.length, 0);
    } finally {
      process.env.SERVICE_JWT_PRIVATE_KEY = PRIVATE_PEM;
    }
  });

  await check('GET /logistics/trips/:id/manifest/pdf through the render client: its 500 RENDER_REFUSED (400, 422) and 503 RENDER_UNAVAILABLE (503, no answer) reach the caller unchanged and no PDF is sent; an OK answer is sent', async () => {
    for (const [arrange, status, code] of [[() => answerStatus(422), 500, 'RENDER_REFUSED'], [() => answerStatus(400), 500, 'RENDER_REFUSED'], [() => answerStatus(503), 503, 'RENDER_UNAVAILABLE'], [unreachable, 503, 'RENDER_UNAVAILABLE']] as const) {
      arrange();
      const controller = new DocumentsController(harness({ client: new DocumentRenderClient(renderConfig) }).service);
      let sent = 0;
      const reply: any = { header: () => reply, send: () => ((sent += 1), reply) };
      await refuses(() => controller.manifest(DISPATCH as any, 'CTL', 'trip-1', undefined, reply), status, code);
      assert.strictEqual(fetchCalls.length, 1);
      assert.strictEqual(fetchCalls[0].url, `${RENDER_URL}/render/trip-manifest`);
      assert.strictEqual(sent, 0);
    }
    answerPdf();
    const controller = new DocumentsController(harness({ client: new DocumentRenderClient(renderConfig) }).service);
    const headers: Record<string, unknown> = {};
    const reply: any = { header: (k: string, v: unknown) => ((headers[k.toLowerCase()] = v), reply), send: () => reply };
    await controller.manifest(DISPATCH as any, 'CTL', 'trip-1', undefined, reply);
    assert.strictEqual(headers['content-disposition'], 'inline; filename="trip-manifest-trip-1.pdf"');
    (globalThis as any).fetch = realFetch;
  });

  await check('the route: private, no-store, nosniff; inline, or an attachment with ?download=true; the permissions as before', async () => {
    const { service } = harness();
    const controller = new DocumentsController(service);
    for (const [download, disposition] of [[undefined, 'inline'], ['true', 'attachment']] as const) {
      const headers: Record<string, unknown> = {};
      const reply: any = { header: (k: string, v: unknown) => ((headers[k.toLowerCase()] = v), reply), send: () => reply };
      await controller.manifest(DISPATCH as any, 'CTL', 'trip-1', download, reply);
      assert.strictEqual(headers['content-type'], 'application/pdf');
      assert.strictEqual(headers['cache-control'], 'private, no-store');
      assert.strictEqual(headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(headers['content-disposition'], `${disposition}; filename="trip-manifest-trip-1.pdf"`);
    }
    assert.deepStrictEqual(Reflect.getMetadata('permissions', DocumentsController.prototype.manifest), [PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.DRIVER_RUN_VIEW]);
    assert.strictEqual((DocumentsController.prototype as any).bundle, undefined, 'the trip bundle went with pdfkit');
  });

  await check('pdfkit is gone from the service: no import in src and no dependency in package.json', async () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies?.pdfkit, undefined);
    assert.strictEqual(pkg.devDependencies?.['@types/pdfkit'], undefined);
    assert.doesNotMatch(readFileSync(join(__dirname, '..', 'src', 'modules', 'documents', 'documents.service.ts'), 'utf8'), /require\('pdfkit'\)|from 'pdfkit'/);
  });

  const failed = results.filter(([, ok]) => !ok);
  for (const [name, ok, error] of results) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${error ? `\n     ${error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

void main();
