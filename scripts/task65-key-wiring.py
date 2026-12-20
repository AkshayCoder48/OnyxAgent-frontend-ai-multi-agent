#!/usr/bin/env python3
"""Task 65 part 1 — CloakBrowser Pro key wiring (Settings → API Keys → sandbox env).

Mirrors the OnyxBase key pattern exactly:
  services/index.ts   setCloakBrowserApiKey/getDecryptedCloakBrowserApiKey
                      (extra.cloakbrowser_api_key_encrypted) + the
                      cloakbrowser_api_key_present flag
  hooks/use-data.ts   setCloakBrowserApiKey mutation
  section-api-keys    a CloakBrowser row (Save/Clear + badge)
  agent/sandbox-env   mergeSandboxEnvVars helper (testable)
  agent/runtime.ts    inject CLOAKBROWSER_LICENSE_KEY into ctx.envVars —
                      run_python AND run_terminal both pass ctx.envVars as
                      envs, so the cloak-browser skill picks it up and
                      launches the newer Pro binary (v155).
"""
import pathlib

RT = pathlib.Path("src/lib/services/index.ts")
HOOK = pathlib.Path("src/hooks/use-data.ts")
AK = pathlib.Path("src/components/settings/section-api-keys.tsx")

def repl(p, old, new, label):
    s = p.read_text()
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    p.write_text(s.replace(old, new))
    print(f"  {label}: applied")

# ── 1. services/index.ts — interface flag ─────────────────────────────
repl(RT,
'''  /** Whether an OnyxBase API key is stored (encrypted under
   *  `extra.onyxbase_api_key_encrypted`). Powers the OnyxBase cloud
   *  features: skills cloud backup and durable workspace snapshots. */
  onyxbase_api_key_present?: boolean;''',
'''  /** Whether an OnyxBase API key is stored (encrypted under
   *  `extra.onyxbase_api_key_encrypted`). Powers the OnyxBase cloud
   *  features: skills cloud backup and durable workspace snapshots. */
  onyxbase_api_key_present?: boolean;
  /** Whether a CloakBrowser key is stored (encrypted under
   *  `extra.cloakbrowser_api_key_encrypted`). Optional — with it the
   *  sandbox browser (the cloak-browser skill) launches the NEWER Pro
   *  browser binary (v155); without it the keyless free stealth Chromium
   *  is used. */
  cloakbrowser_api_key_present?: boolean;''',
     "service interface flag")

# ── 2. services/index.ts — getter flag ─────────────────────────────────
repl(RT,
'''      onyxbase_api_key_present: !!row.extra?.onyxbase_api_key_encrypted,''',
'''      onyxbase_api_key_present: !!row.extra?.onyxbase_api_key_encrypted,
      cloakbrowser_api_key_present: !!row.extra?.cloakbrowser_api_key_encrypted,''',
     "service getter flag")

# ── 3. services/index.ts — set/get methods (mirror OnyxBase) ───────────
RTs = RT.read_text()
anchor = '''  /** Decrypt + return the OnyxBase API key, or null when unconfigured.
   *  Mirrors the E2B key flow: tries to restore the vault from session
   *  before decrypting. */'''
assert RTs.count(anchor) == 1
# find the end of getDecryptedOnyxBaseApiKey (the closing "}," after the anchor)
start = RTs.index(anchor)
end = RTs.index("\n  },", RTs.index("getDecryptedOnyxBaseApiKey", start)) + len("\n  },")
cloak_methods = '''
  /** Store (or clear, when key is null) the CloakBrowser key, encrypted
   *  with the user's vault key. Stored under
   *  `extra.cloakbrowser_api_key_encrypted` (same pattern as OnyxBase).
   *
   *  Optional by design: with a key the sandbox browser (the cloak-browser
   *  skill, run via run_python/run_terminal) launches the NEWER Pro
   *  browser binary (v155); without it the keyless free stealth Chromium
   *  runs. The key is injected into sandbox executions as
   *  CLOAKBROWSER_LICENSE_KEY (see agent/sandbox-env.ts) — never into
   *  system prompts or results. */
  async setCloakBrowserApiKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    if (key && !isVaultUnlocked()) {
      const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
      await restoreVaultFromSession();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), cloakbrowser_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Decrypt + return the CloakBrowser key, or null when unconfigured.
   *  Mirrors the OnyxBase key flow: tries to restore the vault from
   *  session before decrypting. */
  async getDecryptedCloakBrowserApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.cloakbrowser_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },'''
