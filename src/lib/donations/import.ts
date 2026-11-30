import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { currentIstYear, isoDateToUtcDate } from "@/lib/dates";
import { allocateReceiptNumbers } from "@/lib/receipt-number";
import { generateReceiptToken } from "@/lib/tokens";
import { getTempleSettings } from "@/lib/settings";
import { donationSchema, type DonationInput } from "@/lib/validation/donation";
import {
  chunk,
  normaliseHeading,
  PAYMENT_METHOD_HINT,
  parseImportDate,
  parsePaymentMethod,
  readImportFile,
  stripCurrency,
  withLabel,
  type ImportColumn,
  type RowError,
} from "@/lib/import/csv-import";

export const DONATION_IMPORT_COLUMNS = [
  { key: "donorName", header: "Donor name", required: true, aliases: ["name", "donor"], sample: "Ravi Kumar" },
  { key: "donorMobile", header: "Mobile", required: false, aliases: ["mobilenumber", "phone", "phonenumber"], sample: "9876543210" },
  { key: "donorEmail", header: "Email", required: false, aliases: [], sample: "" },
  { key: "donorAddress", header: "Address", required: false, aliases: [], sample: "Madurai" },
  { key: "amount", header: "Amount", required: true, aliases: ["amountrs", "amountinr"], sample: "1001" },
  { key: "category", header: "Purpose", required: true, aliases: ["donationpurpose", "category"], sample: "{category}" },
  { key: "paymentMethod", header: "Payment method", required: false, aliases: ["payment", "method", "mode"], sample: "Cash" },
  { key: "transactionReference", header: "Reference", required: false, aliases: ["transactionreference", "referencenumber", "chequenumber", "transactionid", "utr"], sample: "" },
  { key: "donationDate", header: "Date", required: true, aliases: ["donationdate"], sample: "{today}" },
  { key: "manualReceiptNumber", header: "Manual receipt no", required: false, aliases: ["manualreceiptnumber", "manualreceipt", "receiptbookno"], sample: "" },
  { key: "notes", header: "Notes", required: false, aliases: ["note", "remarks"], sample: "" },
] as const satisfies readonly ImportColumn[];

type Key = (typeof DONATION_IMPORT_COLUMNS)[number]["key"];

const LABELS: Record<string, string> = Object.fromEntries(DONATION_IMPORT_COLUMNS.map((c) => [c.key, c.header]));

export interface DonationImportRow {
  line: number;
  input: DonationInput;
  categoryName: string;
}

export interface DonationParseResult {
  fileErrors: string[];
  rowErrors: RowError[];
  warnings: string[];
  rows: DonationImportRow[];
}

/** Parses and fully validates a donation import file. Nothing is written. */
export async function parseDonationImport(text: string): Promise<DonationParseResult> {
  const read = readImportFile<Key>(text, DONATION_IMPORT_COLUMNS);
  const result: DonationParseResult = { fileErrors: read.fileErrors, rowErrors: [], warnings: read.warnings, rows: [] };
  if (read.fileErrors.length) return result;

  const categories = await prisma.donationCategory.findMany({ where: { active: true }, select: { id: true, name: true } });
  const byName = new Map(categories.map((c) => [normaliseHeading(c.name), c]));
  const categoryList = categories.map((c) => c.name).join(", ");

  for (const { line, get } of read.records) {
    const messages: string[] = [];

    const categoryRaw = get("category");
    const category = byName.get(normaliseHeading(categoryRaw));
    if (categoryRaw && !category) messages.push(`Purpose: “${categoryRaw}” is not an active donation purpose (use one of: ${categoryList}).`);

    const methodRaw = get("paymentMethod");
    const method = parsePaymentMethod(methodRaw);
    if (!method) messages.push(`Payment method: “${methodRaw}” is not recognised (use ${PAYMENT_METHOD_HINT}).`);

    const dateRaw = get("donationDate");
    const date = dateRaw ? parseImportDate(dateRaw) : "";
    if (dateRaw && !date) messages.push(`Date: “${dateRaw}” is not a valid date (use YYYY-MM-DD or DD/MM/YYYY).`);

    const parsed = donationSchema.safeParse({
      donorName: get("donorName"),
      donorMobile: get("donorMobile"),
      donorEmail: get("donorEmail"),
      donorAddress: get("donorAddress"),
      amount: stripCurrency(get("amount")),
      categoryId: category?.id ?? "",
      paymentMethod: method ?? "CASH",
      transactionReference: get("transactionReference"),
      donationDate: date ?? "",
      manualReceiptNumber: get("manualReceiptNumber"),
      notes: get("notes"),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "");
        if (field === "categoryId") {
          if (!categoryRaw) messages.push("Purpose: required");
        } else if (field === "donationDate") {
          if (!dateRaw) messages.push("Date: required");
        } else {
          messages.push(withLabel(LABELS[field] ?? field, issue.message));
        }
      }
    }

    if (messages.length || !parsed.success) result.rowErrors.push({ line, messages });
    else result.rows.push({ line, input: parsed.data, categoryName: category!.name });
  }

  // Re-uploading the same file is the most likely mistake; flag paper receipt numbers already on record.
  const manual = [...new Set(result.rows.map((r) => r.input.manualReceiptNumber).filter((v): v is string => !!v))];
  if (manual.length) {
    const found = new Set<string>();
    for (const part of chunk(manual)) {
      const existing = await prisma.donation.findMany({
        where: { manualReceiptNumber: { in: part }, status: "ACTIVE" },
        select: { manualReceiptNumber: true },
      });
      existing.forEach((d) => d.manualReceiptNumber && found.add(d.manualReceiptNumber));
    }
    if (found.size) {
      const list = [...found].slice(0, 10).join(", ");
      result.warnings.push(
        `${found.size} manual receipt number${found.size > 1 ? "s are" : " is"} already recorded (${list}${found.size > 10 ? "…" : ""}). Make sure this file has not been imported before.`,
      );
    }
  }
  return result;
}

