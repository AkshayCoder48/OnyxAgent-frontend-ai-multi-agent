import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearPendingTurn,
  consumePendingTurn,
  getPendingTurn,
  interruptedTurnId,
  recordPendingTurn,
} from "@/lib/agent/interrupted-turns";
import { conversationMessageToChatMessage } from "@/lib/conversation-to-chat";

// ── In-memory fake of the Dexie table (mirrors detached-run.test.ts) ──────
type FakeRow = Record<string, unknown>;
const fakeStore = new Map<string, FakeRow>();

vi.mock("@/lib/db", () => ({
  getDB: () => ({
    interrupted_turns: {
      get: async (id: string) => fakeStore.get(id) ?? undefined,
      put: async (row: FakeRow) => {
        fakeStore.set(String(row.id), row);
        return String(row.id);
      },
      update: async (id: string, patch: FakeRow) => {
        const row = fakeStore.get(id);
        if (row) fakeStore.set(id, { ...row, ...patch });
        return 1;
      },
      delete: async (id: string) => {
        fakeStore.delete(id);
        return 1;
      },
    },
  }),
}));

const turn = {
  user_message: "deploy the app",
  system_prompt: "SYS",
  temperature: 0.3,
  thinking_effort: null,
  file_ids: [],
  provider: {
    rowId: "prov_1",
    baseUrl: "https://api.example.com/v1",
    model: "test-model",
    noPrefix: false,
  },
  provider_is_anonymous: false,
};

beforeEach(() => {
  fakeStore.clear();
});

describe("interrupted-turns store (handoff discipline)", () => {
  it("records ONE pending turn per (user, conversation) — a new send replaces it", async () => {
    await recordPendingTurn("u1", "c1", turn);
    await recordPendingTurn("u1", "c1", { ...turn, user_message: "second turn" });
    const pending = await getPendingTurn("u1", "c1");
    expect(pending?.user_message).toBe("second turn");
    // Deterministic id — never duplicates.
    expect(fakeStore.size).toBe(1);
    expect(pending?.id).toBe(interruptedTurnId("u1", "c1"));
    expect(pending?.status).toBe("pending");
  });

  it("never persists a decrypted provider key — only the provider ROW id", async () => {
    await recordPendingTurn("u1", "c1", turn);
    const raw = Array.from(fakeStore.values())[0] as unknown as {
      provider: { rowId: string | null; apiKey?: string };
    };
    expect(raw.provider.rowId).toBe("prov_1");
    expect("apiKey" in raw.provider).toBe(false);
  });

  it("consume marks handed_off — the handoff fires exactly once per turn", async () => {
    await recordPendingTurn("u1", "c1", turn);
    await consumePendingTurn("u1", "c1", "handed_off");
    // After the handoff dispatch, a reload finds NO pending record — the
    // detached-run reattach adoption owns the lifecycle from here.
    expect(await getPendingTurn("u1", "c1")).toBeNull();
  });

  it("consume marks failed when no sandbox/provider key is resolvable", async () => {
    await recordPendingTurn("u1", "c1", turn);
    await consumePendingTurn("u1", "c1", "failed");
    expect(await getPendingTurn("u1", "c1")).toBeNull();
  });

  it("clear removes the record entirely (explicit stop / settled chat)", async () => {
    await recordPendingTurn("u1", "c1", turn);
    await clearPendingTurn("u1", "c1");
    expect(await getPendingTurn("u1", "c1")).toBeNull();
    expect(fakeStore.size).toBe(0);
  });

  it("is isolated per (user, conversation) — Chat A never sees Chat B's record", async () => {
    await recordPendingTurn("u1", "cA", turn);
    await recordPendingTurn("u2", "cA", turn); // different user
    await recordPendingTurn("u1", "cB", turn); // different conversation
    expect((await getPendingTurn("u2", "cA"))?.id).toBe(interruptedTurnId("u2", "cA"));
    expect((await getPendingTurn("u1", "cB"))?.id).toBe(interruptedTurnId("u1", "cB"));
    await clearPendingTurn("u1", "cA");
    expect(await getPendingTurn("u1", "cA")).toBeNull();
    expect(await getPendingTurn("u2", "cA")).not.toBeNull();
    expect(await getPendingTurn("u1", "cB")).not.toBeNull();
  });

  it("tolerates DB failures silently (best-effort — never blocks a send)", async () => {
    // Corrupt the store with a put that throws.
    fakeStore.set(interruptedTurnId("u1", "c1"), { poison: true });
    const { getDB } = await import("@/lib/db");
    const originalPut = getDB().interrupted_turns.put;
    (getDB().interrupted_turns as unknown as { put: unknown }).put = async () => {
      throw new Error("quota");
    };
    await expect(
      recordPendingTurn("u1", "c1", turn),
    ).resolves.toBeUndefined();
    (getDB().interrupted_turns as { put: unknown }).put = originalPut;
    // A get on a missing/poisoned row settles as null — never a throw.
    await expect(getPendingTurn("u1", "c9")).resolves.toBeNull();
  });
});

describe("conversationMessageToChatMessage — interrupted-working flag", () => {
  const base = {
    id: "m1",
    role: "assistant",
    content: "Onyx is working…",
    created_at: 1_700_000_000_000,
    conversation_id: "c1",
  } as Parameters<typeof conversationMessageToChatMessage>[0];

  it("maps is_streaming=true → isStreaming (the working bubble must NOT pass the action-toolbar gate)", () => {
    const msg = conversationMessageToChatMessage({
      ...base,
      is_streaming: true,
    } as Parameters<typeof conversationMessageToChatMessage>[0]);
    expect(msg.isStreaming).toBe(true);
  });

  it("settled rows (is_streaming absent/false) map to isStreaming=false", () => {
    expect(conversationMessageToChatMessage({ ...base } as never).isStreaming).toBe(false);
    expect(
      conversationMessageToChatMessage({
        ...base,
        is_streaming: false,
      } as Parameters<typeof conversationMessageToChatMessage>[0]).isStreaming,
    ).toBe(false);
  });

  it("carries the exec summary for See Raw", () => {
    const summary = {
      execId: "x_1",
      sandboxId: "sbx_1",
      state: "completed",
      startedAt: 1,
      durationMs: 2,
      rounds: 3,
      toolCount: 4,
      files: [],
      error: null,
    };
    const msg = conversationMessageToChatMessage({
      ...base,
      exec_summary: summary,
    } as Parameters<typeof conversationMessageToChatMessage>[0]);
    expect(msg.execSummary?.execId).toBe("x_1");
  });
});
