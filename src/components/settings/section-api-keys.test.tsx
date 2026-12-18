// @vitest-environment jsdom
/**
 * The Hugging Face workspace-persistence row in Settings → API Keys: the
 * BYOK entry point for the persistent-filesystem PRD. Pins that the row
 * renders (token + repo inputs) and that Save writes the vault through
 * settingsService.setHfBackupCreds.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  setHfBackupCreds: vi.fn().mockResolvedValue(undefined),
  getDecryptedHfBackupToken: vi.fn().mockResolvedValue("hf_savedtoken1234567"),
  getHfBackupRepo: vi.fn().mockResolvedValue("user/onyx-agent-workspaces"),
  getDecryptedSandboxKey: vi.fn().mockResolvedValue("e2b_test"),
}));
const { setHfBackupCreds, getDecryptedHfBackupToken, getHfBackupRepo, getDecryptedSandboxKey } = mocks;

vi.mock("@/hooks", () => ({
  useAuth: () => ({ user: { id: "u1" } }),
}));

vi.mock("@/hooks/use-data", () => ({
  useSettings: () => ({
    settings: {
      hf_backup_token_present: true,
      hf_backup_repo: "user/onyx-agent-workspaces",
    },
    loading: false,
    setSandboxKey: vi.fn(),
    setOnyxBaseApiKey: vi.fn(),
    setComposioApiKey: vi.fn(),
    update: vi.fn(),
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
    setHfBackupCreds: mocks.setHfBackupCreds,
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

  it("renders the row with token + repo inputs and the persistence badge", () => {
    render(<SectionApiKeys />);
    expect(screen.getByText("Hugging Face")).toBeTruthy();
    expect(screen.getByLabelText("Hugging Face access token")).toBeTruthy();
    expect(screen.getByLabelText("Hugging Face dataset repository id")).toBeTruthy();
    // Presence flag surfaces as the persistence-active badge, and the
    // saved repo name is shown as the repo input's placeholder.
    expect(screen.getByText("persistence active")).toBeTruthy();
    expect(
      screen
        .getByLabelText("Hugging Face dataset repository id")
        .getAttribute("placeholder"),
    ).toContain("user/onyx-agent-workspaces");
  });

  it("Save writes the token + repo through settingsService.setHfBackupCreds", async () => {
    render(<SectionApiKeys />);
    fireEvent.change(screen.getByLabelText("Hugging Face access token"), {
      target: { value: "hf_newtoken1234567890" },
    });
    fireEvent.change(screen.getByLabelText("Hugging Face dataset repository id"), {
      target: { value: "user/new-workspaces" },
    });
    // Click the Save button INSIDE the Hugging Face row (robust to the
    // other rows' Save buttons).
    const hfRow = screen
      .getByLabelText("Hugging Face access token")
      .closest("li") as HTMLElement;
    fireEvent.click(within(hfRow).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(setHfBackupCreds).toHaveBeenCalledWith("u1", {
        token: "hf_newtoken1234567890",
        repo: "user/new-workspaces",
      });
    });
  });
});
