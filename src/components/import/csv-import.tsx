"use client";

import { startTransition, useActionState, useRef, useState } from "react";
import Link from "next/link";
import { FileDown, Loader2, Upload, X } from "lucide-react";
import { PAYMENT_METHOD_LABELS } from "@/lib/constants";
import { formatINR } from "@/lib/money";
import { formatIsoDate } from "@/lib/dates";
import { toCsv } from "@/lib/csv";
import { IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, type ImportState } from "@/lib/import/csv-import";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Table, TableWrapper, Td, Th } from "@/components/ui/table";

interface Props {
  action: (prev: ImportState, formData: FormData) => Promise<ImportState>;
  /** Singular, lower case: "donation" / "expense". */
  noun: string;
  /** "Receipts" / "Vouchers" — what the generated numbers are called. */
  numberLabel: string;
  titleHeading: string;
  categoryHeading: string;
  template: { headers: string[]; sample: string[]; fileName: string };
  listHref: string;
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-IN")} ${word}${n === 1 ? "" : "s"}`;

/** "Template" + "Import CSV" buttons, plus the check → preview → import panel below them. */
export function CsvImport({ action, noun, numberLabel, titleHeading, categoryHeading, template, listHref }: Props) {
  const [state, formAction, pending] = useActionState(action, { status: "idle" } as ImportState);
  const [file, setFile] = useState<File | null>(null);
  const [intent, setIntent] = useState<"check" | "import">("check");
  const [clientError, setClientError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function submit(f: File, i: "check" | "import") {
    const fd = new FormData();
    fd.set("file", f);
    fd.set("intent", i);
    setIntent(i);
    startTransition(() => formAction(fd));
  }

  function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = ""; // allow re-selecting the same (fixed) file
    if (!f) return;
    setOpen(true);
    if (f.size > IMPORT_MAX_BYTES) {
      setFile(null);
      setClientError(`${f.name} is larger than 4 MB. Split it into smaller files.`);
      return;
    }
    setClientError(null);
    setFile(f);
    submit(f, "check");
  }

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([toCsv(template.headers, [template.sample])], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = template.fileName;
    a.click();
    URL.revokeObjectURL(url);
  }

  const close = () => {
    setOpen(false);
    setFile(null);
    setClientError(null);
  };

  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={downloadTemplate}>
          <FileDown className="size-4" aria-hidden /> Template
        </Button>
        <Button type="button" variant="outline" onClick={() => inputRef.current?.click()} disabled={pending}>
          {pending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Upload className="size-4" aria-hidden />} Import CSV
        </Button>
        <input ref={inputRef} type="file" accept=".csv,text/csv" className="hidden" onChange={onPick} />
        <p className="text-xs text-stone-500">Fill the template in Excel, save as CSV, then import (up to {IMPORT_MAX_ROWS.toLocaleString("en-IN")} {noun}s).</p>
      </div>

      {open ? (
        <Card className="mt-4">
          <CardHeader
            title={pending ? (intent === "import" ? `Importing ${file?.name ?? ""}…` : `Checking ${file?.name ?? ""}…`) : `CSV import${state.fileName ? ` · ${state.fileName}` : ""}`}
            description={pending ? "Please wait. Large files can take up to a minute." : undefined}
            actions={
              !pending ? (
                <button type="button" onClick={close} className="rounded-md p-2 text-stone-500 hover:bg-stone-100 hover:text-stone-900" title="Close">
                  <X className="size-4" aria-hidden />
                  <span className="sr-only">Close</span>
                </button>
              ) : null
            }
          />
          {!pending ? (
            <CardBody className="space-y-4">
              {clientError ? <Alert tone="error">{clientError}</Alert> : <Result state={state} {...{ noun, numberLabel, titleHeading, categoryHeading, listHref }} />}
              {!clientError && state.status === "ready" && file ? (
                <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                  <Button type="button" variant="outline" size="lg" onClick={close}>
                    Cancel
                  </Button>
                  <Button type="button" size="lg" onClick={() => submit(file, "import")}>
                    Import {plural(state.count ?? 0, noun)}
                  </Button>
                </div>
              ) : null}
            </CardBody>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}

function Result({
  state,
  noun,
  numberLabel,
  titleHeading,
  categoryHeading,
  listHref,
}: { state: ImportState } & Pick<Props, "noun" | "numberLabel" | "titleHeading" | "categoryHeading" | "listHref">) {
  if (state.status === "imported") {
    return (
      <Alert tone="success" title={`Imported ${plural(state.count ?? 0, noun)} · ${formatINR(state.totalAmount ?? "0")}`}>
        {numberLabel} {state.firstNumber}
        {state.lastNumber !== state.firstNumber ? ` to ${state.lastNumber}` : ""}.{" "}
        <Link href={listHref} className="font-medium underline">
          View {noun}s
        </Link>
      </Alert>
    );
  }

  const warnings = state.warnings?.length ? (
    <Alert tone="warning" title="Please check">
      <ul className="list-disc pl-5">
        {state.warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </Alert>
  ) : null;

  if (state.status === "invalid") {
    return (
      <>
        <Alert tone="error" title="Not imported">
          {state.message}
          {state.fileErrors?.length ? (
            <ul className="mt-1 list-disc pl-5">
              {state.fileErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          ) : null}
        </Alert>
        {warnings}
        {state.rowErrors?.length ? (
          <TableWrapper className="max-h-96 overflow-y-auto">
            <Table>
              <thead>
                <tr>
                  <Th className="w-20">Line</Th>
                  <Th>Problem</Th>
                </tr>
              </thead>
              <tbody>
                {state.rowErrors.map((r) => (
                  <tr key={r.line}>
                    <Td className="font-mono text-xs">{r.line}</Td>
                    <Td>
                      <ul className="space-y-0.5 text-red-700">
                        {r.messages.map((m) => (
                          <li key={m}>{m}</li>
                        ))}
                      </ul>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </TableWrapper>
        ) : null}
      </>
    );
  }

  if (state.status === "ready" && state.preview) {
    const count = state.count ?? 0;
    return (
      <>
        <Alert tone="info" title={`${plural(count, noun)} ready to import · total ${formatINR(state.totalAmount ?? "0")}`}>
          Nothing has been saved yet. {numberLabel} are numbered in file order when you press Import.
        </Alert>
        {warnings}
        <TableWrapper className="max-h-96 overflow-y-auto">
          <Table>
            <thead>
              <tr>
                <Th className="w-16">Line</Th>
                <Th>{titleHeading}</Th>
                <Th className="hidden md:table-cell">{categoryHeading}</Th>
                <Th className="hidden sm:table-cell">Method</Th>
                <Th className="hidden sm:table-cell">Date</Th>
                <Th className="text-right">Amount</Th>
              </tr>
            </thead>
            <tbody>
              {state.preview.map((r) => (
                <tr key={r.line}>
                  <Td className="font-mono text-xs">{r.line}</Td>
                  <Td>
                    <span className="font-medium">{r.title}</span>
                    {r.subtitle ? <span className="block text-xs text-stone-500">{r.subtitle}</span> : null}
                  </Td>
                  <Td className="hidden md:table-cell">{r.category}</Td>
                  <Td className="hidden sm:table-cell">{PAYMENT_METHOD_LABELS[r.paymentMethod] ?? r.paymentMethod}</Td>
                  <Td className="hidden whitespace-nowrap sm:table-cell">{formatIsoDate(r.date)}</Td>
                  <Td className="text-right tabular-nums">{formatINR(r.amount)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </TableWrapper>
        {count > state.preview.length ? <p className="text-sm text-stone-500">Showing the first {state.preview.length} of {count.toLocaleString("en-IN")}.</p> : null}
      </>
    );
  }
  return null;
}
