// @vitest-environment jsdom
/**
 * pollJobEvents cold-window semantics — the OTHER half of the long-job
 * streaming regression.
 *
 * A stream window that lands on a cold serverless instance has NO cached
 * worker record: pollJobEvents never contacts the Worker at all. The old
 * code returned jobUnknown:false + job:null, which the bridge read as "the
 * Worker CONFIRMED the job does not exist" and answered with a terminal
 * done{FAILED} — permanently killing the client's live pump. The fixed
 * contract: no worker record (or a transport failure) with an empty DB
 * mirror means UNKNOWN, never confirmed-missing.
 */
import { describe, expect, it, vi } from "vitest";
import { CloudflareExecutionAdapter } from "./cloudflare-execution";

vi.mock("@/lib/cloudflare", () => ({
  callWorkerSigned: vi.fn(),
}));
vi.mock("./checkpoint-manager", () => ({
  syncWorkerJobStateToDb: vi.fn(async () => undefined),
}));
vi.mock("./job-manager", () => ({
  createBackgroundJob: vi.fn(),
  getBackgroundJobForUser: vi.fn(async () => null),
  mapDbJobToRecord: vi.fn(
    (row: { id: string; status: string }) => ({ id: row.id, status: row.status }) as never,
  ),
  mapWorkerJobToRecord: vi.fn(),
  persistWorkerEventsToDb: vi.fn(async () => undefined),
  readDurableJobEvents: vi.fn(async () => []),
}));

import { callWorkerSigned } from "@/lib/cloudflare";

const WORKER = { workerUrl: "https://w.example.workers.dev", workerAuthSecret: "s3cret" };

describe("pollJobEvents without a worker record (cold instance windows)", () => {
  it("reports UNKNOWN (not confirmed-missing) when it never contacted the Worker", async () => {
    const adapter = new CloudflareExecutionAdapter();
    const polled = await adapter.pollJobEvents("u1", "x_job", 0, undefined, 20_000);
    expect(callWorkerSigned).not.toHaveBeenCalled();
    expect(polled.events).toEqual([]);
    expect(polled.job).toBeNull();
    // THE regression: this used to be jobUnknown:false → the bridge
    // answered the window rollover with a terminal done{FAILED}.
    expect(polled.jobUnknown).toBe(true);
  });

  it("reports UNKNOWN on a transport failure with an empty mirror (unchanged)", async () => {
    vi.mocked(callWorkerSigned).mockRejectedValueOnce(new Error("network blip"));
    const adapter = new CloudflareExecutionAdapter();
    const polled = await adapter.pollJobEvents("u1", "x_job", 0, WORKER, 20_000);
    expect(polled.jobUnknown).toBe(true);
  });

  it("reports a real mirror row as KNOWN (DB-backed deployments keep landing)", async () => {
    const { getBackgroundJobForUser } = await import("./job-manager");
    vi.mocked(getBackgroundJobForUser).mockResolvedValueOnce({
      id: "x_job",
      status: "RUNNING",
    } as Awaited<ReturnType<typeof getBackgroundJobForUser>>);
    const adapter = new CloudflareExecutionAdapter();
    const polled = await adapter.pollJobEvents("u1", "x_job", 0, undefined, 20_000);
    expect(polled.jobUnknown).toBe(false);
  });
});
