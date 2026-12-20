"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import { recordAuditLog } from "@/lib/audit-log";
import {
  fetchKevaList,
  fetchKevaDetail,
  isNedarimReportingConfigured,
  type KevaListEntry,
} from "@/lib/nedarim-reports";
import { shekelsToAgorot } from "@/lib/money";
import { generateBillId } from "@/lib/billid";
import { MEMBERSHIP_PRICES_AGOROT } from "@/lib/memberships";
import { toNumber, parseNedarimDate } from "@/lib/nedarim-parsing";
import type { MembershipTier, MembershipStatus } from "@/lib/generated/prisma/client";

// Kept small deliberately: each Keva needs its own NedarimPlus API call
// (GetKevaId) plus several DB round trips, and the whole thing runs inside
// one serverless function invocation with a hard wall-clock limit (this is
// what was silently cutting the import off after 3-5 minutes, a few dozen
// members in - not a crash in the usual sense, just Vercel ending the
// function). Processing a small batch per call and having the button
// re-invoke this with the next offset keeps every single call comfortably
// short, and means a slow/flaky NedarimPlus response only ever costs that
// one batch, never the members already imported before it.
const BATCH_SIZE = 5;

export type ImportNedarimMembersResult =
  | {
      ok: true;
      imported: number;
      skipped: number;
      paymentsImported: number;
      relinked: number;
      duplicatesRemoved: number;
      processed: number;
      total: number;
      done: boolean;
      // Echoed back so the caller can pass it into the next batch's call
      // instead of re-fetching - see importNedarimMembersAction.
      kevaList: KevaListEntry[];
    }
  | { ok: false; error: string };

function inferTier(amountAgorot: number): MembershipTier {
  const associate = MEMBERSHIP_PRICES_AGOROT.ASSOCIATE;
  const full = MEMBERSHIP_PRICES_AGOROT.FULL;
  return Math.abs(amountAgorot - full) < Math.abs(amountAgorot - associate) ? "FULL" : "ASSOCIATE";
}

/**
 * ACTIVE/PAST_DUE/CANCELLED here is a snapshot read of whatever NedarimPlus
 * last reported for this standing order at import/re-sync time: Enabled=0
 * means NedarimPlus shows it as off, and a non-empty ErrorText means the
 * last charge attempt NedarimPlus tried for it was declined. Separately
 * from this, our own daily check (see /api/cron/detect-payment-failures)
 * also marks any ACTIVE membership PAST_DUE on its own if its nextChargeDate
 * passes with no new charge recorded - so PAST_DUE can show up either from
 * this import/re-sync or from that ongoing check, whichever notices first.
 */
function inferStatus(keva: KevaListEntry): MembershipStatus {
  if (toNumber(keva.Enabled) === 0) return "CANCELLED";
  if (keva.ErrorText) return "PAST_DUE";
  return "ACTIVE";
}

/**
 * Pulls in a standing order's full charge history (GetKevaId) and creates a
 * Transaction for any successful charge (HistoryData ID 1) we don't already
 * have, matched by NedarimPlus's own TransactionId so this is safe to run
 * repeatedly without ever duplicating a charge - including for a membership
 * that already has some history from our own webhook, in case a webhook
 * delivery was ever missed. Also backfills nedarimPaymentsMade/Remaining and
 * lastChargeAt from the same call.
 *
 * Per-entry Amount isn't always present in practice even for a successful
 * charge (NedarimPlus's own docs only promise it's blank for a cancelled/
 * declined one) - when it's missing or unparseable, this falls back to the
 * standing order's own recurring amount rather than recording a clearly-
 * wrong ₪0. Also retroactively fixes any ₪0 a past run already left behind
 * from before this fallback existed, for exactly the same reason.
 *
 * Fetches every existing Transaction for this membership once up front
 * (rather than one findFirst per history entry) so a standing order with a
 * long history costs one extra query, not one per past charge.
 */
