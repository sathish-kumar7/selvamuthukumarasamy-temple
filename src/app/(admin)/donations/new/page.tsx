import type { Metadata } from "next";
import Link from "next/link";
import { requireUser } from "@/lib/auth/current-user";
import { getActiveCategories, getDonationById } from "@/lib/donations/service";
import { formatINR } from "@/lib/money";
import { todayIsoDate } from "@/lib/dates";
import { createDonationAction } from "@/actions/donations";
import { importDonationsCsvAction } from "@/actions/csv-import";
import { DONATION_IMPORT_COLUMNS } from "@/lib/donations/import";
import { buildTemplate } from "@/lib/import/csv-import";
import { CsvImport } from "@/components/import/csv-import";
import { PageHeader } from "@/components/ui/page-header";
import { DonationForm } from "@/components/donations/donation-form";
import { Alert } from "@/components/ui/alert";

export const metadata: Metadata = { title: "Add donation" };

export default async function NewDonationPage(props: PageProps<"/donations/new">) {
  const [, searchParams] = await Promise.all([requireUser(), props.searchParams]);
  const savedId = typeof searchParams.saved === "string" ? searchParams.saved : null;
  const [categories, saved] = await Promise.all([getActiveCategories(), savedId ? getDonationById(savedId) : null]);

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Add donation" description="Record a donation and generate the receipt in one step." />
      <CsvImport
        action={importDonationsCsvAction}
        noun="donation"
        numberLabel="Receipts"
        titleHeading="Donor"
        categoryHeading="Purpose"
        listHref="/donations"
        template={{
          ...buildTemplate(DONATION_IMPORT_COLUMNS, { category: categories[0]?.name ?? "", today: todayIsoDate() }),
          fileName: "donations-template.csv",
        }}
      />
      {saved ? (
        <Alert tone="success" className="mb-6" title={`Saved ${saved.receiptNumber} · ${formatINR(saved.amount)} from ${saved.donor.name}`}>
          Ready for the next donation.{" "}
          <Link href={`/donations/${saved.id}`} className="font-medium underline">
            View receipt
          </Link>
        </Alert>
      ) : null}
      {categories.length === 0 ? (
        <Alert tone="warning" className="mb-6" title="No donation purposes configured">
          An administrator must add at least one donation category in Settings before donations can be recorded.
        </Alert>
      ) : null}
      {/* Keyed by the last saved donation so "Save & add another" starts from a fresh form. */}
      <DonationForm
        key={savedId ?? "new"}
        mode="create"
        action={createDonationAction}
        categories={categories}
        cancelHref="/dashboard"
        defaultValues={{
          donorName: "",
          donorMobile: "",
          donorEmail: "",
          donorAddress: "",
          amount: "",
          categoryId: categories.length === 1 ? categories[0].id : "",
          paymentMethod: "CASH",
          transactionReference: "",
          donationDate: todayIsoDate(),
          manualReceiptNumber: "",
          notes: "",
        }}
      />
    </div>
  );
}
