"use client";

import * as React from "react";
import { toast } from "sonner";

import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plug,
  Save,
  Trash2,
  XCircle,
} from "lucide-react";

import { Badge, Button, Input, Switch } from "@/components/ui";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { SectionCard } from "@/components/settings/settings-section";
import { useAuth } from "@/hooks";
import { useSettings, useProviders } from "@/hooks/use-data";
import { settingsService } from "@/lib/services";
import { usePollinationsStore } from "@/lib/pollinations/store";
import { resolveOnyxBaseUrl, OnyxBaseKV } from "@/lib/onyxbase/kv-client";
import { apiComposioConnect, looksLikeComposioKey } from "@/lib/composio/browser";
import { cn } from "@/lib/utils";

import { CloudflareKeySection } from "./cloudflare-key-section";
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
      {label ?? (state === "connected" ? "connected" : state === "partial" ? "attention" : "Not set")}
    </span>
  );
}

function KeyInput({
  id,
  label,
  value,
  onChange,
  revealed,
  onToggleReveal,
  placeholder,
}: {
  id: string;
  /** Screen-reader name — every key input was previously UNLABELED (an
   *  a11y gap surfaced by the stale section-api-keys tests). */
  label: string;
  value: string;
  onChange: (v: string) => void;
  revealed: boolean;
  onToggleReveal: () => void;
  placeholder: string;
}) {
  return (
    <div className="relative min-w-0 flex-1 basis-56">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Input
        id={id}
        type={revealed ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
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
                className="text-primary inline-flex items-center gap-0.5 text-xs font-medium hover:underline"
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
  const { settings, loading, setSandboxKey, setOnyxBaseApiKey, setComposioApiKey, setHfToken, update: updateSettings } = useSettings();
  const pollinations = usePollinationsStore();
  const { providers, update, test } = useProviders();

  // ── Generic per-row input state ────────────────────────────────────────
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [revealed, setRevealed] = React.useState<Record<string, boolean>>({});
  const [busy, setBusy] = React.useState<Record<string, boolean>>({});
  const [testingOnyxBase, setTestingOnyxBase] = React.useState(false);
  const [testingHf, setTestingHf] = React.useState(false);
  const [savingHfRepo, setSavingHfRepo] = React.useState(false);
  const [testingE2B, setTestingE2B] = React.useState(false);
  // Auto-commit toggle state — mirrors settings.auto_workspace_persist
  // (undefined → ON, the safe default) so the Switch shows the effective
  // value; toggling writes it through useSettings' mutation.
  const [autoPersist, setAutoPersist] = React.useState(true);
  const [savingAutoPersist, setSavingAutoPersist] = React.useState(false);
  React.useEffect(() => {
    const v = (settings as { auto_workspace_persist?: boolean } | null | undefined)?.auto_workspace_persist;
    setAutoPersist(v !== false);
  }, [settings]);

  const toggleAutoPersist = async (next: boolean) => {
    if (!userId) return;
    setSavingAutoPersist(true);
    setAutoPersist(next); // optimistic — the query refetch confirms it
    try {
      await updateSettings({ auto_workspace_persist: next });
      toast.success(next ? "Auto-save workspace on" : "Auto-save workspace off — use push_workspace to save");
    } catch (err) {
      setAutoPersist(!next);
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSavingAutoPersist(false);
    }
  };

  // Auto-RETRIEVE toggle state (Autonomous Cloud Agent PRD §8) — mirrors
  // settings.auto_workspace_retrieve (undefined → ON): restore the latest
  // snapshot into the sandbox on app start.
  const [autoRetrieve, setAutoRetrieve] = React.useState(true);
  const [savingAutoRetrieve, setSavingAutoRetrieve] = React.useState(false);
  React.useEffect(() => {
    const v = (settings as { auto_workspace_retrieve?: boolean } | null | undefined)?.auto_workspace_retrieve;
    setAutoRetrieve(v !== false);
  }, [settings]);

  const toggleAutoRetrieve = async (next: boolean) => {
    if (!userId) return;
    setSavingAutoRetrieve(true);
    setAutoRetrieve(next); // optimistic — the query refetch confirms it
    try {
      await updateSettings({ auto_workspace_retrieve: next });
      toast.success(
        next
          ? "Auto-retrieve on — the latest snapshot restores into the sandbox when the app restarts"
          : "Auto-retrieve off — restore manually via retrieve_workspace or the Files panel",
      );
    } catch (err) {
      setAutoRetrieve(!next);
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSavingAutoRetrieve(false);
    }
  };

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
    hf: !!(settings as { hf_token_present?: boolean } | null)?.hf_token_present,
  };
  // E2B status hints (follow-up PRD: sandbox availability + last successful
  // connection) — written by testE2B, surfaced in the E2B row badge.
  const e2bSandboxCount =
    typeof (settings as { e2b_sandbox_count?: number | null } | null)?.e2b_sandbox_count === "number"
      ? ((settings as { e2b_sandbox_count?: number | null }).e2b_sandbox_count ?? null)
      : null;
  const e2bLastOkRaw = (settings as { e2b_last_ok_at?: string | null } | null)?.e2b_last_ok_at;
  const e2bLastOk = e2bLastOkRaw
    ? new Date(e2bLastOkRaw).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  // Persisted Pollinations connection (audit fix: the store's
  // connectionStatus is only correct after an init(userId) this tab never
  // performs — the settings flags are always hydrated).
  const pollinationsConnected = !!(settings as { pollinations_connected?: boolean } | null)?.pollinations_connected
    || pollinations.connectionStatus === "connected";

  // ── E2B (restored 2026-12-24 follow-up PRD: E2B is the sandbox/code
  //    execution engine again — Cloudflare orchestrates background jobs but
  //    executes their code in E2B. The two rows are independent.) ─────────
  async function saveE2B() {
    const key = (values.e2b ?? "").trim();
    if (!key || !userId) return;
    setRowBusy("e2b", true);
    try {
      await setSandboxKey(key);
      // The legacy plaintext localStorage copy is NO LONGER written; the
      // vault is the only source of truth. getDecryptedSandboxKey still
      // READS a legacy copy for users who saved one before this change.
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

  /** CLEAR the E2B key (audit fix: there was no way to ever remove it).
   *  Clears the vault value AND the legacy localStorage fallback so a
   *  rotated-out key can never silently resurrect. */
  async function clearE2B() {
    if (!userId) return;
    setRowBusy("e2b", true);
    try {
      await setSandboxKey(null);
      if (typeof window !== "undefined") window.localStorage.removeItem("e2b_api_key");
      try {
        const { evictAllE2BClients } = await import("@/lib/e2b/client");
        evictAllE2BClients();
      } catch { /* next turn re-reads the key anyway */ }
      try {
        await updateSettings({ e2b_last_ok_at: null, e2b_sandbox_count: null });
      } catch { /* status hint is best-effort */ }
      toast.success("E2B Sandbox key cleared");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear");
    } finally {
      setRowBusy("e2b", false);
    }
  }

  /** Key validation + sandbox availability + last successful connection —
   *  the follow-up PRD's E2B configuration status surface. */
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
      try {
        await updateSettings({
          e2b_last_ok_at: new Date().toISOString(),
          e2b_sandbox_count: items.length,
        });
      } catch { /* status hint is best-effort */ }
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
      // PERSIST-FIRST (audit fix: connect() only writes through the store
      // when it was init(userId)'d — on this tab it never was, so a key
      // saved here showed "saved" but silently vanished on reload).
      // settingsService.setPollinationsConnection is the durable write; the
      // store syncs from it when any consumer inits.
      if (userId) {
        await settingsService.setPollinationsConnection(userId, key, {
          method: "manual",
          connectedAt: new Date().toISOString(),
          expiresAt: undefined,
        });
        // Best-effort live-store sync so the badge flips immediately
        // without waiting for the next init.
        const store = usePollinationsStore.getState();
        if (store.userId && store.init) {
          try { await store.init(userId); } catch { /* service write already succeeded */ }
        }
      }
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

  // ── Hugging Face (workspace snapshots backend) ──────────────────────────
  async function saveHf() {
    const token = (values.hf ?? "").trim();
    if (!token || !userId) return;
    setRowBusy("hf", true);
    try {
      // §16.3 SAVE FLOW: persist securely → update configuration state →
      // invalidate stale caches → refresh provider status → the Checkpoints
      // sidebar (mounted anywhere) updates via its subscription.
      await setHfToken(token);
      // A new token invalidates the cached default repo derivation.
      const { clearHfRepoCaches } = await import("@/lib/hf/workspace-creds");
      clearHfRepoCaches();
      const { invalidateHfProvider } = await import("@/lib/hf/hf-provider");
      invalidateHfProvider();
      void fetch("/api/cloudflare/deployment", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, hfToken: token }),
      }).catch(() => {});
      setValue("hf", "");
      toast.success("Hugging Face token saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("hf", false);
    }
  }

  async function testHf() {
    if (!userId) return;
    setTestingHf(true);
    try {
      let candidate = (values.hf ?? "").trim();
      if (!candidate) candidate = (await settingsService.getDecryptedHfToken(userId)) ?? "";
      if (!candidate) {
        toast.error("Add your Hugging Face token first");
        return;
      }
      const { HfHubClient } = await import("@/lib/hf/hub-client");
      const who = await new HfHubClient(candidate, "none/none").whoami();
      toast.success("Connected to Hugging Face", {
        description: `Verified as ${who.name} — workspace snapshots will use ${who.name}/onyxagent-workspace (private)`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection failed", {
        icon: <XCircle className="size-4" />,
      });
    } finally {
      setTestingHf(false);
    }
  }

  async function saveHfRepo() {
    if (!userId) return;
    setSavingHfRepo(true);
    try {
      const repo = (values.hfRepo ?? "").trim();
      await updateSettings({ hf_repo: repo });
      const { clearHfRepoCaches } = await import("@/lib/hf/workspace-creds");
      clearHfRepoCaches();
      const { invalidateHfProvider } = await import("@/lib/hf/hf-provider");
      invalidateHfProvider();
      void fetch("/api/cloudflare/deployment", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, hfRepo: repo }),
      }).catch(() => {});
      setValue("hfRepo", "");
      toast.success(repo ? "Snapshot repo updated" : "Snapshot repo reset to the default");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save repo");
    } finally {
      setSavingHfRepo(false);
    }
  }

  // ── Composio / LangSearch / SkillsMP ───────────────────────────────────
  async function saveSimple(
    row: "composio" | "langsearch" | "skillsmp",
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
        description="Cloudflare Workers (autonomous background execution), media, cloud storage, integrations and search — with the platform each key belongs to."
      >
        <ul className="divide-y divide-border">
          {/* ── Cloudflare Workers & Queues ── */}
          <CloudflareKeySection userId={userId} hfRepo={(settings as { hf_repo?: string | null } | null)?.hf_repo ?? null} />

          {/* ── E2B Sandbox (restored — follow-up PRD: independent from the
              Cloudflare row; E2B executes, Cloudflare orchestrates) ── */}
          <KeyRow
            platform="e2b"
            title="E2B Sandbox"
            href="https://e2b.dev"
            badge={
              <StatusBadge
                state={flags.e2b ? "connected" : "off"}
                label={
                  flags.e2b
                    ? e2bLastOk
                      ? `connected · last ok ${e2bLastOk}`
                      : "connected"
                    : "Not set"
                }
              />
            }
            description={
              flags.e2b && e2bSandboxCount !== null
                ? `Runs Python, terminal commands and the workspace filesystem in the remote Linux sandbox — including background jobs (executed via E2B on Cloudflare's orchestrator). ${e2bSandboxCount} sandbox${e2bSandboxCount === 1 ? "" : "es"} running at last check.`
                : "Runs Python, terminal commands and the workspace filesystem in the remote Linux sandbox — including background jobs (executed via E2B on Cloudflare's orchestrator)."
            }
          >
            <KeyInput
              id="api-key-e2b"
              label="E2B sandbox API key"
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
            {flags.e2b ? (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void clearE2B()}
                disabled={busy.e2b}
                title="Remove the stored E2B key from the vault and legacy storage"
              >
                {busy.e2b ? <Loader2 className="mr-0.5 size-3.5 animate-spin" /> : <Trash2 className="mr-0.5 size-3.5" />}
                Clear
              </Button>
            ) : null}
          </KeyRow>

          {/* ── Pollinations ── */}
          {/* AUDIT FIX: the status badge + Disconnect affordance are derived
              from the PERSISTED settings flags (the zustand store is only
              init(userId)'d by the Pollinations tab / generation flows, so
              reading it here showed "not set" for a working key). */}
          <KeyRow
            platform="pollinations"
            title="Pollinations"
            href="https://enter.pollinations.ai/keys"
            badge={
              <StatusBadge
                state={pollinationsConnected ? "connected" : "off"}
                label={
                  pollinationsConnected
                    ? (settings as { pollinations_method?: string } | null)?.pollinations_method === "oauth"
                      ? "connected via OAuth"
                      : "connected with key"
                    : "Not set"
                }
              />
            }
            description="Image, video, audio and 3D generation. OAuth lives in Settings → Pollinations AI; the raw key lives here."
          >
            {pollinationsConnected ? (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => {
                  // PERSIST-FIRST disconnect (audit fix: the store's
                  // disconnect only clears the DB when init(userId)'d —
                  // clear it directly, then sync the store best-effort).
                  void (async () => {
                    if (!userId) return;
                    setRowBusy("pollinations", true);
                    try {
                      await settingsService.clearPollinationsConnection(userId);
                      try {
                        const store = usePollinationsStore.getState();
                        if (store.userId && store.init) await store.init(userId);
                      } catch { /* service write already succeeded */ }
                      toast.success("Pollinations key disconnected");
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : "Failed to disconnect");
                    } finally {
                      setRowBusy("pollinations", false);
                    }
                  })();
                }}
                disabled={busy.pollinations}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Disconnect key
              </Button>
            ) : (
              <>
                <KeyInput
                  id="api-key-pollinations"
              label="Pollinations API key"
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
            description="One key for everything that stores data in the cloud: Knowledge Base, workspace snapshots, code database, skill backups."
          >
            <KeyInput
              id="api-key-onyxbase"
              label="OnyxAI API key"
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

          {/* ── Hugging Face (workspace snapshots) ── */}
          <KeyRow
            platform="huggingface"
            title="Hugging Face"
            href="https://huggingface.co/settings/tokens"
            badge={<StatusBadge state={flags.hf ? "connected" : "off"} />}
            description={`Durable workspace snapshots (checkpoints) — manifests, blobs and the active pointer live in a private dataset repo in YOUR Hugging Face account.${settings?.hf_last_pushed ? ` Last push: ${new Date(settings.hf_last_pushed).toLocaleString()}` : ""}`}
          >
            <KeyInput
              id="api-key-hf"
              label="Hugging Face access token"
              value={values.hf ?? ""}
              onChange={(v) => setValue("hf", v)}
              revealed={!!revealed.hf}
              onToggleReveal={() => toggleReveal("hf")}
              placeholder={flags.hf ? "•••••••• (saved) — enter a new token to replace" : "hf_… (write-enabled token)"}
            />
            <Button size="sm" onClick={() => void saveHf()} disabled={busy.hf || !(values.hf ?? "").trim()}>
              {spin("hf")} Save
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
                onClick={() => {
                  // §16.3: clearing the key also invalidates the provider
                  // state so Checkpoints stops treating it as configured.
                  void setHfToken(null).then(async () => {
                    const { clearHfRepoCaches } = await import("@/lib/hf/workspace-creds");
                    clearHfRepoCaches();
                    const { invalidateHfProvider } = await import("@/lib/hf/hf-provider");
                    invalidateHfProvider();
                  });
                }}
                disabled={busy.hf}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
            <div className="flex w-full items-center gap-2 pt-1">
              <KeyInput
                id="hf-repo"
              label="Hugging Face dataset repository id"
                value={values.hfRepo ?? ""}
                onChange={(v) => setValue("hfRepo", v)}
                revealed
                onToggleReveal={() => undefined}
                placeholder={settings?.hf_repo ? `Current: ${settings.hf_repo} — blank resets to default` : "username/onyxagent-workspace (the default)"}
              />
              {/* AUDIT FIX: saving an EMPTY value is how you reset to the
                  default repo — so the button stays clickable whenever a
                  CUSTOM repo is saved (blank field = reset). It is disabled
                  only when the field is empty AND no custom repo is stored
                  (saving then would be a no-op). */}
              <Button
                size="sm"
                variant="outline"
                onClick={() => void saveHfRepo()}
                disabled={savingHfRepo || !userId || (!(values.hfRepo ?? "").trim() && !settings?.hf_repo)}
                title={(values.hfRepo ?? "").trim() ? "Save this repo id" : "Reset to the default repo"}
              >
                {savingHfRepo ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : null}{" "}
                {(values.hfRepo ?? "").trim() ? "Set repo" : "Use default"}
              </Button>
            </div>
            {/* AUTO-COMMIT TOGGLE (user directive 2026-12-20: "add option to
                turn off auto Git commit"): off = the app never pushes the
                post-task snapshot; only an explicit push_workspace saves. */}
            <div className="flex w-full items-center justify-between gap-3 rounded-lg border border-border/70 px-2.5 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">Auto-save workspace (Git commit)</p>
                <p className="text-muted-foreground text-[11px] leading-snug">
                  Commits the workspace to Hugging Face after each task. Turn off to save only via push_workspace.
                </p>
                {!flags.hf && (
                  <p className="mt-0.5 text-[11px] leading-snug text-amber-600 dark:text-amber-400">
                    Add a Hugging Face token first
                  </p>
                )}
              </div>
              <Switch
                aria-label="Auto-save workspace to Hugging Face"
                checked={autoPersist}
                onCheckedChange={(v) => void toggleAutoPersist(v)}
                disabled={savingAutoPersist || !flags.hf}
              />
            </div>
            {/* AUTO-RETRIEVE ON APP START (Autonomous Cloud Agent PRD §8):
                when the sandbox comes back empty/reset after a restart,
                the latest valid snapshot is restored automatically — the
                user never has to restore manually. Never overwrites a
                sandbox that already holds work. */}
            <div className="flex w-full items-center justify-between gap-3 rounded-lg border border-border/70 px-2.5 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">Auto-retrieve workspace on app start</p>
                <p className="text-muted-foreground text-[11px] leading-snug">
                  Restores the latest snapshot into the sandbox after a restart (only when the sandbox is empty/reset — newer local work is never overwritten).
                </p>
                {!flags.hf && (
                  <p className="mt-0.5 text-[11px] leading-snug text-amber-600 dark:text-amber-400">
                    Add a Hugging Face token first
                  </p>
                )}
              </div>
              <Switch
                aria-label="Auto-retrieve workspace on app start"
                checked={autoRetrieve}
                onCheckedChange={(v) => void toggleAutoRetrieve(v)}
                disabled={savingAutoRetrieve || !flags.hf}
              />
            </div>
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
              label="Composio API key"
              value={values.composio ?? ""}
              onChange={(v) => setValue("composio", v)}
              revealed={!!revealed.composio}
              onToggleReveal={() => toggleReveal("composio")}
              placeholder={flags.composio ? "•••••••• (saved) — enter a new key to replace" : "Your Composio project key"}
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
              label="SkillsMP API key"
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

          {/* ── LangSearch (deprecated) ── */}
          <KeyRow
            platform="langsearch"
            title="LangSearch"
            href="https://langsearch.com"
            badge={
              <>
                <StatusBadge state={flags.langsearch ? "connected" : "off"} label={flags.langsearch ? "connected" : "optional"} />
                <Badge variant="outline" className="text-[10px] text-muted-foreground">
                  Deprecated
                </Badge>
              </>
            }
            description="Not used by search since 2026-12-22 — the unified search tool runs Yandex → Miklium → DuckDuckGo and no longer reads this key. Kept so your saved value stays intact."
          >
            <KeyInput
              id="api-key-langsearch"
              label="LangSearch API key"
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
                          label={`API key for provider ${p.name}`}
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
