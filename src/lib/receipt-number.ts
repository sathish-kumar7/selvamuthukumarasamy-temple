import { Prisma } from "@/generated/prisma/client";

const SEQUENCE_PADDING = 6;

type SequenceTable = "ReceiptSequence" | "ExpenseSequence";

/**
 * Reserves a consecutive block of `count` numbers for the year in one
 * INSERT ... ON CONFLICT DO UPDATE ... RETURNING statement. The statement takes
 * a row lock on the year's sequence row, so concurrent inserts cannot receive
 * the same number. Must run inside the transaction that inserts the records so
 * the numbers are released on rollback.
 */
async function allocateBlock(tx: Prisma.TransactionClient, table: SequenceTable, year: number, prefix: string, count: number): Promise<string[]> {
  if (!Number.isInteger(count) || count < 1) throw new Error("count must be a positive integer");
  const t = Prisma.raw(`"${table}"`);
  const rows = await tx.$queryRaw<{ lastNumber: number }[]>`
    INSERT INTO ${t} ("year", "lastNumber", "updatedAt")
    VALUES (${year}, ${count}, NOW())
    ON CONFLICT ("year")
    DO UPDATE SET "lastNumber" = ${t}."lastNumber" + ${count}, "updatedAt" = NOW()
    RETURNING "lastNumber"
  `;
  const last = Number(rows[0]?.lastNumber);
  if (!last) throw new Error(`Failed to allocate number from ${table}`);
  return Array.from({ length: count }, (_, i) => formatReceiptNumber(prefix, year, last - count + 1 + i));
}

/** Allocates the next donation receipt number for the year. */
export async function allocateReceiptNumber(tx: Prisma.TransactionClient, year: number, prefix: string): Promise<string> {
  return (await allocateBlock(tx, "ReceiptSequence", year, prefix, 1))[0];
}

/** Reserves `count` consecutive receipt numbers (CSV import). */
export function allocateReceiptNumbers(tx: Prisma.TransactionClient, year: number, prefix: string, count: number): Promise<string[]> {
  return allocateBlock(tx, "ReceiptSequence", year, prefix, count);
}

/** Allocates the next expense voucher number for the year. */
export async function allocateVoucherNumber(tx: Prisma.TransactionClient, year: number, prefix: string): Promise<string> {
  return (await allocateBlock(tx, "ExpenseSequence", year, prefix, 1))[0];
}

/** Reserves `count` consecutive voucher numbers (CSV import). */
export function allocateVoucherNumbers(tx: Prisma.TransactionClient, year: number, prefix: string, count: number): Promise<string[]> {
  return allocateBlock(tx, "ExpenseSequence", year, prefix, count);
}

export function formatReceiptNumber(prefix: string, year: number, sequence: number): string {
  return `${prefix}-${year}-${sequence.toString().padStart(SEQUENCE_PADDING, "0")}`;
}
