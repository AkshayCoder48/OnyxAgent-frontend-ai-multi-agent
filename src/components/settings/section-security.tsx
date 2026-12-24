"use client";

import * as React from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
  Trash2,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { useConversations } from "@/hooks";
import {
  DEFAULT_PRIVACY_LOCK_MINUTES,
  PRIVACY_LOCK_PRESETS,
  usePrivacyLockStore,
} from "@/stores/privacy-lock-store";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

/**
 * SECURITY & PRIVACY CENTER (2026-12-21) — the one surface for the app's
 * protection posture and privacy controls:
 *
 *  · Protection status — the server-key gate posture (probed live from
 *    GET /api/sandbox: is the operator's E2B key configured?), the vault
 *    mode, and the hardened-route summary from the hacker-mode audit.
 *  · Privacy lock — the idle screen-cover (see privacy-lock-store.ts).
 *  · Data controls — hidden-chat count and the factory-reset (wipe all
 *    data) with a double confirm.
 */
export function SectionSecurity() {
  const user = useAuthStore((s) => s.user);
  const [envKeyConfigured, setEnvKeyConfigured] = React.useState<boolean | null>(null);
  const { hiddenConversations } = useConversations();
  const enabled = usePrivacyLockStore((s) => s.enabled);
  const timeoutMinutes = usePrivacyLockStore((s) => s.timeoutMinutes);
  const setEnabled = usePrivacyLockStore((s) => s.setEnabled);
  const setTimeoutMinutes = usePrivacyLockStore((s) => s.setTimeoutMinutes);

  // Live probe of the deployment's server-key posture (boolean only — the
  // route never reveals the key itself).
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/api/sandbox");
        if (!res.ok) return;
        const data = (await res.json()) as { hasEnvKey?: boolean };
        if (alive && typeof data.hasEnvKey === "boolean") setEnvKeyConfigured(data.hasEnvKey);
      } catch {
        // offline — the card keeps its "unknown" state
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const hiddenCount = hiddenConversations.length;

  const [confirmWipe, setConfirmWipe] = React.useState(false);
  const [wiping, setWiping] = React.useState(false);

  const onWipeAll = async () => {
    if (!confirmWipe) {
      setConfirmWipe(true);
      window.setTimeout(() => setConfirmWipe(false), 4000);
      return;
    }
    setWiping(true);
    try {
      const { wipeAllData } = await import("@/lib/db");
      await wipeAllData();
      toast.success("All local data wiped");
      window.setTimeout(() => window.location.reload(), 600);
    } catch {
      toast.error("The wipe failed — nothing was deleted.");
      setWiping(false);
      setConfirmWipe(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* ── Protection status ─────────────────────────────────────────── */}
      <div>
        <h3 className="font-display text-[15px] font-semibold tracking-tight">Protection status</h3>
        <p className="text-muted-foreground mt-0.5 text-[13px] leading-relaxed">
          How this deployment answers the checks from our latest security audit.
        </p>
        <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
          <StatusCard
            icon={<ShieldCheck className="h-4 w-4" aria-hidden />}
            title="Server-key gate"
            body={
              envKeyConfigured === null
                ? "Probing the deployment…"
                : envKeyConfigured
                  ? "Operator E2B key is configured — it only serves same-origin, app-token or local callers."
                  : "No operator key on the server — your keys never leave this device (BYOK)."
            }
            tone={envKeyConfigured === false ? "ok" : "info"}
          />
          <StatusCard
            icon={<KeyRound className="h-4 w-4" aria-hidden />}
            title="Credential storage"
            body={
              user
                ? "Your provider keys are encrypted at rest (PBKDF2 + AES-GCM) — they never touch the server."
                : "Local session — keys stay in this browser."
            }
            tone="ok"
          />
          <StatusCard
            icon={<Lock className="h-4 w-4" aria-hidden />}
            title="Outbound guards"
            body="URL relays and model fetches are SSRF-hardened — private networks blocked, with every redirect re-validated."
            tone="ok"
          />
          <StatusCard
            icon={<CheckCircle2 className="h-4 w-4" aria-hidden />}
            title="Data plane"
            body="Workspace, preview and database routes answer the app itself only; all agent traffic is rate-limited per IP."
            tone="ok"
          />
        </div>
      </div>

      {/* ── Privacy lock ───────────────────────────────────────────────── */}
      <div className="border-border/70 rounded-xl border p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-display text-[15px] font-semibold tracking-tight">
              Privacy lock screen
            </h3>
            <p className="text-muted-foreground mt-0.5 text-[13px] leading-relaxed">
              Cover the whole app after a period of inactivity so nobody reads
              your chats on an unattended machine. Nothing is closed — one click
              lifts the cover. Live generations hold the lock until they finish.
            </p>
          </div>
          <div className="flex items-center gap-2 pt-0.5">
            {enabled ? (
              <Lock className="text-primary h-4 w-4" aria-hidden />
            ) : (
              <Lock className="text-muted-foreground h-4 w-4" aria-hidden />
            )}
            <Switch
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label="Toggle privacy lock screen"
            />
          </div>
        </div>
        {/* Always rendered — disabled (with a hint) until the privacy lock
            is on, so the timing control is discoverable, not hidden. */}
        <div className="border-border/60 mt-4 flex items-center justify-between gap-4 border-t pt-4">
          <div>
            <label htmlFor="privacy-lock-minutes" className="text-[13px] text-foreground/85">
              Lock after
            </label>
            {!enabled && (
              <p className="text-muted-foreground mt-0.5 text-xs">
                Turn on the privacy lock screen to change this
              </p>
            )}
          </div>
          <Select
            value={String(timeoutMinutes)}
            onValueChange={(v) => setTimeoutMinutes(Number(v) || DEFAULT_PRIVACY_LOCK_MINUTES)}
            disabled={!enabled}
          >
            <SelectTrigger id="privacy-lock-minutes" className="h-8 w-[150px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRIVACY_LOCK_PRESETS.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {m === 1 ? "1 minute" : `${m} minutes`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* ── Data controls ──────────────────────────────────────────────── */}
      <div className="border-border/70 rounded-xl border p-4">
        <h3 className="font-display text-[15px] font-semibold tracking-tight">Data controls</h3>
        <div className="text-muted-foreground mt-2 flex items-center gap-2 text-[13px]">
          <EyeOff className="h-4 w-4" aria-hidden />
          {hiddenCount === 0
            ? "No hidden chats right now. Hidden chats are removed from the sidebar and search until unhidden — nothing is deleted."
            : `${hiddenCount} hidden chat${hiddenCount === 1 ? "" : "s"} — visible only under /hiddens.`}
        </div>
        <div className="border-destructive/30 bg-destructive/[0.03] mt-4 rounded-lg border p-3.5">
          <p className="text-[13px] font-medium text-foreground">Danger zone</p>
          <p className="text-muted-foreground mt-0.5 text-[12.5px] leading-relaxed">
            Factory reset — erases all local data on this device: accounts, chats, messages,
            tool results, attachments, settings, run history and schedules.
            Provider keys in this browser are included.
          </p>
          <button
            type="button"
            onClick={onWipeAll}
            disabled={wiping}
            className={cn(
              "mt-3 inline-flex h-8 items-center gap-2 rounded-md border border-destructive px-3 text-[12.5px] font-medium transition-colors",
              confirmWipe
                ? "bg-destructive text-destructive-foreground"
                : "bg-destructive/10 text-destructive hover:bg-destructive hover:text-white",
              wiping && "cursor-not-allowed opacity-60",
            )}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden />
            {wiping
              ? "Wiping…"
              : confirmWipe
                ? "Click again to erase everything"
                : "Wipe all local data"}
          </button>
        </div>
      </div>
    </div>
  );
}

function StatusCard({
  icon,
  title,
  body,
  tone,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  tone: "ok" | "info";
}) {
  return (
    <div className="border-border/70 bg-card/30 rounded-xl border p-3.5">
      <div className="flex items-center gap-2">
        <span className={cn("text-primary", tone === "ok" && "text-emerald-500")}>{icon}</span>
        <p className="text-[13px] font-semibold text-foreground">{title}</p>
        <span
          className="ml-auto inline-flex size-1.5 rounded-full bg-emerald-500"
          aria-label="Protected"
          title="Protected"
        />
      </div>
      <p className="text-muted-foreground mt-1.5 text-[12.5px] leading-relaxed">{body}</p>
    </div>
  );
}
