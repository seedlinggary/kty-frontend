import { prisma } from "@/lib/prisma";
import type { MembershipTier, MembershipStatus } from "@/lib/generated/prisma/client";

export type LapsedMember = {
  membershipId: string;
  fullName: string;
  tier: MembershipTier;
  monthlyAgorot: number;
  status: MembershipStatus;
  lastPaymentAt: Date;
  lastPaymentAgorot: number;
};

export type LapsedGroup = {
  key: string;
  familyId: string | null;
  displayName: string;
  phone: string | null;
  email: string | null;
  members: LapsedMember[];
  lastPaymentAt: Date;
};

/**
 * A membership counts as "used to pay, then stopped" when it's currently
 * CANCELLED or PAST_DUE *and* has at least one real Transaction - otherwise
 * it never actually paid in the first place, a different (sign-up-only)
 * problem. Grouped by family so a household with one still-ACTIVE
 * membership elsewhere isn't flagged just because an old duplicate record
 * under the same family was cancelled.
 */
export async function getLapsedFamilies(): Promise<LapsedGroup[]> {
  const candidates = await prisma.membership.findMany({
    where: { status: { in: ["CANCELLED", "PAST_DUE"] } },
    include: {
      transactions: { orderBy: { receivedAt: "desc" }, take: 1 },
      family: { select: { id: true, fullName: true, phone: true, email: true, memberships: { select: { status: true } } } },
    },
  });

  const lapsed = candidates.filter(
    (m) => m.transactions.length > 0 && !m.family?.memberships.some((fm) => fm.status === "ACTIVE")
  );

  const groups = new Map<string, LapsedGroup>();
  for (const m of lapsed) {
    const key = m.familyId ?? `membership:${m.id}`;
    const member: LapsedMember = {
      membershipId: m.id,
      fullName: m.fullName,
      tier: m.tier,
      monthlyAgorot: m.monthlyAgorot,
      status: m.status,
      lastPaymentAt: m.transactions[0].receivedAt,
      lastPaymentAgorot: m.transactions[0].amountAgorot,
    };

    const existing = groups.get(key);
    if (existing) {
      existing.members.push(member);
      if (member.lastPaymentAt > existing.lastPaymentAt) existing.lastPaymentAt = member.lastPaymentAt;
    } else {
      groups.set(key, {
        key,
        familyId: m.familyId,
        displayName: m.family?.fullName ?? m.fullName,
        phone: m.family?.phone ?? m.phone,
        email: m.family?.email ?? m.email,
        members: [member],
        lastPaymentAt: member.lastPaymentAt,
      });
    }
  }

  return [...groups.values()].sort((a, b) => b.lastPaymentAt.getTime() - a.lastPaymentAt.getTime());
}
