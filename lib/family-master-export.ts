import { prisma } from "@/lib/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import { toCsv, type CsvColumn } from "@/lib/csv";
import { agorotToShekels } from "@/lib/money";
import { formatAnswerForDisplay } from "@/lib/forms";

const COLUMNS: CsvColumn[] = [
  { key: "name", label: "Name" },
  { key: "phone", label: "Phone" },
  { key: "email", label: "Email" },
  { key: "address", label: "Address" },
  { key: "city", label: "City" },
  { key: "isMember", label: "Is Member" },
  { key: "membershipStatus", label: "Membership Status" },
  { key: "membershipType", label: "Membership Type" },
  { key: "membershipMonthlyAmount", label: "Membership Monthly Amount (ILS)" },
  { key: "lastMembershipPaymentDate", label: "Last Membership Payment Date" },
  { key: "lastMembershipPaymentAmount", label: "Last Membership Payment Amount (ILS)" },
  { key: "lastPaymentDate", label: "Last Payment Date (Any)" },
  { key: "lastPaymentAmount", label: "Last Payment Amount (ILS) (Any)" },
  { key: "totalDonationsPaid", label: "Total Donations Paid (ILS)" },
  { key: "totalHolidaySeatsPaid", label: "Total Holiday Seats Paid (ILS)" },
  { key: "totalOtherTransactions", label: "Total Other Transactions (ILS)" },
  { key: "totalPaymentLinksPaid", label: "Total Payment Links Paid (ILS)" },
  { key: "formSubmissionsCount", label: "Form Submissions Count" },
  { key: "selfReportedMemberHoliday", label: "Self-Reported Member? (Holiday Signup)" },
  { key: "selfReportedMemberForm", label: "Self-Reported Member? (Form)" },
  { key: "dataSource", label: "Data Source(s)" },
  { key: "notes", label: "Notes" },
  { key: "recordType", label: "Record Type" },
  { key: "recordId", label: "Record ID" },
];

const billInclude = { lineItems: { include: { holiday: true } }, transactions: true } satisfies Prisma.BillInclude;
const donationInclude = { transactions: true } satisfies Prisma.DonationInclude;
const membershipInclude = { transactions: true } satisfies Prisma.MembershipInclude;
const paymentLinkInclude = { transactions: true } satisfies Prisma.PaymentLinkInclude;
const formResponseInclude = { form: { include: { fields: true } } } satisfies Prisma.FormResponseInclude;

type BillRow = Prisma.BillGetPayload<{ include: typeof billInclude }>;
type DonationRow = Prisma.DonationGetPayload<{ include: typeof donationInclude }>;
type MembershipRow = Prisma.MembershipGetPayload<{ include: typeof membershipInclude }>;
type PaymentLinkRow = Prisma.PaymentLinkGetPayload<{ include: typeof paymentLinkInclude }>;
type FormResponseRow = Prisma.FormResponseGetPayload<{ include: typeof formResponseInclude }>;
type ExternalTransactionRow = Prisma.ExternalTransactionGetPayload<object>;

type Group = {
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  notes: string | null;
  recordType: string;
  recordId: string;
  bills: BillRow[];
  donations: DonationRow[];
  memberships: MembershipRow[];
  paymentLinks: PaymentLinkRow[];
  formResponses: FormResponseRow[];
  externalTransactions: ExternalTransactionRow[];
};

/** Finds the form field that looks like a yes/no "are you a member?" question and renders its answer - same label-matching approach as extractFormResponseIdentity, since a form response has no fixed columns of its own. */
function findMemberAnswer(response: FormResponseRow): string | null {
  const answers = response.answers as Record<string, unknown>;
  for (const field of response.form.fields) {
    if (!field.label.toLowerCase().includes("member")) continue;
    const text = formatAnswerForDisplay(field.type, answers[field.id]);
    if (text) return text;
  }
  return null;
}

function joinUnique(values: (string | null | undefined)[]): string {
  const seen = new Set<string>();
  for (const v of values) {
    const t = v?.trim();
    if (t) seen.add(t);
  }
  return Array.from(seen).join(", ");
}

