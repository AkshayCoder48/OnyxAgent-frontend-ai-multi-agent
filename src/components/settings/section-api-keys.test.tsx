// @vitest-environment jsdom
/**
 * The Hugging Face workspace-persistence row in Settings → API Keys: the
 * BYOK entry point for the persistent-filesystem PRD. Pins that the row
 * renders (token + repo inputs, both ACCESSIBLE-LABELED — the a11y fix that
 * gave every KeyInput an sr-only label) and that the CURRENT split flows
 * write through the right services: Save → settingsService.setHfToken,
 * Set repo → settingsService.update({hf_repo}) (the old combined
 * setHfBackupCreds call was replaced when repo moved to plain settings).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  setHfToken: vi.fn().mockResolvedValue(undefined),
  update: vi.fn().mockResolvedValue(undefined),
  getDecryptedHfBackupToken: vi.fn().mockResolvedValue("hf_savedtoken1234567"),
  getHfBackupRepo: vi.fn().mockResolvedValue("user/onyx-agent-workspaces"),
  getDecryptedSandboxKey: vi.fn().mockResolvedValue("e2b_test"),
}));
const { setHfToken, update, getDecryptedHfBackupToken, getHfBackupRepo, getDecryptedSandboxKey } = mocks;

vi.mock("@/hooks", () => ({
  useAuth: () => ({ user: { id: "u1" } }),
}));

vi.mock("@/hooks/use-data", () => ({
  useSettings: () => ({
    settings: {
      // The presence flag the row reads (settingsService exposes
      // hf_token_present — the old hf_backup_token_present is the retired
      // combined-creds field).
      hf_token_present: true,
    },
    loading: false,
    setSandboxKey: vi.fn(),
    setOnyxBaseApiKey: vi.fn(),
    setComposioApiKey: vi.fn(),
    setHfToken: mocks.setHfToken,
    update: mocks.update,
  }),
  useProviders: () => ({ providers: [], update: vi.fn(), test: vi.fn() }),
}));

vi.mock("@/lib/pollinations/store", () => ({
  usePollinationsStore: Object.assign(
    vi.fn(() => ({ connectionStatus: "off", connectionMeta: null, disconnect: vi.fn() })),
    { getState: () => ({ connect: vi.fn() }) },
  ),
}));

vi.mock("@/lib/services", () => ({
  settingsService: {
    getDecryptedSandboxKey: mocks.getDecryptedSandboxKey,
    getDecryptedHfBackupToken: mocks.getDecryptedHfBackupToken,
    getHfBackupRepo: mocks.getHfBackupRepo,
    setHfBackupCreds: vi.fn(),
    setLangSearchKey: vi.fn(),
    setSkillsMPApiKey: vi.fn(),
    setCloakBrowserApiKey: vi.fn(),
  },
}));

vi.mock("@/lib/composio/browser", () => ({
  looksLikeComposioKey: () => true,
  apiComposioConnect: vi.fn(),
}));

// The Cloudflare row imports this (its actions bust the workspace-connection
// cache); it plays no part in rendering.
vi.mock("@/lib/workspace/env-key", () => ({
  bustWorkspaceConnectionCache: vi.fn(),
}));

vi.mock("@/lib/onyxbase/kv-client", () => ({
  OnyxBaseKV: class {},
  resolveOnyxBaseUrl: () => "",
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { SectionApiKeys } from "./section-api-keys";

describe("SectionApiKeys — Hugging Face workspace persistence row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the row with token + repo inputs (both a11y-labeled) and the connected badge", () => {
    render(<SectionApiKeys />);
    expect(screen.getByText("Hugging Face")).toBeTruthy();
    expect(screen.getByLabelText("Hugging Face access token")).toBeTruthy();
    expect(screen.getByLabelText("Hugging Face dataset repository id")).toBeTruthy();
    // The presence flag surfaces as the row's connected badge.
    expect(screen.getByText("connected")).toBeTruthy();
    // No custom repo saved in settings → the repo input shows the default
    // repo derivation as its placeholder (the audit-fixed placeholder
    // names the default and how to reset).
    expect(
      screen
        .getByLabelText("Hugging Face dataset repository id")
        .getAttribute("placeholder"),
    ).toContain("onyxagent-workspace");
  });

  it("Save writes the token via setHfToken; Set repo writes hf_repo via update", async () => {
    render(<SectionApiKeys />);
    const hfRow = screen
      .getByLabelText("Hugging Face access token")
      .closest("li") as HTMLElement;

    // Token Save → settingsService.setHfToken (the vault write).
    fireEvent.change(screen.getByLabelText("Hugging Face access token"), {
      target: { value: "hf_newtoken1234567890" },
    });
    fireEvent.click(within(hfRow).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(setHfToken).toHaveBeenCalledWith("hf_newtoken1234567890");
    });

    // Set repo → settingsService.update({ hf_repo }) (plain setting, not secret).
    fireEvent.change(screen.getByLabelText("Hugging Face dataset repository id"), {
      target: { value: "user/new-workspaces" },
    });
    fireEvent.click(within(hfRow).getByRole("button", { name: "Set repo" }));
    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ hf_repo: "user/new-workspaces" });
    });
  });
});

describe("SectionApiKeys — Cloudflare Workers & Queues row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The row probes /api/cloudflare/deployment on mount; a plain not-ok
    // answer leaves it in the "Not connected" state with both inputs.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The 2026-12-24 user report: "there's no cloudflare key input in api
  // keys tab of settings" — production was serving the pre-Cloudflare build
  // (d854afe's Vercel build failed; the fix commit was never built). This
  // pins that the input is part of the API Keys tab, first row.
  it("renders the Cloudflare API token + Account ID inputs in the API Keys tab", async () => {
    render(<SectionApiKeys />);
    // Row title (first row of "Platform & app keys").
    expect(screen.getByText("Cloudflare Workers & Queues")).toBeTruthy();
    // Both credential inputs, a11y-labeled.
    expect(screen.getByLabelText("Cloudflare API token")).toBeTruthy();
    expect(screen.getByLabelText("Cloudflare Account ID")).toBeTruthy();
    // The deployment probe resolves not-ok → the calm unconnected badge.
    expect(await screen.findByText("Not connected")).toBeTruthy();
  });

  it("Connect & Provision stays LOCKED until the E2B execution key exists in the vault", async () => {
    // 2026-12-25 user report: "E2B key not injected" — the provision used to
    // run with a silently-empty vault key and deploy a keyless Worker. Now
    // the button is gated on the E2B key being present (read through the
    // same vault decryption path provisioning uses).
    let e2bKey: string | null = null;
    const { settingsService } = await import("@/lib/services");
    vi.spyOn(settingsService, "getDecryptedSandboxKey").mockImplementation(async () => e2bKey);
    vi.spyOn(settingsService, "getDecryptedHfBackupToken").mockResolvedValue(null);

    render(<SectionApiKeys />);
    const connect = screen.getByRole("button", { name: /Connect & Provision/ });
    expect(connect.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Cloudflare API token"), {
      target: { value: "cf_token_example_123" },
    });
    expect(connect.hasAttribute("disabled")).toBe(true); // still no account id
    fireEvent.change(screen.getByLabelText("Cloudflare Account ID"), {
      target: { value: "0123456789abcdef0123456789abcdef" },
    });
    // No E2B key in the vault yet → still locked (missing-key gate).
    await waitFor(() => {
      expect(screen.getByText(/E2B key MISSING/)).toBeTruthy();
    });
    expect(connect.hasAttribute("disabled")).toBe(true);

    // The key lands in the vault → the poll picks it up → the gate opens.
    e2bKey = "e2b_vault_key_123";
    await waitFor(
      () => {
        expect(connect.hasAttribute("disabled")).toBe(false);
      },
      { timeout: 8000 },
    );
  });
});
