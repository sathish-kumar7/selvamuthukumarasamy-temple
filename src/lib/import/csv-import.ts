import { parseCsv } from "@/lib/csv";
import { isValidIsoDate } from "@/lib/dates";
import { PAYMENT_METHOD_LABELS } from "@/lib/constants";
import type { PaymentMethod } from "@/generated/prisma/enums";

export const IMPORT_MAX_ROWS = 5000;
/** Leaves headroom under the 5 MB Server Action body limit (next.config.ts). */
export const IMPORT_MAX_BYTES = 4 * 1024 * 1024;

export interface ImportColumn<K extends string = string> {
  key: K;
  /** Heading written to the template. */
  header: string;
  required: boolean;
  /** Other accepted headings, compared after lowercasing and removing non-alphanumerics. */
  aliases: readonly string[];
  /** Value for the template's sample row. "{category}" and "{today}" are filled in by the page. */
  sample: string;
}

export interface RowError {
  line: number;
  messages: string[];
}

export interface ImportRecord<K extends string> {
  line: number;
  get: (key: K) => string;
}

export interface ReadResult<K extends string> {
  fileErrors: string[];
  warnings: string[];
  records: ImportRecord<K>[];
}

export const normaliseHeading = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Parses the CSV text and maps its header row onto `columns`. */
export function readImportFile<K extends string>(text: string, columns: readonly ImportColumn<K>[]): ReadResult<K> {
  const result: ReadResult<K> = { fileErrors: [], warnings: [], records: [] };
  const rows = parseCsv(text);
  if (rows.length === 0) {
    result.fileErrors.push("The file is empty.");
    return result;
  }
  const [header, ...data] = rows;
  const index = new Map<K, number>();
  const unknown: string[] = [];
  header.cells.forEach((cell, i) => {
    const n = normaliseHeading(cell);
    const col = columns.find((c) => normaliseHeading(c.header) === n || normaliseHeading(c.key) === n || c.aliases.includes(n));
    if (col && !index.has(col.key)) index.set(col.key, i);
    else if (cell.trim()) unknown.push(cell.trim());
  });

  const missing = columns.filter((c) => c.required && !index.has(c.key)).map((c) => `“${c.header}”`);
  if (missing.length) {
    result.fileErrors.push(
      `Missing required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Download the template and keep its first row (the column headings).`,
    );
    return result;
  }
  if (unknown.length) result.warnings.push(`Ignored unrecognised column${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.`);
  if (data.length === 0) {
    result.fileErrors.push("The file has column headings but no records.");
    return result;
  }
  if (data.length > IMPORT_MAX_ROWS) {
    result.fileErrors.push(`The file has ${data.length.toLocaleString("en-IN")} records; at most ${IMPORT_MAX_ROWS.toLocaleString("en-IN")} can be imported at once. Split it into smaller files.`);
    return result;
  }

  result.records = data.map((r) => ({
    line: r.line,
    get: (key: K) => {
      const i = index.get(key);
      return i === undefined ? "" : (r.cells[i] ?? "").trim();
    },
  }));
  return result;
}

const PAYMENT_ALIASES: Record<string, PaymentMethod> = {
  cash: "CASH",
  upi: "UPI",
  gpay: "UPI",
  googlepay: "UPI",
  phonepe: "UPI",
  paytm: "UPI",
  banktransfer: "BANK_TRANSFER",
  bank: "BANK_TRANSFER",
  neft: "BANK_TRANSFER",
  rtgs: "BANK_TRANSFER",
  imps: "BANK_TRANSFER",
  cheque: "CHEQUE",
  check: "CHEQUE",
  chq: "CHEQUE",
  other: "OTHER",
};

/** Blank means Cash. Returns null when the value is not recognised. */
export function parsePaymentMethod(raw: string): PaymentMethod | null {
  if (!raw.trim()) return "CASH";
  return PAYMENT_ALIASES[normaliseHeading(raw)] ?? null;
}

export const PAYMENT_METHOD_HINT = Object.values(PAYMENT_METHOD_LABELS).join(", ");

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Accepts YYYY-MM-DD, or day-first DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY and DD-Mon-YYYY. Returns ISO or null. */
export function parseImportDate(raw: string): string | null {
  const v = raw.trim();
  if (isValidIsoDate(v)) return v;
  const m = v.match(/^(\d{1,2})[/.\- ]([a-z]{3,9}|\d{1,2})[/.\- ](\d{2}|\d{4})$/i);
  if (!m) return null;
  const day = Number(m[1]);
  const month = /^\d+$/.test(m[2]) ? Number(m[2]) : MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return isValidIsoDate(iso) ? iso : null;
}

/** Prefixes the column name unless the message already makes the field clear ("Donor name is required", "Enter a valid email"). */
export function withLabel(label: string, message: string): string {
  return message.toLowerCase().includes(label.toLowerCase()) || /^enter /i.test(message) ? message : `${label}: ${message}`;
}

/** Strips a leading ₹ / Rs / INR so "₹1,001" validates like "1001". */
export const stripCurrency = (raw: string) => raw.replace(/^(₹|rs\.?|inr)\s*/i, "");

/** Sums canonical decimal strings exactly (in paise). */
export function sumAmounts(amounts: string[]): string {
  const paise = amounts.reduce((sum, a) => sum + Math.round(Number(a) * 100), 0);
  return (paise / 100).toFixed(2);
}

/** Splits an array for bulk inserts, keeping each statement well under Postgres' bind-parameter limit. */
export function chunk<T>(items: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Fills the "{category}" / "{today}" placeholders of a template's sample row. */
export function buildTemplate(columns: readonly ImportColumn[], fill: { category: string; today: string }) {
  return {
    headers: columns.map((c) => c.header),
    sample: columns.map((c) => c.sample.replace("{category}", fill.category).replace("{today}", fill.today)),
  };
}

export interface ImportPreviewRow {
  line: number;
  title: string;
  subtitle: string | null;
  category: string;
  paymentMethod: string;
  date: string;
  amount: string;
}

export interface ImportState {
  status: "idle" | "invalid" | "ready" | "imported";
  message?: string;
  fileName?: string;
  fileErrors?: string[];
  rowErrors?: RowError[];
  warnings?: string[];
  count?: number;
  totalAmount?: string;
  /** First rows only; the full file stays in the browser until Import is pressed. */
  preview?: ImportPreviewRow[];
  firstNumber?: string;
  lastNumber?: string;
}

export const IMPORT_PREVIEW_ROWS = 50;