function buildRow(g: Group) {
  const isActiveMember = g.memberships.some((m) => m.status === "ACTIVE");

  // "Last membership payment" - across every charge on every membership this
  // row covers (plural for a merged family with more than one).
  const membershipTransactions = g.memberships.flatMap((m) => m.transactions);
  const lastMembershipTx = membershipTransactions.reduce<(typeof membershipTransactions)[number] | null>(
    (latest, t) => (!latest || t.receivedAt > latest.receivedAt ? t : latest),
    null
  );

  // "Last payment, any kind" - every charge across every payable type this
  // row covers, plus each ExternalTransaction's own receivedAt/amount (it
  // has no separate Transaction row - the row itself is the payment event).
  type PaymentEvent = { receivedAt: Date; amountAgorot: number };
  const allPayments: PaymentEvent[] = [
    ...g.bills.flatMap((b) => b.transactions),
    ...g.donations.flatMap((d) => d.transactions),
    ...membershipTransactions,
    ...g.paymentLinks.flatMap((l) => l.transactions),
    ...g.externalTransactions.map((t) => ({ receivedAt: t.receivedAt, amountAgorot: t.amountAgorot })),
  ];
  const lastPayment = allPayments.reduce<PaymentEvent | null>(
    (latest, p) => (!latest || p.receivedAt > latest.receivedAt ? p : latest),
    null
  );

  const dataSources: string[] = [];
  if (g.memberships.length > 0) dataSources.push("Membership");
  if (g.donations.length > 0) dataSources.push("Donation");
  if (g.bills.length > 0) dataSources.push("Holiday Seats");
  if (g.paymentLinks.length > 0) dataSources.push("Payment Link");
  if (g.formResponses.length > 0) dataSources.push("Form");
  if (g.externalTransactions.length > 0) dataSources.push("Other Transaction");

  const selfReportedHoliday = joinUnique(g.bills.map((b) => (b.isMember ? "Yes" : "No")));
  const selfReportedForm = joinUnique(g.formResponses.map((r) => findMemberAnswer(r)));

  return {
    name: g.name,
    phone: g.phone ?? "",
    email: g.email ?? "",
    address: g.address ?? "",
    city: g.city ?? "",
    isMember: isActiveMember ? "Yes" : "No",
    membershipStatus: joinUnique(g.memberships.map((m) => m.status)),
    membershipType: joinUnique(g.memberships.map((m) => (m.tier === "FULL" ? "Full" : "Associate"))),
    membershipMonthlyAmount: joinUnique(g.memberships.map((m) => String(agorotToShekels(m.monthlyAgorot)))),
    lastMembershipPaymentDate: lastMembershipTx ? lastMembershipTx.receivedAt.toISOString().slice(0, 10) : "",
    lastMembershipPaymentAmount: lastMembershipTx ? agorotToShekels(lastMembershipTx.amountAgorot) : "",
    lastPaymentDate: lastPayment ? lastPayment.receivedAt.toISOString().slice(0, 10) : "",
    lastPaymentAmount: lastPayment ? agorotToShekels(lastPayment.amountAgorot) : "",
    totalDonationsPaid: agorotToShekels(g.donations.filter((d) => d.status === "PAID").reduce((s, d) => s + d.amountAgorot, 0)),
    totalHolidaySeatsPaid: agorotToShekels(g.bills.filter((b) => b.status === "PAID").reduce((s, b) => s + b.totalAgorot, 0)),
    totalOtherTransactions: agorotToShekels(g.externalTransactions.reduce((s, t) => s + t.amountAgorot, 0)),
    totalPaymentLinksPaid: agorotToShekels(g.paymentLinks.filter((l) => l.status === "PAID").reduce((s, l) => s + l.amountAgorot, 0)),
    formSubmissionsCount: g.formResponses.length || "",
    selfReportedMemberHoliday: selfReportedHoliday,
    selfReportedMemberForm: selfReportedForm,
    dataSource: g.recordType === "Family" ? joinUnique(dataSources) : g.recordType,
    notes: g.notes ?? "",
    recordType: g.recordType,
    recordId: g.recordId,
  };
}

/**
 * Builds the full master CSV - one row per Family (every linked record
 * folded in, never a separate row per item) plus one row per record of any
 * type that isn't linked to a family at all. Shared between the admin
 * export route (reads from whatever DATABASE_URL the running app is
 * configured with) and a standalone script (lib/prisma.ts reads
 * process.env.DATABASE_URL at import time, so running the script with a
 * different DATABASE_URL already set - e.g. production - points this at
 * that database instead, with no code change needed here).
 */
