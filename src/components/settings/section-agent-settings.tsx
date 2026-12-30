"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { EyeOff, Loader2, Plus, Save, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { useConversations } from "@/hooks";
import { useSettings } from "@/hooks/use-data";
import { useAuthStore, useAgentGuardSettings } from "@/stores";
import { ROUTES } from "@/lib/constants";
import type { UserSettings } from "@/types";
import { MoreOptions } from "@/components/settings/more-options";
import { SystemPromptEditor } from "@/components/settings/system-prompt-editor";

type ThinkingEffort = "low" | "medium" | "high";

interface EnvRow {
  id: string;
  key: string;
  value: string;
  /** True when the DECRYPTED value actually landed (getDecryptedEnvVars
   *  resolved for this key) or the user typed one. A row whose secret
   *  never decrypted keeps value:"" + loaded:false — saving must SKIP it
   *  (writing "" would wipe the stored secret; audit fix 2026-12-20). */
  loaded?: boolean;
}

/** Convert settings.env_vars (Array<{ name, is_secret, value_present }>)
 *  into editable rows. Values are loaded async via getDecryptedEnvVars
 *  because the settings object only has metadata (not actual values). */
function envVarsMetadataToRows(
  vars: Array<{ name: string; is_secret: boolean; value_present: boolean }>,
): EnvRow[] {
  return vars.map((v) => ({
    id: crypto.randomUUID(),
    key: v.name,
    value: "", // actual value loaded separately below
  }));
}

function rowsToEnvVars(rows: EnvRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.key.trim();
    if (!k) continue;
    // WIPE GUARD: a secret whose decrypted value never arrived is EXCLUDED
    // from the patch (settingsService.update replaces the whole map — an
    // empty-string entry would destroy the stored value). The row still
    // renders; the toast after save says how many were preserved.
    if (r.value === "" && !r.loaded) continue;
    out[k] = r.value;
  }
  return out;
}

/** Rows whose secret is present in the vault but was excluded from the
 *  save because its value never decrypted (kept as-is in storage). */
function preservedUnreadableRows(rows: EnvRow[]): EnvRow[] {
  return rows.filter((r) => r.key.trim() && r.value === "" && !r.loaded);
}

/** The env-var name the browser driver ladder reads — a dedicated field
 *  writes here so users get a labeled, explained input instead of having
 *  to know the variable name. Stored vault-encrypted like every other
 *  env var (the service flags KEY-named vars as secrets). */

