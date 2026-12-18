"use client";

import * as React from "react";
import { toast } from "sonner";

import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  Plug,
  RefreshCw,
  Save,
  Trash2,
  XCircle,
} from "lucide-react";

import { Badge, Button, Input } from "@/components/ui";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { SectionCard } from "@/components/settings/settings-section";
import { useAuth } from "@/hooks";
import { useSettings, useProviders } from "@/hooks/use-data";
import { settingsService } from "@/lib/services";
import type { UserSettings } from "@/types";
import { usePollinationsStore } from "@/lib/pollinations/store";
import { resolveOnyxBaseUrl, OnyxBaseKV } from "@/lib/onyxbase/kv-client";
import { apiComposioConnect, looksLikeComposioKey } from "@/lib/composio/browser";
import { cn } from "@/lib/utils";

import {
  PlatformLogo,
  resolvePlatformMark,
  type PlatformMark,
} from "./platform-logos";

// ============================================================================
// Settings → API Keys — the ONE home for every credential the app uses
// (task 2026-11-14: "sort all api keys input in a single setting tab and
// remove extras, with platform logos").
//
// Every key input that used to live in its own section moved here:
//   · E2B Sandbox          (was Sandbox (E2B)) — also powers detached
//                          background runs (the Trigger.dev Cloud lane was
//                          removed 2026-11-15; background work runs in the
//                          E2B sandbox itself)
//   · Pollinations         (was Pollinations AI — the paste-key path)
//   · OnyxBase             (was Cloud Workspace)
//   · Composio             (was Integrations)
//   · LangSearch           (was the /settings/api-keys route)
//   · SkillsMP             (was the /settings/api-keys route)
//   · AI Providers         — per-provider key rows; entity management
//                            (base URL, models, toggles) stays in AI
//                            Providers, the KEY itself lives here now.
//
// The original sections keep their non-key settings and point here. Values
// are masked, never logged, and stored encrypted (vault) — same rules as
// before, one address.
// ============================================================================

// ---------------------------------------------------------------------------
// Shared row primitives.
// ---------------------------------------------------------------------------

function StatusBadge({
  state,
  label,
}: {
  state: "connected" | "partial" | "off";
  label?: string;
}) {
  const cfg = {
    connected: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25",
    partial: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25",
    off: "bg-muted/60 text-muted-foreground border-transparent",
  } as const;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
        cfg[state],
      )}
    >
      {state === "connected" && <CheckCircle2 className="size-3" />}
      {label ?? (state === "connected" ? "connected" : state === "partial" ? "attention" : "not set")}
    </span>
  );
}