export async function buildMasterExportCsv(): Promise<string> {
  const families = await prisma.family.findMany({
    include: {
      bills: { include: billInclude },
      donations: { include: donationInclude },
      memberships: { include: membershipInclude },
      paymentLinks: { include: paymentLinkInclude },
      formResponses: { include: formResponseInclude },
      externalTransactions: true,
    },
    orderBy: { fullName: "asc" },
  });

  const [unlinkedBills, unlinkedDonations, unlinkedMemberships, unlinkedPaymentLinks, unlinkedFormResponses, unlinkedExternalTransactions] =
    await Promise.all([
      prisma.bill.findMany({ where: { familyId: null }, include: billInclude }),
      prisma.donation.findMany({ where: { familyId: null }, include: donationInclude }),
      prisma.membership.findMany({ where: { familyId: null }, include: membershipInclude }),
      prisma.paymentLink.findMany({ where: { familyId: null }, include: paymentLinkInclude }),
      prisma.formResponse.findMany({ where: { familyId: null, deletedAt: null }, include: formResponseInclude }),
      prisma.externalTransaction.findMany({ where: { familyId: null } }),
    ]);

  const emptyGroup = {
    bills: [] as BillRow[],
    donations: [] as DonationRow[],
    memberships: [] as MembershipRow[],
    paymentLinks: [] as PaymentLinkRow[],
    formResponses: [] as FormResponseRow[],
    externalTransactions: [] as ExternalTransactionRow[],
  };

  const rows = [
    // One row per Family - every linked record of every type folded into it,
    // never a separate row per item (that's the whole point of merging).
    ...families.map((f) =>
      buildRow({
        ...emptyGroup,
        name: f.fullName,
        phone: f.phone,
        email: f.email,
        address: f.address,
        city: f.city,
        notes: f.notes,
        recordType: "Family",
        recordId: f.id,
        bills: f.bills,
        donations: f.donations,
        memberships: f.memberships,
        paymentLinks: f.paymentLinks,
        formResponses: f.formResponses,
        externalTransactions: f.externalTransactions,
      })
    ),
    // Everything NOT linked to a family gets its own row - nowhere else for
    // it to show up otherwise.
    ...unlinkedBills.map((b) =>
      buildRow({ ...emptyGroup, name: b.fullName, phone: b.phone, email: b.email, address: null, city: null, notes: null, recordType: "Holiday Seats", recordId: b.id, bills: [b] })
    ),
    ...unlinkedDonations.map((d) =>
      buildRow({ ...emptyGroup, name: d.fullName, phone: d.phone, email: d.email, address: d.address, city: d.city, notes: null, recordType: "Donation", recordId: d.id, donations: [d] })
    ),
    ...unlinkedMemberships.map((m) =>
      buildRow({ ...emptyGroup, name: m.fullName, phone: m.phone, email: m.email, address: m.address, city: m.city, notes: null, recordType: "Membership", recordId: m.id, memberships: [m] })
    ),
    ...unlinkedPaymentLinks.map((l) =>
      buildRow({ ...emptyGroup, name: l.fullName ?? l.label, phone: l.phone, email: l.email, address: null, city: null, notes: null, recordType: "Payment Link", recordId: l.id, paymentLinks: [l] })
    ),
    ...unlinkedFormResponses.map((r) => {
      const answers = r.answers as Record<string, unknown>;
      const nameField = r.form.fields.find((f) => f.label.toLowerCase().includes("name"));
      const emailField = r.form.fields.find((f) => f.label.toLowerCase().includes("email"));
      const phoneField = r.form.fields.find((f) => f.label.toLowerCase().includes("phone") || f.label.toLowerCase().includes("mobile"));
      return buildRow({
        ...emptyGroup,
        name: (nameField && String(answers[nameField.id] ?? "").trim()) || `Form: ${r.form.title}`,
        phone: (phoneField && String(answers[phoneField.id] ?? "").trim()) || null,
        email: (emailField && String(answers[emailField.id] ?? "").trim()) || null,
        address: null,
        city: null,
        notes: null,
        recordType: "Form",
        recordId: r.id,
        formResponses: [r],
      });
    }),
    ...unlinkedExternalTransactions.map((t) =>
      buildRow({ ...emptyGroup, name: t.clientName ?? "Unknown", phone: t.phone, email: t.email, address: null, city: null, notes: null, recordType: "Other Transaction", recordId: t.id, externalTransactions: [t] })
    ),
  ];

  return toCsv(COLUMNS, rows);
}