async function syncMembershipHistory(
  membershipId: string,
  kevaId: string,
  fallbackAmountAgorot: number
): Promise<number> {
  const detail = await fetchKevaDetail(kevaId);
  if (!detail) return 0;

  const paymentsMade = toNumber(detail.KevaSuccess);
  const paymentsRemaining = toNumber(detail.KevaTashlumim);
  await prisma.membership.update({
    where: { id: membershipId },
    data: {
      nedarimPaymentsMade: paymentsMade ?? undefined,
      nedarimPaymentsRemaining: paymentsRemaining ?? undefined,
    },
  });

  const history = detail.HistoryData ?? [];
  const existingTransactions = await prisma.transaction.findMany({
    where: { membershipId, nedarimTransactionId: { not: null } },
  });
  const byTransactionId = new Map(existingTransactions.map((t) => [t.nedarimTransactionId, t]));

  let imported = 0;
  let latestChargeAt: Date | null = null;

  for (const entry of history) {
    if (toNumber(entry.ID) !== 1 || !entry.TransactionId) continue;

    const amount = toNumber(entry.Amount);
    const isEstimated = !(amount != null && amount > 0);
    const amountAgorot = isEstimated ? fallbackAmountAgorot : shekelsToAgorot(amount!);
    const receivedAt = parseNedarimDate(entry.Date) ?? new Date();

    const existing = byTransactionId.get(entry.TransactionId);
    if (existing) {
      const fixes: { amountAgorot?: number; amountIsEstimated?: boolean; receivedAt?: Date } = {};
      if (existing.amountAgorot === 0 && amountAgorot > 0) fixes.amountAgorot = amountAgorot;
      // Backfills the estimated flag for anything imported before this
      // flag existed, same re-sync-fixes-everything pattern as the amount
      // and date corrections just above/below.
      if (existing.amountIsEstimated !== isEstimated) fixes.amountIsEstimated = isEstimated;
      // Only ever correct a date we imported ourselves, and only when the
      // newly-parsed value is meaningfully different - never touches a
      // webhook-sourced transaction's own recorded time.
      if (
        existing.source === "nedarim-import" &&
        Math.abs(receivedAt.getTime() - existing.receivedAt.getTime()) > 60_000
      ) {
        fixes.receivedAt = receivedAt;
      }
      if (Object.keys(fixes).length > 0) {
        await prisma.transaction.update({ where: { id: existing.id }, data: fixes });
      }
      if (!latestChargeAt || receivedAt > latestChargeAt) latestChargeAt = receivedAt;
      continue;
    }

    try {
      await prisma.transaction.create({
        data: {
          membershipId,
          nedarimTransactionId: entry.TransactionId,
          amountAgorot,
          amountIsEstimated: isEstimated,
          source: "nedarim-import",
          receivedAt,
        },
      });
      imported++;
    } catch (err) {
      // The upfront byTransactionId lookup only sees rows that existed when
      // this call started - two overlapping import/re-sync calls for the
      // same membership (e.g. a double-click on "Continue Import") can both
      // pass that check for the same TransactionId before either commits.
      // The unique constraint on nedarimTransactionId is the real backstop;
      // losing this race just means skip it, the other call already
      // recorded it (confirmed in production: this exact race had silently
      // double-inserted several real charges before the constraint existed).
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    }
    if (!latestChargeAt || receivedAt > latestChargeAt) latestChargeAt = receivedAt;
  }

  if (latestChargeAt) {
    const current = await prisma.membership.findUnique({ where: { id: membershipId }, select: { lastChargeAt: true } });
    if (!current?.lastChargeAt || latestChargeAt > current.lastChargeAt) {
      await prisma.membership.update({ where: { id: membershipId }, data: { lastChargeAt: latestChargeAt } });
    }
  }

  return imported;
}

/**
 * A standing order that was charged before its Membership existed here (set
 * up directly in NedarimPlus between two imports, or missing the MEM-
 * reference some other way) lands as an ExternalTransaction instead, keyed
 * by the same KevaId - confirmed in production for 6 real members whose
 * standing orders predated a re-import by weeks. Now that importOne has just
 * created/synced the real Membership and its Transaction history for this
 * KevaId, any ExternalTransaction sharing that KevaId is a stray: this
 * re-links the Membership to whatever family staff had already combined
 * those strays into (only when every stray that has a family agrees on the
 * same one - an ambiguous split is left for staff to resolve by hand rather
 * than guessed at), then removes only the strays actually confirmed
 * duplicated by a Transaction NedarimPlus's own TransactionId matches -
 * never a blanket delete-by-KevaId.
 */