RTs = RTs[:end] + cloak_methods + RTs[end:]
RT.write_text(RTs)
print("  service set/get methods: applied")

# ── 4. hooks/use-data.ts — mutation ───────────────────────────────────
repl(HOOK,
'''  const setOnyxBaseKeyM = useMutation({
    mutationFn: async (key: string | null) => settingsService.setOnyxBaseApiKey(userId!, key),
    onSuccess: () => qc.invalidateQueries({ queryKey: detailKey }),
  });''',
'''  const setOnyxBaseKeyM = useMutation({
    mutationFn: async (key: string | null) => settingsService.setOnyxBaseApiKey(userId!, key),
    onSuccess: () => qc.invalidateQueries({ queryKey: detailKey }),
  });
  const setCloakBrowserKeyM = useMutation({
    mutationFn: async (key: string | null) => settingsService.setCloakBrowserApiKey(userId!, key),
    onSuccess: () => qc.invalidateQueries({ queryKey: detailKey }),
  });''',
     "hook mutation")

repl(HOOK,
'''    setOnyxBaseApiKey: setOnyxBaseKeyM.mutateAsync,''',
'''    setOnyxBaseApiKey: setOnyxBaseKeyM.mutateAsync,
    setCloakBrowserApiKey: setCloakBrowserKeyM.mutateAsync,''',
     "hook return")

# ── 5. section-api-keys.tsx — row + save fn + flag ─────────────────────
repl(AK,
'''    onyxbase: !!settings?.onyxbase_api_key_present,''',
'''    onyxbase: !!settings?.onyxbase_api_key_present,
    cloakbrowser: !!settings?.cloakbrowser_api_key_present,''',
     "flags entry")

repl(AK,
'''  const { settings, loading, setSandboxKey, setOnyxBaseApiKey, setComposioApiKey, update: updateSettings } = useSettings();''',
'''  const {
    settings,
    loading,
    setSandboxKey,
    setOnyxBaseApiKey,
    setCloakBrowserApiKey,
    setComposioApiKey,
    update: updateSettings,
  } = useSettings();''',
     "hook destructure")

repl(AK,
'''  // ── OnyxBase ────────────────────────────────────────────────────────────''',
'''  // ── CloakBrowser ────────────────────────────────────────────────────────
  async function saveCloakBrowser() {
    const key = (values.cloakbrowser ?? "").trim();
    if (!key || !userId) return;
    setRowBusy("cloakbrowser", true);
    try {
      await setCloakBrowserApiKey(key);
      setValue("cloakbrowser", "");
      toast.success("CloakBrowser key saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setRowBusy("cloakbrowser", false);
    }
  }

  // ── OnyxBase ────────────────────────────────────────────────────────────''',
     "save function")

# KeyRow JSX — insert after the OnyxBase row's closing </KeyRow>, before Composio
AKs = AK.read_text()
composio_marker = "          {/* ── Composio ── */}"
assert AKs.count(composio_marker) == 1
cloak_row = '''          {/* ── CloakBrowser (optional Pro browser binary) ── */}
          <KeyRow
            platform="generic"
            title="CloakBrowser"
            href="https://pypi.org/project/cloakbrowser/"
            badge={<StatusBadge state={flags.cloakbrowser ? "connected" : "off"} label={flags.cloakbrowser ? "key set" : "optional"} />}
            description="Optional — unlocks the newer Pro browser binary (v155) for the sandbox browser skill. Without a key the built-in keyless stealth Chromium is used."
          >
            <KeyInput
              id="api-key-cloakbrowser"
              value={values.cloakbrowser ?? ""}
              onChange={(v) => setValue("cloakbrowser", v)}
              revealed={!!revealed.cloakbrowser}
              onToggleReveal={() => toggleReveal("cloakbrowser")}
              placeholder={flags.cloakbrowser ? "•••••••• (saved) — enter a new key to replace" : "CloakBrowser license key (optional)"}
            />
            <Button size="sm" onClick={() => void saveCloakBrowser()} disabled={busy.cloakbrowser || !(values.cloakbrowser ?? "").trim()}>
              {spin("cloakbrowser")} Save
            </Button>
            {flags.cloakbrowser && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => void setCloakBrowserApiKey(null)}
                disabled={busy.cloakbrowser}
              >
                <Trash2 className="mr-0.5 size-3.5" /> Clear
              </Button>
            )}
          </KeyRow>

'''
AKs = AKs.replace(composio_marker, cloak_row + composio_marker)
AK.write_text(AKs)
print("  KeyRow JSX: applied")
print("PART 1 DONE (service + hook + UI)")
