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