async function reconcileExternalTransactions(membershipId: string, kevaId: string): Promise<{ relinked: boolean; duplicatesRemoved: number }> {
  if (!kevaId) return { relinked: false, duplicatesRemoved: 0 };

  const strays = await prisma.externalTransaction.findMany({ where: { kevaId } });
  if (strays.length === 0) return { relinked: false, duplicatesRemoved: 0 };

  const membership = await prisma.membership.findUnique({ where: { id: membershipId }, select: { familyId: true } });
  let relinked = false;
  if (membership && !membership.familyId) {
    const familyIds = [...new Set(strays.map((s) => s.familyId).filter((id): id is string => id != null))];
    if (familyIds.length === 1) {
      await prisma.membership.update({ where: { id: membershipId }, data: { familyId: familyIds[0] } });
      await recordAuditLog({
        action: "linked_membership_after_import",
        recordType: "membership",
        recordId: membershipId,
        changes: { familyId: { before: null, after: familyIds[0] } },
      });
      relinked = true;
    }
  }

  const ownTransactionIds = new Set(
    (
      await prisma.transaction.findMany({
        where: { membershipId, nedarimTransactionId: { not: null } },
        select: { nedarimTransactionId: true },
      })
    ).map((t) => t.nedarimTransactionId)
  );
  const duplicates = strays.filter((s) => s.nedarimTransactionId && ownTransactionIds.has(s.nedarimTransactionId));

  for (const dup of duplicates) {
    await recordAuditLog({
      action: "removed_duplicate_transaction",
      recordType: "externalTransaction",
      recordId: dup.id,
      changes: {
        reason: {
          before: null,
          after: `Duplicate of a payment now recorded on Membership kevaId=${kevaId} (amount ${dup.amountAgorot} agorot, received ${dup.receivedAt.toISOString()})`,
        },
      },
    });
  }
  if (duplicates.length > 0) {
    await prisma.externalTransaction.deleteMany({ where: { id: { in: duplicates.map((d) => d.id) } } });
  }

  return { relinked, duplicatesRemoved: duplicates.length };
}

async function importOne(keva: KevaListEntry): Promise<{ created: boolean; paymentsImported: number; relinked: boolean; duplicatesRemoved: number }> {
  let membership = await prisma.membership.findUnique({ where: { kevaId: keva.KevaId } });
  let created = false;

  if (membership) {
    // Signup date and next-charge date have no admin-editable UI anywhere
    // (nextChargeDate is otherwise only ever set by the webhook itself), so
    // both are always safe to correct from NedarimPlus's own report - fixes
    // anything imported before date parsing was correct. Never touches
    // status/tier/amount here: those can be deliberately changed by staff
    // (Cancel/Reactivate/Edit), so a re-sync leaves them alone.
    if (membership.createdBy === "nedarim-import") {
      const creationDate = parseNedarimDate(keva.CreationDate);
      const nextChargeDate = parseNedarimDate(keva.NextDate);
      const fixes: { createdAt?: Date; nextChargeDate?: Date } = {};
      if (creationDate && creationDate.getTime() !== membership.createdAt.getTime()) {
        fixes.createdAt = creationDate;
      }
      if (nextChargeDate && nextChargeDate.getTime() !== membership.nextChargeDate?.getTime()) {
        fixes.nextChargeDate = nextChargeDate;
      }
      if (Object.keys(fixes).length > 0) {
        membership = await prisma.membership.update({ where: { id: membership.id }, data: fixes });
      }
    }
  } else {
    const amount = toNumber(keva.Amount);
    // NedarimPlus's Amount field can be missing/unparseable on a standing
    // order's own listing (same unreliability already confirmed on its
    // per-charge HistoryData.Amount - see syncMembershipHistory). There's no
    // fallback rate to fall back to here (unlike a Transaction, which can
    // borrow the membership's own monthlyAgorot) - 0 is a placeholder, not a
    // real rate, so it's flagged rather than shown as if it were confirmed.
    const monthlyAgorotIsEstimated = amount == null;
    const monthlyAgorot = amount != null ? shekelsToAgorot(amount) : 0;
    membership = await prisma.membership.create({
      data: {
        referenceCode: generateBillId(),
        fullName: keva.ClientName?.trim() || "Unknown (imported)",
        email: keva.Mail?.trim() || "",
        phone: keva.Phone?.trim() || null,
        address: keva.Adresse?.trim() || null,
        city: keva.City?.trim() || null,
        tier: inferTier(monthlyAgorot),
        monthlyAgorot,
        monthlyAgorotIsEstimated,
        kevaId: keva.KevaId,
        status: inferStatus(keva),
        nextChargeDate: parseNedarimDate(keva.NextDate),
        createdAt: parseNedarimDate(keva.CreationDate) ?? undefined,
        createdBy: "nedarim-import",
      },
    });
    created = true;
  }

  const paymentsImported = await syncMembershipHistory(membership.id, keva.KevaId, membership.monthlyAgorot);
  const { relinked, duplicatesRemoved } = await reconcileExternalTransactions(membership.id, keva.KevaId);
  return { created, paymentsImported, relinked, duplicatesRemoved };
}

