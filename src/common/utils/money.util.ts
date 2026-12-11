import { Prisma } from '@prisma/client';

export const ZERO = new Prisma.Decimal(0);

export function dec(value: Prisma.Decimal | number | string | null | undefined): Prisma.Decimal {
  if (value === null || value === undefined) return ZERO;
  return new Prisma.Decimal(value);
}

export function toNumber(value: Prisma.Decimal | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return Number(new Prisma.Decimal(value).toFixed(2));
}

export function formatInr(value: Prisma.Decimal | number): string {
  return (
    '₹' +
    Number(value).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

/**
 * Sums a denomination map ({ "500": 4, "200": 5 }) into a rupee total.
 */
export function sumDenominations(denominations: Record<string, number>): Prisma.Decimal {
  return Object.entries(denominations).reduce(
    (acc, [note, count]) => acc.plus(new Prisma.Decimal(note).times(count)),
    ZERO,
  );
}

/** Freight's GST rate (0.2.0 D2-52, the accountant's decision): 18%, SAC 9965, whatever the goods' rate. */
export const FREIGHT_GST_RATE = 18;

/**
 * Freight with its GST at 18% (0.2.0 D2-52): CGST = SGST = round2(freight x 18 / 200) within the state, IGST = round2(freight x
 * 18 / 100) across, rounded as a goods line is. What freight adds to an invoice's value, the same to the paisa as order-sales
 * (gst-calc.util freightAmounts) and compliance (invoice-totals.ts freightGst), which decides.
 */
export function freightWithGst(freight: Prisma.Decimal.Value, interState: boolean): Prisma.Decimal {
  const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const taxable = round2(new Prisma.Decimal(freight));
  if (interState) return taxable.plus(round2(taxable.times(FREIGHT_GST_RATE).div(100)));
  return taxable.plus(round2(taxable.times(FREIGHT_GST_RATE).div(200)).times(2));
}
