import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function retiredResponse() {
  return NextResponse.json(
    {
      error:
        "The legacy E2B sandbox-proxy endpoint has been replaced by autonomous Cloudflare Workers & Queues execution. Refresh the page to load the current app.",
    },
    { status: 410 },
  );
}

export async function GET() {
  return retiredResponse();
}

export async function POST() {
  return retiredResponse();
}

export async function DELETE() {
  return new NextResponse(null, { status: 204 });
}
