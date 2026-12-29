"use client";

import Link from "next/link";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Package,
  Plus,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui";
import { SectionCard as SettingsSectionCard } from "@/components/settings/settings-section";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks";
import { useAppLocale } from "@/hooks/use-app-locale";
import { skillService } from "@/lib/services";
import {
  installSkillFiles,
  uninstallSkill,
  type SkillInstallItemResult,
} from "@/lib/skills/installer";
import { isOPFSAvailable } from "@/lib/storage/opfs";

interface InstalledSkill {
  id: string;
  name: string;
  description?: string;
  path: string;
}

export default function SkillsSettingsPage() {
  const locale = useAppLocale();
  const { user } = useAuth();
  const [installed, setInstalled] = useState<InstalledSkill[]>([]);
  const [loadingInstalled, setLoadingInstalled] = useState(true);
  const [uninstalling, setUninstalling] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // OPFS availability — resolved in an effect (hydration-safe: the OLD
  // `typeof window !== "undefined" && isOPFSAvailable()` branch rendered the
  // "no OPFS" warning on the server but a loading row on the client —
  // a guaranteed hydration mismatch). Until `checked` flips, the UI shows
  // the loading state on BOTH server and client.
  const [opfsCheck, setOpfsCheck] = useState<{ checked: boolean; available: boolean }>({
    checked: false,
    available: false,
  });
  const opfsAvailable = opfsCheck.checked && opfsCheck.available;
  useEffect(() => {
    setOpfsCheck({ checked: true, available: isOPFSAvailable() });
  }, []);

  // Check if E2B sandbox key is configured — skills require sandbox access for AI to use them.
  const [e2bAvailable, setE2BAvailable] = useState(false);
  const [checkingE2B, setCheckingE2B] = useState(true);
  useEffect(() => {
    if (!user) return;
    (async () => {
      try {
        const { settingsService } = await import("@/lib/services");
        const sandboxKey = await settingsService.getDecryptedSandboxKey(user.id);
        setE2BAvailable(!!sandboxKey);
      } catch {
        setE2BAvailable(false);
      } finally {
        setCheckingE2B(false);
      }
    })();
  }, [user]);

  const loadInstalled = useCallback(async () => {
    if (!user) return;
    setLoadingInstalled(true);
    try {
      const rows = await skillService.list(user.id);
      setInstalled(
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description ?? undefined,
          path: r.dir_path,
        })),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load installed skills");
    } finally {
      setLoadingInstalled(false);
    }
  }, [user]);

  const handleUninstall = async (skill: InstalledSkill) => {
    if (!user) return;
    setUninstalling(skill.name);
    try {
      await uninstallSkill(user.id, skill.name);
      toast.success(`Removed skill: ${skill.name}`);
      await loadInstalled();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Uninstall failed");
    } finally {
      setUninstalling(null);
    }
  };

  // Multi-file upload (PRD §5): every selected .zip may hold MULTIPLE skill
  // folders; each discovered skill is validated + registered independently
  // and reported with its own success/error toast (never silent, never
  // blocking its siblings).
  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    if (!user) return;
    if (!opfsAvailable) {
      toast.error("OPFS is not available in this browser — can't install skills.");
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setUploading(true);
    try {
      const results: SkillInstallItemResult[] = await installSkillFiles(user.id, files);
      for (const r of results) {
        if (r.ok) {
          const fileCount = r.files.length || 1;
          const destMsg = e2bAvailable
            ? `${fileCount} file${fileCount === 1 ? "" : "s"} written to OPFS + E2B sandbox.`
            : `${fileCount} file${fileCount === 1 ? "" : "s"} written to OPFS.`;
          toast.success(`Installed skill: ${r.name}`, { description: destMsg });
        } else {
          toast.error(`Could not install "${r.source}"`, { description: r.error ?? undefined });
        }
        for (const w of r.warnings) toast.warning(`"${r.source}": ${w}`);
      }
      const ok = results.filter((r) => r.ok).length;
      const bad = results.length - ok;
      if (results.length > 1) {
        toast.info(`Upload finished: ${ok} installed, ${bad} failed.`);
      }
      await loadInstalled();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  return (
    <div className="space-y-6">
      <SettingsSectionCard
        title="Installed skills"
        description="Skills are contextual capabilities the AI uses automatically when your task matches. Upload a SKILL.md / .zip file to add one."
      >
        {opfsCheck.checked && !opfsAvailable && (
          <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">
            Your browser doesn&apos;t support OPFS (Origin Private File System),
            so skill installation is disabled. Try Chrome, Edge, or Safari.
          </div>
        )}
        {opfsAvailable && !checkingE2B && !e2bAvailable && (
          <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">
            <strong>No E2B Sandbox API key configured.</strong> Skills require an E2B sandbox
            for the AI to read and use them. Add an E2B key in{" "}
            <Link href={`/${locale}/settings/config`} className="underline font-medium">Settings → Config</Link>{" "}
            to enable skill installation.
          </div>
        )}
        {loadingInstalled ? (
          <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : installed.length === 0 ? (
          <div className="rounded-xl border border-dashed border-foreground/15 p-8 text-center">
            <Wrench className="mx-auto h-8 w-8 text-muted-foreground mb-3" />
            <p className="font-medium">No skills installed yet</p>
            <p className="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
              Upload a SKILL.md / .zip file from the section below to add one.
            </p>
          </div>
        ) : (
          <ul className="max-h-96 divide-y divide-border overflow-y-auto scrollbar-thin">
            {installed.map((s) => (
              <li key={s.id} className="flex items-start gap-3 py-3">
                <Package className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-sm">{s.name}</p>
                  {s.description ? (
                    <p
                      className="text-xs text-muted-foreground mt-0.5 line-clamp-2"
                      title={s.description}
                    >
                      {s.description}
                    </p>
                  ) : null}
                  <p className="text-[10px] font-mono text-muted-foreground/60 mt-1">
                    {s.path}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={uninstalling === s.name}
                  onClick={() => handleUninstall(s)}
                  className="h-7 text-xs text-muted-foreground hover:text-destructive"
                  title="Uninstall"
                >
                  {uninstalling === s.name ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsSectionCard>

      <SettingsSectionCard
        title="Master skill library (built-in)"
        description="OnyxAgent ships with a 55-skill master library — design, documents, video, web scraping, Three.js games & web dev, mental wellbeing and more. It is bundled into every sandbox automatically; the AI reads the library index and picks the skill it needs."
      >
        <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            Always available — nothing to install.
          </p>
        </div>
      </SettingsSectionCard>

      <SettingsSectionCard
        title="Upload a skill"
        description="Upload a SKILL.md file or a .zip archive. The skill will be extracted to OPFS and made available to the AI on the next chat turn."
      >
        <div className="rounded-xl border border-dashed border-foreground/15 p-8 text-center">
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,.md,.markdown"
            multiple
            onChange={handleUpload}
            disabled={uploading || !opfsAvailable || !e2bAvailable}
            className="hidden"
            id="skill-upload-input"
          />
          <Upload className="mx-auto h-8 w-8 text-muted-foreground mb-3" />
          <p className="font-medium">
            {uploading ? "Installing…" : "Drop a .zip or SKILL.md here"}
          </p>
          <p className="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
            The .zip may either contain <code>SKILL.md</code> at its root or a
            single top-level folder containing <code>SKILL.md</code>. SKILL.md
            files are parsed automatically — the name and description at the
            top of the file is all that&apos;s needed.
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            disabled={uploading || !opfsAvailable || !e2bAvailable}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? (
              <>
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> Installing…
              </>
            ) : (
              <>
                <Plus className="h-4 w-4 mr-1.5" /> Choose file
              </>
            )}
          </Button>
        </div>
      </SettingsSectionCard>
    </div>
  );
}
