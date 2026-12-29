"use client";

import * as React from "react";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Server, XCircle } from "lucide-react";

import { useAuth } from "@/hooks";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SectionCard } from "@/components/settings/settings-section";
import {
  fetchLifecycleStatus,
  clearSandboxIdSlots,
  type LifecycleSandbox,
} from "@/lib/e2b/lifecycle-client";

/**
 * Sandbox — AI Runner Stability PRD §7: "Start a New Sandbox".
 *
 * Terminates the other active sandboxes and creates a fresh one whose
 * workspace is restored from Hugging Face — never inherited from a killed
 * sandbox's filesystem. Honest reporting: a sandbox that could not be
 * terminated is listed as termination-pending (never claimed as killed),
 * and any running agent task is interrupted (warned in the confirm step).
 */
export function E2BSandboxPanel() {
  const { user } = useAuth();
  const userId = user?.id;
  const [sandboxes, setSandboxes] = React.useState<LifecycleSandbox[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [starting, setStarting] = React.useState(false);

  const refresh = React.useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    try {
      const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
      const key = await getEffectiveE2BKey(userId);
      if (!key) {
        setSandboxes([]);
        return;
      }
      setSandboxes(await fetchLifecycleStatus(key));
    } catch {
      setSandboxes([]);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const startNew = React.useCallback(async () => {
    if (!userId) return;
    setStarting(true);
    try {
      const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
      const key = await getEffectiveE2BKey(userId);
      if (!key) {
        toast.error("No sandbox key configured", {
          description: "Add an E2B Sandbox key in Settings → API Keys first.",
          icon: <XCircle className="size-4" />,
        });
        return;
      }
      const res = await fetch("/api/e2b/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: key, action: "fresh_sandbox" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        sandboxId?: string;
        killed?: string[];
        pending?: string[];
        error?: string;
      };
      if (!res.ok || !data.sandboxId) {
        toast.error(data.error ?? "Failed to start a new sandbox", {
          icon: <XCircle className="size-4" />,
        });
        return;
      }
      // The killed sandboxes must never be reconnected: clear every
      // persisted sandbox-id slot + rotation clock so the next operation
      // resolves through the normal chain onto the fresh sandbox.
      clearSandboxIdSlots();
      if (data.pending && data.pending.length > 0) {
        toast.warning("New sandbox started — some old ones could not be terminated", {
          description:
            `Terminated ${data.killed?.length ?? 0}; termination-pending: ${data.pending.length}. ` +
            "Pending sandboxes were disconnected as workspace writers — they cannot affect your work.",
          icon: <AlertTriangle className="size-4" />,
        });
      } else {
        toast.success("Fresh sandbox started", {
          description:
            `Terminated ${data.killed?.length ?? 0} old sandbox(es); the workspace was restored from your Hugging Face snapshots.`,
          icon: <CheckCircle2 className="size-4" />,
        });
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setStarting(false);
      setConfirmOpen(false);
    }
  }, [userId, refresh]);

  const running = (sandboxes ?? []).filter((s) => s.state === "running");
  const paused = (sandboxes ?? []).filter((s) => s.state !== "running");

  return (
    <div className="space-y-6">
      <SectionCard
        title="Sandbox lifecycle"
        description="Your agent executes inside E2B sandboxes. Durable files live in Hugging Face workspace snapshots — a new sandbox restores the workspace from there, never from an old crashed sandbox's filesystem."
        action={
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void refresh()}
              disabled={loading}
            >
              {loading ? (
                <Loader2 className="mr-1 size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 size-3.5" />
              )}
              Refresh
            </Button>
            <Button size="sm" onClick={() => setConfirmOpen(true)} disabled={starting}>
              {starting ? (
                <Loader2 className="mr-1 size-3.5 animate-spin" />
              ) : (
                <Server className="mr-1 size-3.5" />
              )}
              Start New Sandbox
            </Button>
          </div>
        }
      >
        {sandboxes === null ? (
          <p className="text-muted-foreground text-xs">Loading sandbox status…</p>
        ) : sandboxes.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            No sandboxes on the account. The next agent action creates one automatically.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {running.map((s) => (
              <li key={s.sandboxId} className="flex flex-wrap items-center gap-2 text-xs">
                <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="font-mono">{s.sandboxId.slice(0, 12)}…</span>
                <span className="text-muted-foreground">
                  running · {s.scope ?? "shared"}
                  {s.conversationId ? ` · ${s.conversationId.slice(0, 8)}…` : ""} ·{" "}
                  {Math.round(s.ageMs / 60_000)} min old
                </span>
              </li>
            ))}
            {paused.map((s) => (
              <li key={s.sandboxId} className="flex flex-wrap items-center gap-2 text-xs">
                <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="font-mono">{s.sandboxId.slice(0, 12)}…</span>
                <span className="text-muted-foreground">
                  {s.state} · expiring (never reconnected — paused sandboxes are skipped)
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Start a new sandbox?"
        description={
          <>
            This terminates all other active sandboxes on your account
            {running.length > 0 ? ` (${running.length} running)` : ""} and creates a fresh one with
            your workspace restored from Hugging Face.
            {running.length > 0
              ? " Any agent task currently executing will be interrupted — it can recover from its last committed checkpoint afterwards."
              : ""}{" "}
            The new sandbox never inherits files from the terminated ones.
          </>
        }
        confirmLabel="Start new sandbox"
        destructive
        loading={starting}
        onConfirm={() => void startNew()}
      />
    </div>
  );
}