function KeyInput({
  id,
  value,
  onChange,
  revealed,
  onToggleReveal,
  placeholder,
  ariaLabel,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  revealed: boolean;
  onToggleReveal: () => void;
  placeholder: string;
  /** Accessible name — the visual row title is a <p>, so without this
   *  screen readers (and tests) cannot tell the inputs apart. */
  ariaLabel?: string;
}) {
  return (
    <div className="relative min-w-0 flex-1 basis-56">
      <Input
        id={id}
        type={revealed ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        autoComplete="off"
        spellCheck={false}
        className="pr-9 font-mono"
      />
      <button
        type="button"
        onClick={onToggleReveal}
        aria-label={revealed ? "Hide key" : "Show key"}
        className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 rounded-md p-1 transition-colors"
      >
        {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </button>
    </div>
  );
}

function KeyRow({
  platform,
  title,
  href,
  badge,
  description,
  children,
}: {
  platform: PlatformMark;
  title: string;
  href?: string;
  badge: React.ReactNode;
  description: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex items-start gap-3">
        <PlatformLogo platform={platform} size={34} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold">{title}</p>
            {badge}
            {href && (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs underline underline-offset-2"
              >
                get a key <ExternalLink className="size-3" />
              </a>
            )}
          </div>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{description}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">{children}</div>
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// The section.
// ---------------------------------------------------------------------------

const POLLINATIONS_KEY_RE = /^(sk|pk)_[A-Za-z0-9_\-]{16,}$/;
const ONYXBASE_GET_KEY_URL = "https://onyxbase-chi.vercel.app";
export function SectionApiKeys() {
  const { user } = useAuth();
  const userId = user?.id;
  const { settings, loading, setSandboxKey, setOnyxBaseApiKey, setComposioApiKey, update: updateSettings } = useSettings();
  const pollinations = usePollinationsStore();
  const { providers, update, test } = useProviders();

  // ── Generic per-row input state ────────────────────────────────────────
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [revealed, setRevealed] = React.useState<Record<string, boolean>>({});
  const [busy, setBusy] = React.useState<Record<string, boolean>>({});
  const [testingE2B, setTestingE2B] = React.useState(false);
  const [testingOnyxBase, setTestingOnyxBase] = React.useState(false);
  const setValue = (k: string, v: string) => setValues((p) => ({ ...p, [k]: v }));
  const toggleReveal = (k: string) => setRevealed((p) => ({ ...p, [k]: !p[k] }));
  const setRowBusy = (k: string, b: boolean) => setBusy((p) => ({ ...p, [k]: b }));
  const spin = (k: string) =>
    busy[k] ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Save className="mr-0.5 size-3.5" />;

  const flags = {
    e2b: !!settings ? !!(settings as { sandbox_api_key_present?: boolean }).sandbox_api_key_present || !!(settings as { e2b_api_key_present?: boolean }).e2b_api_key_present : false,
    onyxbase: !!settings?.onyxbase_api_key_present,
    composio: !!settings?.composio_api_key_present,
    langsearch: !!(settings as { langsearch_api_key_present?: boolean } | null)?.langsearch_api_key_present,
    skillsmp: !!(settings as { skillsmp_api_key_present?: boolean } | null)?.skillsmp_api_key_present,
    cloakbrowser: !!(settings as { cloakbrowser_api_key_present?: boolean } | null)?.cloakbrowser_api_key_present,
    hf: !!(settings as { hf_backup_token_present?: boolean } | null)?.hf_backup_token_present,
    hfRepo: ((settings as { hf_backup_repo?: string | null } | null)?.hf_backup_repo ?? "") as string,
  };

  // ── E2B ─────────────────────────────────────────────────────────────────
  async function saveE2B() {
    const key = (values.e2b ?? "").trim();
    if (!key) return;
    if (!userId) return;
    setRowBusy("e2b", true);
    try {
      await setSandboxKey(key);
      if (typeof window !== "undefined") window.localStorage.setItem("e2b_api_key", key);
      try {
        const { evictAllE2BClients } = await import("@/lib/e2b/client");
        evictAllE2BClients();
      } catch { /* next turn re-reads the key anyway */ }
      setValue("e2b", "");
      toast.success("E2B Sandbox key saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("e2b", false);
    }
  }

  async function testE2B() {
    if (!userId) return;
    setTestingE2B(true);
    try {
      let apiKey = (values.e2b ?? "").trim();
      if (!apiKey) apiKey = (await settingsService.getDecryptedSandboxKey(userId)) ?? "";
      if (!apiKey) {
        toast.error("No key to test yet");
        return;
      }
      const { E2BClient } = await import("@/lib/e2b/client");
      const items = await E2BClient.listSandboxes(apiKey);
      toast.success(`E2B key valid · ${items.length} running sandbox${items.length === 1 ? "" : "es"}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Connection failed";
      toast.error(/auth|401|403|invalid/i.test(msg) ? "Invalid E2B key — check it at e2b.dev" : msg, {
        icon: <XCircle className="size-4" />,
      });
    } finally {
      setTestingE2B(false);
    }
  }

  // ── Hugging Face workspace persistence ─────────────────────────────────
  const [testingHf, setTestingHf] = React.useState(false);

  // LIVE PERSISTENCE STATUS (backup_list): what is actually in the
  // snapshot store right now — unconfigured / empty / active. This is the
  // "is it working?" answer at a glance, refreshed on mount + on demand.
  type HfWorkspace = { workspaceKey: string; snapshotId: string | null; fileCount: number; byteLength: number; updatedAt: string | null };
  type HfListing = { ok: boolean; configured?: boolean; supported?: boolean; backend?: string; workspaces?: HfWorkspace[]; error?: string };
  const [hfListing, setHfListing] = React.useState<HfListing | null>(null);
  const [hfListingLoading, setHfListingLoading] = React.useState(false);

  async function refreshHfList() {
    if (!userId) return;
    setHfListingLoading(true);
    try {
      const { settingsService: svc } = await import("@/lib/services");
      const apiKey = (await svc.getDecryptedSandboxKey(userId)) ?? "";
      const hfToken = ((await svc.getDecryptedHfBackupToken(userId)) ?? "").trim();
      const hfRepo = ((await svc.getHfBackupRepo(userId)) ?? "").trim();
      const res = await fetch("/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey,
          action: "backup_list",
          ...(hfToken || hfRepo
            ? { ...(hfToken ? { hfToken } : {}), ...(hfRepo ? { hfRepo } : {}) }
            : {}),
        }),
      });
      setHfListing((await res.json().catch(() => ({}))) as HfListing);
    } catch {
      setHfListing(null);
    } finally {
      setHfListingLoading(false);
    }
  }

  function hfTimeAgo(iso: string | null): string {
    if (!iso) return "unknown time";
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms)) return "unknown time";
    const min = Math.floor(ms / 60_000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} h ago`;
    return `${Math.floor(hr / 24)} d ago`;
  }

  function hfSize(bytes: number): string {
    if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
  }

  async function saveHf() {
    const token = (values.hfToken ?? "").trim();
    const repo = (values.hfRepo ?? "").trim();
    if (!userId) return;
    if (!token && !repo) return;
    if (token && !/^hf_[A-Za-z0-9]{8,}$/.test(token)) {
      toast.error("Key format looks invalid", {
        description: "Hugging Face access tokens start with hf_.",
      });
      return;
    }
    if (repo && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,90}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/.test(repo)) {
      toast.error("Repository id looks invalid", {
        description: "Use the owner/name form, e.g. your-username/onyx-agent-workspaces.",
      });
      return;
    }
    setRowBusy("hfToken", true);
    try {
      // Blank fields keep the existing value (same convention as every
      // other row): only overwrite what the user typed.
      const { settingsService: svc } = await import("@/lib/services");
      const nextToken = token || ((await svc.getDecryptedHfBackupToken(userId)) ?? null);
      const nextRepo = repo || ((await svc.getHfBackupRepo(userId)) ?? null);
      if (!nextToken || !nextRepo) {
        toast.error("Both a token and a repository are needed", {
          description: "Paste a Hugging Face access token (hf_…) and a repository id (owner/name).",
        });
        return;
      }
      await svc.setHfBackupCreds(userId, { token: nextToken, repo: nextRepo });
      setValue("hfToken", "");
      setValue("hfRepo", "");
      toast.success("Workspace persistence configured", {
        description: `Snapshots will be stored in the private dataset ${nextRepo}.`,
      });
      void refreshHfList();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("hfToken", false);
    }
  }

  async function testHf() {
    if (!userId) return;
    setTestingHf(true);
    try {
      // Prefer what the user just typed; fall back to the saved vault
      // values; the server falls back to its own env config last.
      let hfToken = (values.hfToken ?? "").trim();
      let hfRepo = (values.hfRepo ?? "").trim();
      if (!hfToken || !hfRepo) {
        const { settingsService: svc } = await import("@/lib/services");
        hfToken = hfToken || ((await svc.getDecryptedHfBackupToken(userId)) ?? "");
        hfRepo = hfRepo || ((await svc.getHfBackupRepo(userId)) ?? "");
      }
      const res = await fetch("/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: (await settingsService.getDecryptedSandboxKey(userId)) ?? "",
          action: "test_backup",
          ...(hfToken || hfRepo ? { ...(hfToken ? { hfToken } : {}), ...(hfRepo ? { hfRepo } : {}) } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: string;
        repo?: string;
        created?: boolean;
        error?: string;
      };
      if (res.ok && data.ok) {
        toast.success("Workspace persistence verified", {
          description: `Verified as ${data.user ?? "your account"} — ${data.created ? `created the private dataset ${data.repo}` : `dataset ${data.repo} ready`}.`,
          icon: <CheckCircle2 className="size-4" />,
        });
        void refreshHfList();
      } else {
        toast.error(data.error ?? "Verification failed", { icon: <XCircle className="size-4" /> });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setTestingHf(false);
    }
  }

  async function clearHf() {
    if (!userId) return;
    setRowBusy("hfToken", true);
    try {
      const { settingsService: svc } = await import("@/lib/services");
      await svc.setHfBackupCreds(userId, { token: null, repo: null });
      toast.success("Workspace persistence cleared — the server env configuration (if any) takes over again");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear");
    } finally {
      setRowBusy("hfToken", false);
    }
  }

  // ── Pollinations ────────────────────────────────────────────────────────
  async function savePollinations() {
    const key = (values.pollinations ?? "").trim();
    if (!key) return;
    if (!POLLINATIONS_KEY_RE.test(key)) {
      toast.error("Key format looks invalid", {
        description: "Pollinations keys start with sk_ (secret) or pk_ (publishable).",
      });
      return;
    }
    setRowBusy("pollinations", true);
    try {
      await usePollinationsStore.getState().connect(key, {
        method: "manual",
        connectedAt: new Date().toISOString(),
        expiresAt: undefined,
      });
      setValue("pollinations", "");
      toast.success("Pollinations key saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("pollinations", false);
    }
  }

  // ── OnyxBase ────────────────────────────────────────────────────────────
  async function saveOnyxBase() {
    const key = (values.onyxbase ?? "").trim();
    if (!key || !userId) return;
    setRowBusy("onyxbase", true);
    try {
      await setOnyxBaseApiKey(key);
      setValue("onyxbase", "");
      toast.success("OnyxBase key saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("onyxbase", false);
    }
  }

  async function testOnyxBase() {
    if (!userId) return;
    setTestingOnyxBase(true);
    try {
      let candidate = (values.onyxbase ?? "").trim();
      if (!candidate) {
        candidate = (await settingsService.getDecryptedOnyxBaseApiKey(userId)) ?? "";
      }
      if (!candidate) {
        toast.error("Add your OnyxBase key first");
        return;
      }
      const kv = new OnyxBaseKV(candidate, resolveOnyxBaseUrl(null));
      const who = await kv.whoami();
      const name =
        (typeof who.apiKey?.name === "string" && who.apiKey.name) ||
        (typeof who.user === "string" && who.user) ||
        "your account";
      toast.success("Connected to OnyxBase", { description: `Verified as ${name}` });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection failed", {
        icon: <XCircle className="size-4" />,
      });
    } finally {
      setTestingOnyxBase(false);
    }
  }

  // ── Composio / LangSearch / SkillsMP ───────────────────────────────────
  async function saveSimple(
    row: "composio" | "langsearch" | "skillsmp" | "cloakbrowser",
    saver: (key: string) => Promise<void>,
    okLabel: string,
  ) {
    const key = (values[row] ?? "").trim();
    if (!key || !userId) return;
    if (row === "composio" && !looksLikeComposioKey(key)) {
      toast.error("Key format looks invalid", {
        description: "Composio keys are 10+ alphanumeric characters from your dashboard.",
      });
      return;
    }
    setRowBusy(row, true);
    try {
      if (row === "composio") {
        // REAL verification (same flow the Integrations page used): Composio
        // answers 401 for bad keys — the key + session are only stored after
        // a successful validation (no fake success states).
        const r = await apiComposioConnect({ apiKey: key, userId });
        await saver(key);
        await updateSettings({ composio_session_id: r.session.sessionId });
        toast.success("Composio connected", {
          description: `Verified against ${r.totalToolkits}+ available platforms. Session created.`,
        });
      } else {
        await saver(key);
        toast.success(okLabel);
      }
      setValue(row, "");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy(row, false);
    }
  }

  // ── Provider key rows ──────────────────────────────────────────────────
  const [providerValues, setProviderValues] = React.useState<Record<string, string>>({});
  const [providerBusy, setProviderBusy] = React.useState<Record<string, boolean>>({});

  async function saveProviderKey(providerId: string) {
    const key = (providerValues[providerId] ?? "").trim();
    if (!key) return;
    setProviderBusy((p) => ({ ...p, [providerId]: true }));
    try {
      await update({ id: providerId, patch: { api_key: key } });
      setProviderValues((p) => ({ ...p, [providerId]: "" }));
      toast.success("Provider key updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update");
    } finally {
      setProviderBusy((p) => ({ ...p, [providerId]: false }));
    }
  }

  async function testProvider(providerId: string, model?: string) {
    try {
      const result = await test({ id: providerId, model });
      if (result.ok) {
        toast.success(`Connection OK · ${result.status_code}`, { icon: <CheckCircle2 className="size-4" /> });
      } else {
        toast.error(result.detail || "Connection failed", { icon: <XCircle className="size-4" /> });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    }
  }

  if (loading) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
        <Loader2 className="size-4 animate-spin" /> Loading keys…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Alert>
        <KeyRound className="size-4" />
        <AlertTitle>One tab for every key</AlertTitle>
        <AlertDescription>
          All credentials the app uses live here — each row is saved separately, stored encrypted
          (AES-GCM) in your browser vault, and never shown unmasked or logged. Blank fields keep the
          existing key; type a new one to replace it.
        </AlertDescription>
      </Alert>

      <SectionCard
        title="Platform & app keys"
        description="Sandbox (incl. detached background runs), media, cloud storage, integrations and search — with the platform each key belongs to."
      >
        <ul className="divide-y divide-border">
          {/* ── E2B ── */}
          <KeyRow
            platform="e2b"
            title="E2B Sandbox"
            href="https://e2b.dev"
            badge={<StatusBadge state={flags.e2b ? "connected" : "off"} />}
            description="Runs Python, terminal commands and the workspace filesystem in the remote sandbox — including detached background runs that keep working after you close the app."
          >
            <KeyInput
              id="api-key-e2b"
              value={values.e2b ?? ""}
              onChange={(v) => setValue("e2b", v)}
              revealed={!!revealed.e2b}
              onToggleReveal={() => toggleReveal("e2b")}
              placeholder={flags.e2b ? "•••••••• (saved) — enter a new key to replace" : "e2b_…"}
            />
            <Button size="sm" onClick={() => void saveE2B()} disabled={busy.e2b || !(values.e2b ?? "").trim()}>
              {spin("e2b")} Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => void testE2B()} disabled={testingE2B}>
              {testingE2B ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Plug className="mr-0.5 size-3.5" />}
              Test
            </Button>
          </KeyRow>

          {/* ── Hugging Face — workspace persistence (PRD Persistent
              Filesystem): every agent workspace is snapshotted to a
              PRIVATE dataset repo, surviving sandbox rotation, expiry and
              crashes. BYOK: this token+repo override the server env. ── */}
          <KeyRow
            platform="huggingface"
            title="Hugging Face"
            href="https://huggingface.co/settings/tokens"
            badge={
              <StatusBadge
                state={flags.hf ? "connected" : "off"}
                label={flags.hf ? "persistence active" : "optional"}
              />
            }
            description="Persistent workspace storage — snapshots every agent workspace to a private Hugging Face dataset repository so files survive sandbox rotation, expiry and crashes. Leave empty to use the server's built-in configuration."
          >
            <KeyInput
              id="api-key-hf-token"
              value={values.hfToken ?? ""}
              onChange={(v) => setValue("hfToken", v)}
              revealed={!!revealed.hfToken}
              onToggleReveal={() => toggleReveal("hfToken")}
              placeholder={flags.hf ? "hf_•••• (saved) — enter a new token to replace" : "hf_…"}
              ariaLabel="Hugging Face access token"
            />
            <Input
              id="api-key-hf-repo"
              value={values.hfRepo ?? ""}
              onChange={(e) => setValue("hfRepo", e.target.value)}
              placeholder={flags.hfRepo ? `${flags.hfRepo} (saved)` : "your-username/onyx-agent-workspaces"}
              aria-label="Hugging Face dataset repository id"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 basis-56 font-mono"
            />
            <Button size="sm" onClick={() => void saveHf()} disabled={busy.hfToken || !((values.hfToken ?? "").trim() || (values.hfRepo ?? "").trim())}>
              {spin("hfToken")} Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => void testHf()} disabled={testingHf}>
              {testingHf ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Plug className="mr-0.5 size-3.5" />}
              Test
            </Button>
            {flags.hf && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void clearHf()}
                disabled={busy.hfToken}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}

            {/* LIVE STATUS — is persistence actually saving anything? */}
            <div className="w-full basis-full">
              <div className="flex items-center gap-2 text-xs">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground"
                  onClick={() => void refreshHfList()}
                  disabled={hfListingLoading}
                >
                  {hfListingLoading ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3.5" />
                  )}
                  {hfListing ? "Snapshot status" : "Check snapshot status"}
                </Button>
                {hfListing?.backend && hfListing.backend !== "unconfigured" && (
                  <span className="font-mono text-[10px] text-muted-foreground">
                    backend: {hfListing.backend}
                  </span>
                )}
              </div>
              {hfListing && hfListing.ok === false && hfListing.configured === false ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    <strong>No snapshot storage configured</strong> — your agent's workspace is
                    NOT being backed up. Save a Hugging Face token + repository above (or set
                    them as server env vars), then use the agent; snapshots appear here.
                  </span>
                </p>
              ) : hfListing && hfListing.ok === false && hfListing.error ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-destructive">
                  <XCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>Snapshot storage check failed: {hfListing.error}</span>
                </p>
              ) : hfListing && hfListing.supported === false ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <HardDrive className="mt-0.5 size-3.5 shrink-0" />
                  <span>Storage is configured ({hfListing.backend}) but this backend cannot list snapshots.</span>
                </p>
              ) : hfListing && (hfListing.workspaces?.length ?? 0) > 0 ? (
                <div className="mt-1.5 space-y-1">
                  {hfListing.workspaces!.slice(0, 5).map((ws) => (
                    <p key={ws.workspaceKey} className="flex items-start gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
                      <span>
                        <strong>ACTIVE</strong> — {ws.workspaceKey}: {ws.fileCount} files ·{" "}
                        {hfSize(ws.byteLength)} · last snapshot {hfTimeAgo(ws.updatedAt)}
                        {ws.snapshotId ? ` (${ws.snapshotId.slice(0, 18)}…)` : ""}
                      </span>
                    </p>
                  ))}
                  {hfListing.workspaces!.length > 5 && (
                    <p className="pl-5 text-[11px] text-muted-foreground">
                      + {hfListing.workspaces!.length - 5} more workspace(s)
                    </p>
                  )}
                </div>
              ) : hfListing ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <HardDrive className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    Storage verified — the dataset has <strong>no snapshots yet</strong>. Use the
                    agent (any code run or file edit) and the latest snapshot appears here
                    automatically. You can also ask the agent to "push the workspace".
                  </span>
                </p>
              ) : null}
            </div>
          </KeyRow>

          {/* ── CloakBrowser: optional latest-binary key (row at the bottom);
              keyless free stealth Chromium by default. ── */}

          {/* ── Pollinations ── */}
          <KeyRow
            platform="pollinations"
            title="Pollinations"
            href="https://enter.pollinations.ai/keys"
            badge={
              <StatusBadge
                state={pollinations.connectionStatus === "connected" ? "connected" : pollinations.connectionStatus === "expired" ? "partial" : "off"}
                label={
                  pollinations.connectionStatus === "connected"
                    ? pollinations.connectionMeta?.method === "oauth"
                      ? "connected via OAuth"
                      : "connected with key"
                    : pollinations.connectionStatus === "expired"
                      ? "expired"
                      : "not set"
                }
              />
            }
            description="Image, video, audio and 3D generation. OAuth lives in Settings → Pollinations AI; the raw key lives here."
          >
            {pollinations.connectionStatus === "connected" ? (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void pollinations.disconnect()}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Disconnect key
              </Button>
            ) : (
              <>
                <KeyInput
                  id="api-key-pollinations"
                  value={values.pollinations ?? ""}
                  onChange={(v) => setValue("pollinations", v)}
                  revealed={!!revealed.pollinations}
                  onToggleReveal={() => toggleReveal("pollinations")}
                  placeholder="sk_… or pk_…"
                />
                <Button
                  size="sm"
                  onClick={() => void savePollinations()}
                  disabled={busy.pollinations || !(values.pollinations ?? "").trim()}
                >
                  {spin("pollinations")} Save
                </Button>
              </>
            )}
          </KeyRow>

          {/* ── OnyxBase ── */}
          <KeyRow
            platform="onyxbase"
            title="OnyxBase"
            href={ONYXBASE_GET_KEY_URL}
            badge={<StatusBadge state={flags.onyxbase ? "connected" : "off"} />}
            description="One key for everything that stores data in the cloud: code database, skills cloud sync, OnyxBase KV apps."
          >
            <KeyInput
              id="api-key-onyxbase"
              value={values.onyxbase ?? ""}
              onChange={(v) => setValue("onyxbase", v)}
              revealed={!!revealed.onyxbase}
              onToggleReveal={() => toggleReveal("onyxbase")}
              placeholder={flags.onyxbase ? "•••••••• (saved) — enter a new key to replace" : "kv_live_…"}
            />
            <Button size="sm" onClick={() => void saveOnyxBase()} disabled={busy.onyxbase || !(values.onyxbase ?? "").trim()}>
              {spin("onyxbase")} Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => void testOnyxBase()} disabled={testingOnyxBase}>
              {testingOnyxBase ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Plug className="mr-0.5 size-3.5" />}
              Test
            </Button>
            {flags.onyxbase && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void setOnyxBaseApiKey(null)}
                disabled={busy.onyxbase}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
          </KeyRow>

          {/* ── Composio ── */}
          <KeyRow
            platform="composio"
            title="Composio"
            href="https://app.composio.dev"
            badge={<StatusBadge state={flags.composio ? "connected" : "off"} />}
            description="Platform integrations (GitHub, Slack, …) for the agent's integration tools."
          >
            <KeyInput
              id="api-key-composio"
              value={values.composio ?? ""}
              onChange={(v) => setValue("composio", v)}
              revealed={!!revealed.composio}
              onToggleReveal={() => toggleReveal("composio")}
              placeholder={flags.composio ? "•••••••• (saved) — enter a new key to replace" : "Your Composio project API key"}
            />
            <Button
              size="sm"
              onClick={() =>
                void saveSimple("composio", (k) => setComposioApiKey(k), "Composio key saved")
              }
              disabled={busy.composio || !(values.composio ?? "").trim()}
            >
              {spin("composio")} Save
            </Button>
            {flags.composio && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void setComposioApiKey(null)}
                disabled={busy.composio}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
          </KeyRow>

          {/* ── LangSearch ── */}
          <KeyRow
            platform="langsearch"
            title="LangSearch"
            href="https://langsearch.com"
            badge={<StatusBadge state={flags.langsearch ? "connected" : "off"} label={flags.langsearch ? "connected" : "optional"} />}
            description="Optional — richer web_search summaries; falls back to DuckDuckGo when blank."
          >
            <KeyInput
              id="api-key-langsearch"
              value={values.langsearch ?? ""}
              onChange={(v) => setValue("langsearch", v)}
              revealed={!!revealed.langsearch}
              onToggleReveal={() => toggleReveal("langsearch")}
              placeholder={flags.langsearch ? "•••••••• (saved) — enter a new key to replace" : "sk-…"}
            />
            <Button
              size="sm"
              onClick={() =>
                userId &&
                void saveSimple(
                  "langsearch",
                  (k) => settingsService.setLangSearchKey(userId, k),
                  "LangSearch key saved",
                )
              }
              disabled={busy.langsearch || !(values.langsearch ?? "").trim()}
            >
              {spin("langsearch")} Save
            </Button>
          </KeyRow>

          {/* ── SkillsMP ── */}
          <KeyRow
            platform="skillsmp"
            title="SkillsMP"
            href="https://skillsmp.com"
            badge={<StatusBadge state={flags.skillsmp ? "connected" : "off"} label={flags.skillsmp ? "connected" : "optional"} />}
            description="Optional — raises the skill-marketplace rate limit from 50 to 500 requests/day."
          >
            <KeyInput
              id="api-key-skillsmp"
              value={values.skillsmp ?? ""}
              onChange={(v) => setValue("skillsmp", v)}
              revealed={!!revealed.skillsmp}
              onToggleReveal={() => toggleReveal("skillsmp")}
              placeholder={flags.skillsmp ? "•••••••• (saved) — enter a new key to replace" : "sk_live_skillsmp_…"}
            />
            <Button
              size="sm"
              onClick={() =>
                userId &&
                void saveSimple(
                  "skillsmp",
                  (k) => settingsService.setSkillsMPApiKey(userId, k),
                  "SkillsMP key saved",
                )
              }
              disabled={busy.skillsmp || !(values.skillsmp ?? "").trim()}
            >
              {spin("skillsmp")} Save
            </Button>
            {flags.skillsmp && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => userId && void settingsService.setSkillsMPApiKey(userId, null)}
                disabled={busy.skillsmp}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
          </KeyRow>

          {/* ── CloakBrowser (optional latest-binary key; Task 60) ── */}
          <KeyRow
            platform="cloakbrowser"
            title="CloakBrowser"
            href="https://cloakbrowser.dev"
            badge={<StatusBadge state={flags.cloakbrowser ? "connected" : "off"} label={flags.cloakbrowser ? "key set · latest binary" : "optional · keyless"} />}
            description="Optional — the sandbox browser runs the KEYLESS free stealth Chromium by default. Set a key to unlock the LATEST Pro binary (newest Chromium + patches). Keys start with cb_."
          >
            <KeyInput
              id="api-key-cloakbrowser"
              value={values.cloakbrowser ?? ""}
              onChange={(v) => setValue("cloakbrowser", v)}
              revealed={!!revealed.cloakbrowser}
              onToggleReveal={() => toggleReveal("cloakbrowser")}
              placeholder={flags.cloakbrowser ? "•••••••• (saved) — enter a new key to replace" : "cb_…"}
            />
            <Button
              size="sm"
              onClick={() =>
                userId &&
                void saveSimple(
                  "cloakbrowser",
                  (k) => settingsService.setCloakBrowserApiKey(userId, k),
                  "CloakBrowser key saved — the latest Pro binary will be used on the next browser boot",
                )
              }
              disabled={busy.cloakbrowser || !(values.cloakbrowser ?? "").trim()}
            >
              {spin("cloakbrowser")} Save
            </Button>
            {flags.cloakbrowser && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => userId && void settingsService.setCloakBrowserApiKey(userId, null)}
                disabled={busy.cloakbrowser}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
          </KeyRow>
        </ul>
      </SectionCard>

      {/* ── AI Providers — per-provider key rows ─────────────────────────── */}
      <SectionCard
        title="AI Providers"
        description="Every configured provider with its key. Base URLs, models and toggles stay in Settings → AI Providers — the keys live here."
      >
        {providers.length === 0 ? (
          <p className="text-muted-foreground py-3 text-sm">
            No providers configured yet — add one in Settings → AI Providers, then set its key here.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {providers.map((p) => {
              const pid = p.id;
              const mark = resolvePlatformMark(p.name);
              const hasKey = !!p.api_key_encrypted;
              return (
                <li key={pid} className="py-4 first:pt-0 last:pb-0">
                  <div className="flex items-start gap-3">
                    <PlatformLogo platform={mark} size={34} className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold">{p.name}</p>
                        <StatusBadge state={hasKey ? "connected" : "partial"} label={hasKey ? "key set" : "no key"} />
                        {!p.is_active && (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            inactive
                          </Badge>
                        )}
                        <span className="text-muted-foreground hidden min-w-0 truncate font-mono text-[11px] sm:inline">
                          {p.base_url.replace(/^https?:\/\//, "")}
                        </span>
                        <span className="text-muted-foreground text-[11px">{p.models.length} models</span>
                      </div>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <KeyInput
                          id={`api-key-provider-${pid}`}
                          value={providerValues[pid] ?? ""}
                          onChange={(v) => setProviderValues((prev) => ({ ...prev, [pid]: v }))}
                          revealed={!!revealed[pid]}
                          onToggleReveal={() => toggleReveal(pid)}
                          placeholder={hasKey ? "•••••••• (saved) — enter a new key to replace" : `A key for ${p.name}`}
                        />
                        <Button
                          size="sm"
                          onClick={() => void saveProviderKey(pid)}
                          disabled={providerBusy[pid] || !(providerValues[pid] ?? "").trim()}
                        >
                          {providerBusy[pid] ? (
                            <Loader2 className="mr-1 size-3.5 animate-spin" />
                          ) : (
                            <Save className="mr-0.5 size-3.5" />
                          )}
                          Save
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void testProvider(pid, p.models[0])}
                          disabled={p.models.length === 0}
                        >
                          <Plug className="mr-0.5 size-3.5" /> Test
                        </Button>
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

export default SectionApiKeys;