/**
 * Pulls in every standing order NedarimPlus already has on file - including
 * ones set up directly on NedarimPlus's own site before this system existed
 * - and creates a Membership here for any whose KevaId we don't already
 * have, then syncs its full charge history either way. Strictly read-only
 * against NedarimPlus: GetKevaJson/GetKevaId are both GET reports, nothing
 * here ever writes back to NedarimPlus or touches an existing standing
 * order. Safe to run repeatedly - a Membership already on file (matched by
 * KevaId) is never duplicated, and history is matched by NedarimPlus's own
 * TransactionId, so re-running only ever fills in what's still missing.
 *
 * Processes only BATCH_SIZE standing orders per call and reports back
 * `processed`/`total`/`done` so the caller can keep invoking this with the
 * next offset until finished - each individual NedarimPlus account can have
 * far more standing orders than fit in one serverless function's time
 * budget (confirmed: a full run was being cut off after a few dozen, a few
 * minutes in, well before reaching the end of the list).
 *
 * Also reconciles every Membership it touches against ExternalTransaction
 * (see reconcileExternalTransactions) - so a standing order that was charged
 * before its Membership existed here, and landed as an "other transaction"
 * in the meantime, gets relinked to its family and de-duplicated
 * automatically on the next import, not just the moment it's first created.
 *
 * GetKevaJson (the list fetch below) is rate-limited by NedarimPlus to 20
 * calls/hour, covering every standing order in one shot - calling it fresh
 * on every batch would exhaust that limit partway through a single big
 * import (confirmed: ~30 batches needed at BATCH_SIZE=5 once there are 100+
 * standing orders, well past 20). The caller is expected to pass back the
 * `kevaList` this returns on every call after the first, so the whole
 * multi-batch run only ever fetches the list once.
 */
export async function importNedarimMembersAction(
  offset: number = 0,
  cachedKevaList?: KevaListEntry[]
): Promise<ImportNedarimMembersResult> {
  if (!isNedarimReportingConfigured()) {
    return { ok: false, error: "NedarimPlus reporting isn't configured (missing NEDARIM_APIPASSWORD)." };
  }

  const kevaList = cachedKevaList ?? (await fetchKevaList());
  if (!kevaList) {
    return { ok: false, error: "Couldn't reach NedarimPlus's reporting API just now - try again shortly." };
  }

  const batch = kevaList.filter((k) => k.KevaId).slice(offset, offset + BATCH_SIZE);

  let imported = 0;
  let skipped = 0;
  let paymentsImported = 0;
  let relinked = 0;
  let duplicatesRemoved = 0;

  for (const keva of batch) {
    const result = await importOne(keva);
    if (result.created) imported++;
    else skipped++;
    paymentsImported += result.paymentsImported;
    if (result.relinked) relinked++;
    duplicatesRemoved += result.duplicatesRemoved;
  }

  const total = kevaList.filter((k) => k.KevaId).length;
  const processed = Math.min(offset + batch.length, total);

  revalidatePath("/admin/memberships");
  revalidatePath("/admin/other-transactions");
  revalidatePath("/admin/families");
  return {
    ok: true,
    imported,
    skipped,
    paymentsImported,
    relinked,
    duplicatesRemoved,
    processed,
    total,
    done: processed >= total,
    kevaList,
  };
}