export function SectionAgentSettings() {
  const router = useRouter();
  const { settings, loading, update } = useSettings();
  const {
    hiddenConversations,
  } = useConversations();

  const [defaultModel, setDefaultModel] = React.useState("");
  const [temperature, setTemperature] = React.useState(0.7);
  const [thinkingEnabled, setThinkingEnabled] = React.useState(false);
  const [thinkingEffort, setThinkingEffort] = React.useState<ThinkingEffort>("medium");
  const [systemPrompt, setSystemPrompt] = React.useState("");
  const [systemPromptEnabled, setSystemPromptEnabled] = React.useState(false);
  const [envRows, setEnvRows] = React.useState<EnvRow[]>([]);
  /** True once the async decrypt pass finished — Save is blocked until
   *  then so a click during the PBKDF2/vault window can never persist the
   *  not-yet-loaded "" values over real secrets (audit fix). */
  const [envValuesLoaded, setEnvValuesLoaded] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [hydrated, setHydrated] = React.useState(false);
  // GUARD SETTINGS (persisted per-browser, independent of the server-side
  // settings object): "Prevent Automatic Compaction" — default ON.
  const preventCompaction = useAgentGuardSettings((s) => s.preventAutomaticCompaction);
  const setPreventCompaction = useAgentGuardSettings((s) => s.setPreventAutomaticCompaction);

  // Hydrate form when settings load
  React.useEffect(() => {
    if (settings && !hydrated) {
      setDefaultModel(settings.default_model ?? "");
      setTemperature(settings.default_temperature ?? 0.7);
      setThinkingEnabled(settings.default_thinking_enabled ?? false);
      setThinkingEffort((settings.default_thinking_effort ?? "medium") as ThinkingEffort);
      setSystemPrompt(settings.system_prompt ?? "");
      setSystemPromptEnabled(settings.system_prompt_enabled);
      // Convert env vars metadata to rows (names only — values loaded below).
      const ev = settings.env_vars;
      const evArray = Array.isArray(ev) ? ev : [];
      setEnvRows(envVarsMetadataToRows(evArray));
      setEnvValuesLoaded(false);
      setHydrated(true);
    }
  }, [settings, hydrated]);

  // Load actual env var values from the service (the settings object only
  // has metadata — name + is_secret + value_present — not the actual values).
  React.useEffect(() => {
    if (!hydrated || !settings) return;
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    (async () => {
      try {
        const { settingsService } = await import("@/lib/services");
        const values = await settingsService.getDecryptedEnvVars(userId);
        setEnvRows((prev) =>
          prev.map((row) => {
            const has = Object.prototype.hasOwnProperty.call(values, row.key)
              && typeof values[row.key] === "string" && values[row.key] !== "";
            return {
              ...row,
              value: values[row.key] ?? "",
              loaded: has || row.loaded || row.value !== "",
            };
          }),
        );
      } catch {
        // vault locked or error — leave values empty; the wipe guard below
        // keeps the stored secrets intact.
      } finally {
        setEnvValuesLoaded(true);
      }
    })();
  }, [hydrated, settings]);

  function addEnvRow() {
    setEnvRows((r) => [...r, { id: crypto.randomUUID(), key: "", value: "", loaded: true }]);
  }
  function updateEnvRow(id: string, patch: Partial<EnvRow>) {
    setEnvRows((r) => r.map((row) => (row.id === id ? { ...row, ...patch, ...(patch.value !== undefined && patch.value !== "" ? { loaded: true } : {}) } : row)));
  }
  function removeEnvRow(id: string) {
    setEnvRows((r) => r.filter((row) => row.id !== id));
  }

  async function handleSave() {
    if (!envValuesLoaded && envRows.length > 0) {
      toast.error("Secret values are still loading — try saving again in a moment");
      return;
    }
    setSaving(true);
    try {
      const preserved = preservedUnreadableRows(envRows);
      const trimmedPrompt = systemPrompt.trim();
      // The dedicated license field writes through to env_vars so the
      // browser driver ladder (use_browser → sandbox boot) sees it. It
      // also wins over any manually-added env row of the same name (one
      // source of truth, no divergent duplicates).
      const envVars = rowsToEnvVars(envRows);
      const patch: Partial<UserSettings> = {
        default_model: defaultModel.trim() || null,
        default_temperature: temperature,
        default_thinking_enabled: thinkingEnabled,
        default_thinking_effort: thinkingEffort,
        // Custom system prompt (editable below): applies on every turn only
        // when enabled AND non-empty — an empty custom prompt falls back to
        // the built-in Onyx prompt in buildTurnOptions.
        system_prompt: trimmedPrompt || null,
        system_prompt_enabled: systemPromptEnabled && !!trimmedPrompt,
        env_vars: envVars,
      };
      await update(patch);
      toast.success(
        preserved.length > 0
          ? `Agent settings saved — ${preserved.length} locked secret${preserved.length === 1 ? "" : "s"} left unchanged`
          : "Agent settings saved",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  if (loading || !settings) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
        <Loader2 className="size-4 animate-spin" /> Loading settings…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ── Essentials: default model + temperature ── */}
      <section className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="default-model">Default model</Label>
          <Input
            id="default-model"
            value={defaultModel}
            onChange={(e) => setDefaultModel(e.target.value)}
            placeholder="e.g. gpt-4.1-mini"
          />
          <p className="text-muted-foreground text-xs">
            Used when starting a new conversation without an explicit selection.
          </p>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="temperature">Default temperature</Label>
            <span className="text-muted-foreground text-xs tabular-nums">
              {temperature.toFixed(2)}
            </span>
          </div>
          <Slider
            id="temperature"
            min={0}
            max={2}
            step={0.05}
            value={[temperature]}
            onValueChange={(v) => setTemperature(v[0] ?? 0)}
          />
          <div className="text-muted-foreground flex justify-between text-xs">
            <span>Precise (0)</span>
            <span>Creative (2)</span>
          </div>
        </div>

        <div className="space-y-2">
          <SystemPromptEditor
            value={systemPrompt}
            enabled={systemPromptEnabled}
            onValueChange={setSystemPrompt}
            onEnabledChange={setSystemPromptEnabled}
          />
        </div>
      </section>

      <Separator />

      {/* ── Context integrity guards ── */}
      <section className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor="prevent-compaction">Prevent automatic compaction</Label>
          <p className="text-muted-foreground text-xs">
            On by default. Onyx never compresses, summarizes, or trims your
            conversation history behind your back — the automatic
            context-compaction system is removed. Keep this on to block any
            future code path that would reintroduce it. Manual actions (like
            “Summarize This Chat”) are never affected — they never modify the
            original conversation.
          </p>
        </div>
        <Switch
          id="prevent-compaction"
          checked={preventCompaction}
          onCheckedChange={setPreventCompaction}
        />
      </section>

      <Separator />

      {/* ── Privacy & Hidden Chats (discreet access — never in regular sidebar) ── */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Label>Privacy &amp; Hidden Chats</Label>
          <p className="text-muted-foreground text-xs">
            View, search, unhide, or permanently delete hidden conversations.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => router.push(ROUTES.HIDDENS)}
          className="gap-2"
        >
          <EyeOff className="size-4" aria-hidden />
          <span>Manage Hidden Chats</span>
          {hiddenConversations.length > 0 && (
            <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
              ({hiddenConversations.length})
            </span>
          )}
        </Button>
      </section>

      <Separator />

      {/* ── Browser (keyless, Task 58) — the CloakBrowser license field was
          REMOVED with cloakbrowser itself; nothing to configure. ── */}

      {/* ── Advanced: thinking + environment variables ── */}
      <MoreOptions>
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <Label htmlFor="thinking-enabled">Extended thinking</Label>
              <p className="text-muted-foreground text-xs">
                Let the model reason before answering (where supported).
              </p>
            </div>
            <Switch
              id="thinking-enabled"
              checked={thinkingEnabled}
              onCheckedChange={setThinkingEnabled}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="thinking-effort">Thinking effort</Label>
            <Select
              value={thinkingEffort}
              onValueChange={(v: ThinkingEffort) => setThinkingEffort(v)}
              disabled={!thinkingEnabled}
            >
              <SelectTrigger id="thinking-effort" className="w-full sm:w-[200px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="low">Low</SelectItem>
                <SelectItem value="medium">Medium</SelectItem>
                <SelectItem value="high">High</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </section>

        <section className="space-y-3">
          <div>
            <Label>Environment variables</Label>
            <p className="text-muted-foreground text-xs">
              Injected into Python sandboxes and tool calls. Stored as a JSON object on your settings.
            </p>
          </div>
          <div className="space-y-2">
            {envRows.length === 0 ? (
              <p className="text-muted-foreground rounded-md border border-dashed py-6 text-center text-xs">
                No environment variables set.
              </p>
            ) : (
              envRows.map((row) => (
                <div key={row.id} className="flex items-center gap-2">
                  <Input
                    value={row.key}
                    onChange={(e) => updateEnvRow(row.id, { key: e.target.value })}
                    placeholder="KEY"
                    className="font-mono text-sm"
                    autoComplete="off"
                  />
                  <Input
                    value={row.value}
                    onChange={(e) => updateEnvRow(row.id, { value: e.target.value })}
                    placeholder="value"
                    className="font-mono text-sm"
                    autoComplete="off"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="text-destructive hover:text-destructive shrink-0"
                    onClick={() => removeEnvRow(row.id)}
                    aria-label="Remove row"
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))
            )}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={addEnvRow}>
            <Plus className="size-4" /> Add variable
          </Button>
        </section>
      </MoreOptions>

      {/* Sticky footer save bar */}
      <div className="bg-background/95 supports-[backdrop-filter]:bg-background/80 sticky bottom-0 -mx-4 mt-4 border-t backdrop-blur md:-mx-8">
        <div className="flex items-center justify-end gap-2 px-4 py-3 md:px-8">
          <Button onClick={handleSave} disabled={saving || (!envValuesLoaded && envRows.length > 0)}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            Save changes
          </Button>
        </div>
      </div>
    </div>
  );
}

export default SectionAgentSettings;