interface Actor {
  id: string;
  ip: string | null;
}

/**
 * Inserts all rows in one transaction (all or nothing) with a handful of bulk
 * statements. Donor matching follows the single-entry rule: same mobile + same
 * name (case-insensitive); rows without a mobile always get a new donor.
 * Existing donors' email/address are not changed by an import.
 */
export async function importDonations(rows: DonationImportRow[], actor: Actor) {
  const settings = await getTempleSettings();
  const year = currentIstYear();

  return prisma.$transaction(
    async (tx) => {
      const numbers = await allocateReceiptNumbers(tx, year, settings.receiptPrefix, rows.length);

      const donorKey = (mobile: string, name: string) => `${mobile}|${name.trim().toLowerCase()}`;
      const donorIds = new Map<string, string>();
      const mobiles = [...new Set(rows.map((r) => r.input.donorMobile).filter((m): m is string => !!m))];
      for (const part of chunk(mobiles)) {
        const existing = await tx.donor.findMany({
          where: { mobile: { in: part } },
          orderBy: { createdAt: "asc" },
          select: { id: true, name: true, mobile: true },
        });
        for (const d of existing) {
          const key = donorKey(d.mobile!, d.name);
          if (!donorIds.has(key)) donorIds.set(key, d.id);
        }
      }

      const newDonors: { id: string; name: string; mobile: string | null; email: string | null; address: string | null }[] = [];
      const rowDonorIds = rows.map(({ input }) => {
        const key = input.donorMobile ? donorKey(input.donorMobile, input.donorName) : null;
        const known = key ? donorIds.get(key) : undefined;
        if (known) return known;
        const id = randomUUID();
        newDonors.push({ id, name: input.donorName, mobile: input.donorMobile ?? null, email: input.donorEmail ?? null, address: input.donorAddress ?? null });
        if (key) donorIds.set(key, id); // later rows for the same person reuse it
        return id;
      });
      for (const part of chunk(newDonors)) await tx.donor.createMany({ data: part });

      const donations = rows.map(({ input }, i) => ({
        id: randomUUID(),
        receiptNumber: numbers[i],
        donorId: rowDonorIds[i],
        amount: input.amount,
        categoryId: input.categoryId,
        paymentMethod: input.paymentMethod,
        transactionReference: input.transactionReference ?? null,
        donationDate: isoDateToUtcDate(input.donationDate),
        manualReceiptNumber: input.manualReceiptNumber ?? null,
        notes: input.notes ?? null,
        publicReceiptToken: generateReceiptToken(),
        createdById: actor.id,
      }));
      for (const part of chunk(donations)) await tx.donation.createMany({ data: part });

      const audit = donations.map((d, i) => ({
        action: "DONATION_CREATED" as const,
        entityType: "Donation",
        entityId: d.id,
        userId: actor.id,
        ipAddress: actor.ip,
        details: {
          source: "csv-import",
          csvLine: rows[i].line,
          receiptNumber: d.receiptNumber,
          manualReceiptNumber: d.manualReceiptNumber,
          amount: d.amount,
          paymentMethod: d.paymentMethod,
          donorName: rows[i].input.donorName,
          donorMobile: rows[i].input.donorMobile ?? null,
        },
      }));
      for (const part of chunk(audit)) await tx.auditLog.createMany({ data: part });

      return { count: donations.length, firstNumber: numbers[0], lastNumber: numbers[numbers.length - 1] };
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
}
