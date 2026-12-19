import { NextResponse } from "next/server";
import { buildMasterExportCsv } from "@/lib/family-master-export";

export async function GET() {
  const csv = await buildMasterExportCsv();
  const filename = `master-${new Date().toISOString().slice(0, 10)}.csv`;

  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
