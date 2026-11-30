"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/current-user";
import { can, type Permission } from "@/lib/auth/permissions";
import { getRequestIp } from "@/lib/request-ip";
import { importDonations, parseDonationImport } from "@/lib/donations/import";
import { importExpenses, parseExpenseImport } from "@/lib/expenses/import";
import { IMPORT_MAX_BYTES, IMPORT_PREVIEW_ROWS, sumAmounts, type ImportPreviewRow, type ImportState, type RowError } from "@/lib/import/csv-import";

interface Importer<Row> {
  permission: Permission;
  noun: string;
  parse: (text: string) => Promise<{ fileErrors: string[]; rowErrors: RowError[]; warnings: string[]; rows: Row[] }>;
  amount: (row: Row) => string;
  preview: (row: Row) => ImportPreviewRow;
  save: (rows: Row[], actor: { id: string; ip: string | null }) => Promise<{ count: number; firstNumber: string; lastNumber: string }>;
  paths: string[];
}

/**
 * Shared flow: "check" validates and previews without writing; "import"
 * re-validates the same file from scratch and saves all rows or none.
 */
async function runImport<Row>(importer: Importer<Row>, formData: FormData): Promise<ImportState> {
  const user = await requireUser();
  if (!can(user.role, importer.permission)) return { status: "invalid", message: `You are not allowed to add ${importer.noun}s.` };

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { status: "invalid", message: "Choose a CSV file to upload." };
  const fileName = file.name;
  if (file.size > IMPORT_MAX_BYTES) return { status: "invalid", fileName, message: "The file is larger than 4 MB. Split it into smaller files." };
  if (!/\.csv$/i.test(fileName) && !/csv|text\/plain/.test(file.type)) {
    return { status: "invalid", fileName, message: "Upload a .csv file. In Excel use File → Save As → CSV UTF-8." };
  }

  const parsed = await importer.parse(await file.text());
  if (parsed.fileErrors.length || parsed.rowErrors.length) {
    const n = parsed.rowErrors.length;
    return {
      status: "invalid",
      fileName,
      message: parsed.fileErrors.length
        ? "The file could not be read."
        : `${n.toLocaleString("en-IN")} record${n > 1 ? "s have" : " has"} problems. Fix them in the file and upload it again. Nothing has been imported.`,
      fileErrors: parsed.fileErrors,
      rowErrors: parsed.rowErrors.slice(0, 200),
      warnings: parsed.warnings,
    };
  }

  const totalAmount = sumAmounts(parsed.rows.map(importer.amount));
  if (formData.get("intent") !== "import") {
    return {
      status: "ready",
      fileName,
      warnings: parsed.warnings,
      count: parsed.rows.length,
      totalAmount,
      preview: parsed.rows.slice(0, IMPORT_PREVIEW_ROWS).map(importer.preview),
    };
  }

  try {
    const result = await importer.save(parsed.rows, { id: user.id, ip: await getRequestIp() });
    importer.paths.forEach((p) => revalidatePath(p));
    return { status: "imported", fileName, totalAmount, ...result };
  } catch (error) {
    console.error(`${importer.noun} import failed`, error instanceof Error ? error.message : error);
    return { status: "invalid", fileName, message: "Something went wrong while importing. Nothing has been imported. Please try again." };
  }
}

export async function importDonationsCsvAction(_prev: ImportState, formData: FormData): Promise<ImportState> {
  return runImport(
    {
      permission: "donation:create",
      noun: "donation",
      parse: parseDonationImport,
      amount: (r) => r.input.amount,
      preview: (r) => ({
        line: r.line,
        title: r.input.donorName,
        subtitle: r.input.donorMobile ?? null,
        category: r.categoryName,
        paymentMethod: r.input.paymentMethod,
        date: r.input.donationDate,
        amount: r.input.amount,
      }),
      save: importDonations,
      paths: ["/dashboard", "/donations", "/reports"],
    },
    formData,
  );
}

export async function importExpensesCsvAction(_prev: ImportState, formData: FormData): Promise<ImportState> {
  return runImport(
    {
      permission: "expense:create",
      noun: "expense",
      parse: parseExpenseImport,
      amount: (r) => r.input.amount,
      preview: (r) => ({
        line: r.line,
        title: r.input.paidTo,
        subtitle: r.input.description ?? null,
        category: r.categoryName,
        paymentMethod: r.input.paymentMethod,
        date: r.input.expenseDate,
        amount: r.input.amount,
      }),
      save: importExpenses,
      paths: ["/dashboard", "/expenditures", "/reports"],
    },
    formData,
  );
}
