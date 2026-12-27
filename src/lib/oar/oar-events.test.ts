// @vitest-environment node
/**
 * The OAR round-trip contract (PRD §5/§6): a runner event that the OAR
 * runtime wrapped must unwrap EXACTLY back to itself and map through the
 * app's EXISTING mapper to the SAME processor event the existing lane
 * produces. OAR is a transparent transport — never a re-implementation.
 */
import { describe, it, expect } from "vitest";
import { oarEventToSandboxStreamEvent } from "@/lib/oar/oar-run";
import { mapSandboxStreamEvent, type SandboxStreamEvent } from "@/lib/agent/sandbox-stream-events";

/** Mirrors the runtime's mapRunnerEvent envelope (data + __runnerType). */
function wrapAsOar(runnerEv: SandboxStreamEvent, sequence: number) {
  return {
    id: `ev_${sequence}`,
    jobId: "job_test",
    sessionId: "sess_test",
    sequence,
    timestamp: runnerEv.ts,
    type: "agent.text.delta",
    data: { ...(runnerEv.data ?? {}), __runnerType: runnerEv.type },
  };
}

describe("OAR event round-trip", () => {
  const cases: SandboxStreamEvent[] = [
    { i: 1, type: "run.started", ts: 1000, data: { model: "m-1" } },
    { i: 2, type: "round.started", ts: 1100, data: { round: 2 } },
    { i: 3, type: "response.delta", ts: 1200, data: { text: "Hello " } },
    { i: 4, type: "reasoning.delta", ts: 1250, data: { text: "thinking…" } },
    { i: 5, type: "tool.started", ts: 1300, data: { call_id: "c1", name: "terminal", args: { cmd: "ls" } } },
    { i: 6, type: "tool.result", ts: 1400, data: { call_id: "c1", result: "ok" } },
    { i: 7, type: "tool.delta", ts: 1350, data: { index: 0, call_id: "c1", arguments: "{" } },
    { i: 8, type: "todo_event", ts: 1450, data: { event_type: "updated", todo: {}, all_todos: [] } },
  ];

  it("unwraps back to the byte-identical runner event and maps identically", () => {
    for (const [k, runnerEv] of cases.entries()) {
      const oarEvent = wrapAsOar(runnerEv, k + 1);
      const unwrapped = oarEventToSandboxStreamEvent(oarEvent);
      expect(unwrapped, runnerEv.type).not.toBeNull();
      // The runner event is reconstructed exactly (type + payload + i ←
      // the OAR sequence, ts ← the OAR timestamp).
      expect(unwrapped!.type).toBe(runnerEv.type);
      expect(unwrapped!.data).toEqual(runnerEv.data);
      // …and the app's OWN mapper produces the same processor event as
      // the direct path (the existing lane's behavior, unchanged).
      const viaOar = mapSandboxStreamEvent("gen", unwrapped! as SandboxStreamEvent);
      const direct = mapSandboxStreamEvent("gen", runnerEv);
      expect(viaOar).toEqual(direct);
    }
  });

  it("lifecycle events (job.*) carry no runner type and unwrap to null — never fabricated", () => {
    const lifecycle = [
      "job.created",
      "job.started",
      "job.heartbeat",
      "job.completed",
      "job.failed",
      "job.cancelled",
    ];
    for (const type of lifecycle) {
      expect(
        oarEventToSandboxStreamEvent({
          id: "x",
          jobId: "j",
          sessionId: "s",
          sequence: 1,
          timestamp: 0,
          type,
          data: { jobId: "j" },
        }),
      ).toBeNull();
    }
  });
});
