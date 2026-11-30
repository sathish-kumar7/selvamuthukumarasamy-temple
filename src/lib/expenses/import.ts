import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { currentIstYear, isoDateToUtcDate } from "@/lib/dates";
import { allocateVoucherNumbers } from "@/lib/receipt-number";
import { EXPENSE_VOUCHER_PREFIX } from "@/lib/constants";
import { expenseSchema, type ExpenseInput } from "@/lib/validation/expense";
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

export const EXPENSE_IMPORT_COLUMNS = [
  { key: "paidTo", header: "Paid to", required: true, aliases: ["payee", "vendor", "name"], sample: "Sri Murugan Flower Stall" },
  { key: "description", header: "Description", required: false, aliases: ["details", "item"], sample: "Flowers for Friday pooja" },
  { key: "amount", header: "Amount", required: true, aliases: ["amountrs", "amountinr"], sample: "750" },
  { key: "category", header: "Category", required: true, aliases: ["expensecategory", "purpose"], sample: "{category}" },
  { key: "paymentMethod", header: "Payment method", required: false, aliases: ["payment", "method", "mode"], sample: "Cash" },
  { key: "transactionReference", header: "Reference", required: false, aliases: ["transactionreference", "referencenumber", "chequenumber", "transactionid", "utr"], sample: "" },
  { key: "expenseDate", header: "Date", required: true, aliases: ["expensedate"], sample: "{today}" },
  { key: "notes", header: "Notes", required: false, aliases: ["note", "remarks"], sample: "" },
] as const satisfies readonly ImportColumn[];

type Key = (typeof EXPENSE_IMPORT_COLUMNS)[number]["key"];

const LABELS: Record<string, string> = Object.fromEntries(EXPENSE_IMPORT_COLUMNS.map((c) => [c.key, c.header]));

export interface ExpenseImportRow {
  line: number;
  input: ExpenseInput;
  categoryName: string;
}

export interface ExpenseParseResult {
  fileErrors: string[];
  rowErrors: RowError[];
  warnings: string[];
  rows: ExpenseImportRow[];
}

/** Parses and fully validates an expense import file. Nothing is written. */
export async function parseExpenseImport(text: string): Promise<ExpenseParseResult> {
  const read = readImportFile<Key>(text, EXPENSE_IMPORT_COLUMNS);
  const result: ExpenseParseResult = { fileErrors: read.fileErrors, rowErrors: [], warnings: read.warnings, rows: [] };
  if (read.fileErrors.length) return result;

  const categories = await prisma.expenseCategory.findMany({ where: { active: true }, select: { id: true, name: true } });
  const byName = new Map(categories.map((c) => [normaliseHeading(c.name), c]));
  const categoryList = categories.map((c) => c.name).join(", ");

  for (const { line, get } of read.records) {
    const messages: string[] = [];

    const categoryRaw = get("category");
    const category = byName.get(normaliseHeading(categoryRaw));
    if (categoryRaw && !category) messages.push(`Category: “${categoryRaw}” is not an active expense category (use one of: ${categoryList}).`);

    const methodRaw = get("paymentMethod");
    const method = parsePaymentMethod(methodRaw);
    if (!method) messages.push(`Payment method: “${methodRaw}” is not recognised (use ${PAYMENT_METHOD_HINT}).`);

    const dateRaw = get("expenseDate");
    const date = dateRaw ? parseImportDate(dateRaw) : "";
    if (dateRaw && !date) messages.push(`Date: “${dateRaw}” is not a valid date (use YYYY-MM-DD or DD/MM/YYYY).`);

    const parsed = expenseSchema.safeParse({
      paidTo: get("paidTo"),
      description: get("description"),
      amount: stripCurrency(get("amount")),
      categoryId: category?.id ?? "",
      paymentMethod: method ?? "CASH",
      transactionReference: get("transactionReference"),
      expenseDate: date ?? "",
      notes: get("notes"),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "");
        if (field === "categoryId") {
          if (!categoryRaw) messages.push("Category: required");
        } else if (field === "expenseDate") {
          if (!dateRaw) messages.push("Date: required");
        } else {
          messages.push(withLabel(LABELS[field] ?? field, issue.message));
        }
      }
    }

    if (messages.length || !parsed.success) result.rowErrors.push({ line, messages });
    else result.rows.push({ line, input: parsed.data, categoryName: category!.name });
  }
  return result;
}

interface Actor {
  id: string;
  ip: string | null;
}

/** Inserts all rows in one transaction (all or nothing) with bulk statements. */
export async function importExpenses(rows: ExpenseImportRow[], actor: Actor) {
  const year = currentIstYear();
  return prisma.$transaction(
    async (tx) => {
      const numbers = await allocateVoucherNumbers(tx, year, EXPENSE_VOUCHER_PREFIX, rows.length);
      const expenses = rows.map(({ input }, i) => ({
        id: randomUUID(),
        voucherNumber: numbers[i],
        categoryId: input.categoryId,
        paidTo: input.paidTo,
        description: input.description ?? null,
        amount: input.amount,
        paymentMethod: input.paymentMethod,
        transactionReference: input.transactionReference ?? null,
        expenseDate: isoDateToUtcDate(input.expenseDate),
        notes: input.notes ?? null,
        createdById: actor.id,
      }));
      for (const part of chunk(expenses)) await tx.expense.createMany({ data: part });

      const audit = expenses.map((e, i) => ({
        action: "EXPENSE_CREATED" as const,
        entityType: "Expense",
        entityId: e.id,
        userId: actor.id,
        ipAddress: actor.ip,
        details: { source: "csv-import", csvLine: rows[i].line, voucherNumber: e.voucherNumber, amount: e.amount, paymentMethod: e.paymentMethod, paidTo: e.paidTo },
      }));
      for (const part of chunk(audit)) await tx.auditLog.createMany({ data: part });

      return { count: expenses.length, firstNumber: numbers[0], lastNumber: numbers[numbers.length - 1] };
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
}
