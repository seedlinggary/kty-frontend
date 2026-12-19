/**
 * Generates the master CSV directly from whatever database DATABASE_URL
 * points at when this runs - lib/prisma.ts reads that env var once, at
 * import time, so setting DATABASE_URL to the production connection string
 * before running this (same pattern as `prisma migrate deploy` against
 * production) produces the real master export without touching the
 * running dev server or its session/auth at all. Read-only - no writes
 * happen anywhere in this path.
 *
 * Usage (cmd.exe):
 *   set DATABASE_URL=<production connection string>
 *   npx tsx scripts/export-master-csv.ts
 *   set DATABASE_URL=
 */
import { writeFileSync, mkdirSync } from "fs";
import { buildMasterExportCsv } from "../lib/family-master-export";
import { prisma } from "../lib/prisma";

async function main() {
  const csv = await buildMasterExportCsv();
  mkdirSync("exports", { recursive: true });
  const filename = `exports/master-export-${new Date().toISOString().slice(0, 10)}.csv`;
  writeFileSync(filename, csv, "utf-8");
  console.log(`Saved to ${filename}`);
  console.log(`Rows: ${csv.split("\r\n").length - 1}`); // minus header row
}
main()
  .then(() => prisma.$disconnect())
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
