"use client";

/**
 * TOOL ARGUMENT CONFIRM CARD — the interactive half of the universal
 * ask-before-execute middleware (PRD "Universal Ask User Field for All
 * Tools", 2026-12-23).
 *
 * When a tool call is gated (the model set `ask_user: true` OR the user's
 * ask-before-execute mode is active), this glass card renders the tool's
 * generated arguments as EDITABLE inputs derived from the tool's own JSON
 * schema:
 *
 *   string → input / textarea    number/integer → number input
 *   boolean → toggle             enum → select dropdown
 *   array → editable list        object → nested editor
 *   nullable → clear-to-null     required → locked from removal
 *
 * The user can edit values, add OPTIONAL schema properties, remove optional
 * arguments, add custom keys (when the schema permits additionalProperties),
 * Reset to the AI's original arguments, Cancel (never executes), or Execute
 * with the edited arguments (validated against the schema again before the
 * call runs — the gate re-validates too).
 *
 * Mounted near the composer like QuestionPrompt; multiple pending calls
 * render as an independent stack (parallel tool calls each wait on their
 * own gate).
 */

import { useCallback, useMemo, useState } from "react";
import {
  ChevronDown,
  CornerDownLeft,
  ListChecks,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { BorderBeam } from "@/components/ui/border-beam";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  respondToToolConfirm,
  usePendingToolConfirms,
  type PendingToolConfirm,
} from "@/lib/agent/ask-before-exec";
import { validateToolArgs } from "@/lib/tools/arg-validator";

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

type FieldSchema = Record<string, unknown> & {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
};

function schemaType(s: FieldSchema | null | undefined): string {
  if (!s) return "unknown";
  const t = s.type;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.filter((x) => typeof x === "string")[0] as string ?? "unknown";
  return "unknown";
}

function isNullable(s: FieldSchema | null | undefined): boolean {
  const t = s?.type;
  if (Array.isArray(t)) return t.includes("null");
  return t === "null";
}

/** Strip "null" from a union type for the editor's type decisions. */
function primaryType(s: FieldSchema | null | undefined): string {
  const t = schemaType(s);
  if (Array.isArray(s?.type)) {
    const nonNull = (s.type as string[]).filter((x) => x !== "null");
    if (nonNull.length > 0) return nonNull[0] as string;
  }
  return t;
}

function boolishDescription(s: FieldSchema | null | undefined): string {
  return typeof s?.description === "string" ? s.description : "";
}

/** A schema-faithful clone for editing: JSON-clone with undefined→null so
 *  React inputs stay controlled. */
function cloneEditable(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

// ---------------------------------------------------------------------------
// Single-field editor (recursive)
// ---------------------------------------------------------------------------

interface FieldProps {
  name: string;
  schema: FieldSchema | null;
  value: unknown;
  required: boolean;
  /** nullable fields can be explicitly set to null */
  nullable: boolean;
  onChange: (value: unknown) => void;
  onRemove: () => void;
}

function ArgumentField({ name, schema, value, required, nullable, onChange, onRemove }: FieldProps) {
  const type = primaryType(schema);
  const isNull = value === null;
  const desc = boolishDescription(schema);
  const label = (
    <span className="flex items-baseline gap-1.5">
      <span className="font-mono text-xs text-foreground">{name}</span>
      {required ? (
        <span className="text-[9px] font-medium tracking-wider text-amber-500/90 uppercase">required</span>
      ) : (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove argument ${name}`}
          className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 transition-colors"
          title="Remove this optional argument"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      )}
    </span>
  );

  const wrap = (control: React.ReactNode) => (
    <div className="min-w-0 space-y-1">
      {label}
      {desc ? <p className="text-muted-foreground line-clamp-2 text-[11px] leading-snug">{desc}</p> : null}
      {nullable ? (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">{control}</div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 px-2 text-[10px]"
            onClick={() => onChange(isNull ? (schema?.default !== undefined ? schema.default : "") : null)}
            title={isNull ? "Set a value" : "Set to null"}
          >
            {isNull ? "set" : "null"}
          </Button>
        </div>
      ) : (
        control
      )}
    </div>
  );

  // Null state: just the null/set toggle (control already shows for nullable).
  if (isNull && nullable) {
    return wrap(
      <div className="border-foreground/10 bg-foreground/[0.02] text-muted-foreground flex h-9 items-center rounded-lg border px-3 font-mono text-xs italic">
        null
      </div>,
    );
  }

  switch (type) {
    case "boolean":
      return wrap(
        <div className="flex h-9 items-center">
          <Switch checked={value === true} onCheckedChange={onChange} aria-label={name} />
        </div>,
      );
    case "number":
    case "integer": {
      const num = typeof value === "number" ? value : Number(value);
      return wrap(
        <Input
          type="number"
          value={Number.isFinite(num) && value !== null && value !== "" ? num : ""}
          onChange={(e) => {
            const raw = e.target.value;
            onChange(raw === "" ? (nullable ? null : "") : Number(raw));
          }}
          className="h-9 text-sm"
          step={type === "integer" ? 1 : "any"}
          aria-label={name}
        />,
      );
    }
    case "enum":
    case "string": {
      const strVal = value == null ? "" : String(value);
      // Enum → dropdown
      if (Array.isArray(schema?.enum) && schema.enum.length > 0) {
        return wrap(
          <Select value={strVal} onValueChange={onChange}>
            <SelectTrigger className="h-9 w-full text-sm" aria-label={name}>
              <SelectValue placeholder="Pick a value…" />
            </SelectTrigger>
            <SelectContent>
              {schema.enum.map((opt) => (
                <SelectItem key={String(opt)} value={String(opt)} className="text-sm">
                  {String(opt)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>,
        );
      }
      // Long strings (described as multiline or >80 chars) → textarea
      const long = strVal.length > 80 || /multiline|multi-line|paragraph/i.test(desc);
      return wrap(
        long ? (
          <Textarea
            value={strVal}
            onChange={(e) => onChange(e.target.value)}
            className="min-h-[64px] text-sm"
            aria-label={name}
          />
        ) : (
          <Input
            value={strVal}
            onChange={(e) => onChange(e.target.value)}
            className="h-9 text-sm"
            aria-label={name}
          />
        ),
      );
    }
    case "array": {
      const items: unknown[] = Array.isArray(value) ? value : [];
      const itemSchema = (schema?.items && typeof schema.items === "object" && !Array.isArray(schema.items)
        ? schema.items
        : null) as FieldSchema | null;
      const itemType = schemaType(itemSchema);
      const enumItems = Array.isArray((itemSchema as FieldSchema | null)?.enum)
        ? ((itemSchema as FieldSchema).enum as unknown[])
        : [];
      return wrap(
        <div className="space-y-1.5">
          {items.map((item, i) => (
            <div key={i} className="flex items-center gap-1.5">
              {enumItems.length > 0 ? (
                <Select
                  value={String(item)}
                  onValueChange={(v) => {
                    const next = items.slice();
                    next[i] = v;
                    onChange(next);
                  }}
                >
                  <SelectTrigger className="h-8 min-w-0 flex-1 text-sm" aria-label={`${name}[${i}]`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {enumItems.map((opt) => (
                      <SelectItem key={String(opt)} value={String(opt)} className="text-sm">
                        {String(opt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : itemType === "boolean" ? (
                <div className="flex h-8 items-center">
                  <Switch
                    checked={item === true}
                    onCheckedChange={(v) => {
                      const next = items.slice();
                      next[i] = v;
                      onChange(next);
                    }}
                    aria-label={`${name}[${i}]`}
                  />
                </div>
              ) : itemType === "number" || itemType === "integer" ? (
                <Input
                  type="number"
                  value={item == null ? "" : Number(item)}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const next = items.slice();
                    next[i] = raw === "" ? null : Number(raw);
                    onChange(next);
                  }}
                  className="h-8 min-w-0 flex-1 text-sm"
                  aria-label={`${name}[${i}]`}
                />
              ) : (
                <Input
                  value={item == null ? "" : String(item)}
                  onChange={(e) => {
                    const next = items.slice();
                    next[i] = e.target.value;
                    onChange(next);
                  }}
                  className="h-8 min-w-0 flex-1 text-sm"
                  aria-label={`${name}[${i}]`}
                  placeholder="item"
                />
              )}
              <button
                type="button"
                onClick={() => onChange(items.filter((_, j) => j !== i))}
                aria-label={`Remove item ${i}`}
                className="text-muted-foreground hover:text-foreground shrink-0 rounded p-1 transition-colors"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 w-full text-xs"
            onClick={() => {
              const next = items.slice();
              next.push(enumItems.length > 0 ? String(enumItems[0]) : itemType === "number" || itemType === "integer" ? 0 : itemType === "boolean" ? false : "");
              onChange(next);
            }}
          >
            <Plus className="mr-1 h-3 w-3" /> Add item
          </Button>
        </div>,
      );
    }
    case "object": {
      const obj = value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
      const props = (schema?.properties ?? {}) as Record<string, FieldSchema>;
      const subRequired = Array.isArray(schema?.required) ? (schema.required as string[]) : [];
      const [open, setOpen] = useState(Object.keys(obj).length > 0);
      return wrap(
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="border-foreground/10 bg-foreground/[0.02] text-muted-foreground hover:text-foreground flex h-8 w-full items-center gap-1.5 rounded-lg border px-3 text-xs transition-colors"
          >
            <ChevronDown className={cn("h-3 w-3 transition-transform", !open && "-rotate-90")} />
            {Object.keys(obj).length} key{Object.keys(obj).length === 1 ? "" : "s"}
          </button>
          {open && (
            <div className="border-foreground/10 space-y-2.5 rounded-lg border p-2.5">
              {Object.entries(props).map(([k, sub]) => (
                <ArgumentField
                  key={k}
                  name={k}
                  schema={sub}
                  value={obj[k] ?? null}
                  required={subRequired.includes(k)}
                  nullable={isNullable(sub) || !subRequired.includes(k)}
                  onChange={(v) => {
                    const next = { ...obj };
                    if (v === null && !subRequired.includes(k)) delete next[k];
                    else next[k] = v;
                    onChange(next);
                  }}
                  onRemove={() => {
                    const next = { ...obj };
                    delete next[k];
                    onChange(next);
                  }}
                />
              ))}
              {/* custom keys the sub-schema permits */}
              {schemaAllowsCustom(schema) && (
                <CustomKeyRow
                  onAdd={(k, v) => onChange({ ...obj, [k]: v })}
                  existingKeys={Object.keys(obj)}
                />
              )}
            </div>
          )}
        </div>,
      );
    }
    default:
      // Unknown/no schema type — editable as JSON text (freedom, but valid JSON only).
      return wrap(
        <JsonValueInput value={value} onChange={onChange} aria-label={name} />,
      );
  }
}

function schemaAllowsCustom(schema: FieldSchema | null | undefined): boolean {
  if (!schema) return false;
  const ap = schema.additionalProperties;
  return ap === undefined || ap === true || (typeof ap === "object" && ap !== null);
}

/** Free-form key/value row for custom arguments (schema permitting). */
function CustomKeyRow({
  onAdd,
  existingKeys,
}: {
  onAdd: (key: string, value: unknown) => void;
  existingKeys: string[];
}) {
  const [key, setKey] = useState("");
  const [raw, setRaw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const add = () => {
    const k = key.trim();
    if (!k || existingKeys.includes(k)) {
      setErr("Key must be unique and non-empty");
      return;
    }
    let v: unknown = raw;
    try {
      v = raw.trim() === "" ? "" : JSON.parse(raw);
    } catch {
      v = raw; // plain string fallback
    }
    onAdd(k, v);
    setKey("");
    setRaw("");
    setErr(null);
  };
  return (
    <div className="border-foreground/10 space-y-1.5 rounded-lg border border-dashed p-2">
      <p className="text-muted-foreground text-[10px] tracking-wider uppercase">Custom argument</p>
      <Input
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder="key"
        className="h-8 font-mono text-xs"
        aria-label="Custom argument key"
      />
      <Input
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        placeholder='value (JSON or text)'
        className="h-8 text-xs"
        aria-label="Custom argument value"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
      />
      {err ? <p className="text-destructive text-[10px]">{err}</p> : null}
      <Button type="button" variant="outline" size="sm" className="h-7 w-full text-xs" onClick={add}>
        <Plus className="mr-1 h-3 w-3" /> Add argument
      </Button>
    </div>
  );
}

/** JSON-in / JSON-out text control for schema-less values. */
function JsonValueInput({
  value,
  onChange,
  "aria-label": ariaLabel,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  "aria-label"?: string;
}) {
  const text = useMemo(() => {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }, [value]);
  const [parseErr, setParseErr] = useState<string | null>(null);
  return (
    <div className="space-y-0.5">
      <Textarea
        value={text}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw.trim() === "") {
            setParseErr(null);
            onChange(null);
            return;
          }
          try {
            onChange(JSON.parse(raw));
            setParseErr(null);
          } catch {
            // keep the raw text as a plain string — valid JSON is validated again on Execute
            onChange(raw);
            setParseErr("Not valid JSON — it will be sent as a plain string");
          }
        }}
        className="min-h-[48px] font-mono text-xs"
        aria-label={ariaLabel}
      />
      {parseErr ? <p className="text-muted-foreground text-[10px] italic">{parseErr}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The confirm card
// ---------------------------------------------------------------------------

export interface ToolConfirmCardProps {
  confirm: PendingToolConfirm;
  /** Respond (default: the module's respondToToolConfirm — swappable in tests). */
  onRespond?: (confirmId: string, response: { kind: "execute"; args: Record<string, unknown> } | { kind: "cancel" }) => void;
}

export function ToolConfirmCard({ confirm, onRespond }: ToolConfirmCardProps) {
  const respond = onRespond ?? respondToToolConfirm;
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    cloneEditable(confirm.original_args) as Record<string, unknown>,
  );
  const [editing, setEditing] = useState(false);
  const [sent, setSent] = useState(false);

  const schema = (confirm.args_schema ?? {}) as {
    properties?: Record<string, FieldSchema>;
    required?: string[];
    additionalProperties?: unknown;
  };
  const props = schema.properties ?? {};
  const required = useMemo(
    () => (Array.isArray(schema.required) ? schema.required.map(String) : Object.keys(props).filter((k) => props[k]?.type === "string" && false)),
    [schema.required, props],
  );
  const requiredSet = useMemo(() => new Set(required), [required]);

  const validation = useMemo(() => {
    const check = validateToolArgs(draft, confirm.args_schema);
    return check?.valid ? null : (check?.issue?.message ?? "Arguments are invalid.");
  }, [draft, confirm.args_schema]);

  // Optional schema properties not yet in the draft — the "add" list.
  const addable = useMemo(
    () => Object.keys(props).filter((k) => !(k in draft) && !requiredSet.has(k)),
    [props, draft, requiredSet],
  );

  const changedKeys = useMemo(() => {
    const changed: string[] = [];
    for (const k of new Set([...Object.keys(draft), ...Object.keys(confirm.original_args)])) {
      if (JSON.stringify(draft[k]) !== JSON.stringify(confirm.original_args[k])) changed.push(k);
    }
    return changed;
  }, [draft, confirm.original_args]);

  const reset = useCallback(() => {
    setDraft(cloneEditable(confirm.original_args) as Record<string, unknown>);
    setEditing(true);
  }, [confirm.original_args]);

  const execute = () => {
    if (validation) return;
    setSent(true);
    respond(confirm.confirm_id, { kind: "execute", args: draft });
  };
  const cancel = () => {
    setSent(true);
    respond(confirm.confirm_id, { kind: "cancel" });
  };

  return (
    // TRUE GLASS — same tokens as the composer dock / QuestionPrompt:
    // translucent frost fill + backdrop blur, hairline border, elevation-2.
    <div
      data-testid="tool-confirm-card"
      data-tool={confirm.tool_name}
      className="relative overflow-hidden rounded-2xl border"
      style={{
        backgroundColor: "var(--glass-frost-fill)",
        borderColor: "var(--glass-border)",
        backdropFilter: "var(--glass-blur-frost)",
        WebkitBackdropFilter: "var(--glass-blur-frost)",
        boxShadow: "var(--glass-shadow-2)",
      }}
    >
      <BorderBeam />
      {/* Header: tool name + one-line what-it-does */}
      <div className="flex items-start justify-between gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0">
          <p className="text-muted-foreground flex items-center gap-1.5 font-mono text-[10px] tracking-wider uppercase">
            <ListChecks className="h-3 w-3" aria-hidden />
            {confirm.reason === "user_mode" ? "Review before execution" : "AI requested review"}
          </p>
          <p className="text-foreground mt-0.5 truncate font-mono text-sm font-semibold">
            {confirm.tool_name}
          </p>
          {confirm.description ? (
            <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-snug">
              {confirm.description}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={cancel}
          disabled={sent}
          aria-label="Cancel this tool call"
          className="text-muted-foreground hover:text-foreground shrink-0 rounded-md p-1 transition-colors"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Argument editors */}
      <div className="max-h-[45vh] space-y-3 overflow-y-auto border-t border-foreground/8 px-4 py-3 scrollbar-thin">
        {Object.keys(draft).length === 0 && addable.length === 0 && (
          <p className="text-muted-foreground text-xs italic">
            This tool takes no arguments — nothing to edit.
          </p>
        )}
        {Object.entries(draft).map(([k, v]) => (
          <ArgumentField
            key={k}
            name={k}
            schema={props[k] ?? null}
            value={v}
            required={requiredSet.has(k)}
            nullable={isNullable(props[k]) || !requiredSet.has(k)}
            onChange={(nv) => {
              setEditing(true);
              setDraft((d) => ({ ...d, [k]: nv }));
            }}
            onRemove={() => {
              setEditing(true);
              setDraft((d) => {
                const next = { ...d };
                delete next[k];
                return next;
              });
            }}
          />
        ))}
        {addable.length > 0 && (
          <div className="border-foreground/10 space-y-1.5 rounded-lg border border-dashed p-2">
            <p className="text-muted-foreground text-[10px] tracking-wider uppercase">
              Optional arguments
            </p>
            <div className="flex flex-wrap gap-1.5">
              {addable.map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => {
                    setEditing(true);
                    setDraft((d) => ({
                      ...d,
                      [k]: cloneEditable(props[k]?.default) ?? (primaryType(props[k]) === "boolean" ? false : primaryType(props[k]) === "number" || primaryType(props[k]) === "integer" ? 0 : primaryType(props[k]) === "array" ? [] : primaryType(props[k]) === "object" ? {} : ""),
                    }));
                  }}
                  className="border-foreground/15 text-foreground/80 hover:bg-foreground/[0.06] rounded-lg border px-2 py-1 font-mono text-[11px] transition-colors"
                >
                  <Plus className="mr-1 inline h-2.5 w-2.5" />
                  {k}
                </button>
              ))}
            </div>
          </div>
        )}
        {schemaAllowsCustom(schema as FieldSchema) && (
          <CustomKeyRow
            onAdd={(k, v) => {
              setEditing(true);
              setDraft((d) => ({ ...d, [k]: v }));
            }}
            existingKeys={Object.keys(draft)}
          />
        )}
      </div>

      {/* Validation + actions */}
      <div className="space-y-2 border-t border-foreground/8 px-4 py-3">
        {validation ? (
          <p data-testid="tool-confirm-validation" className="text-destructive text-[11px] leading-snug">
            {validation}
          </p>
        ) : editing && changedKeys.length > 0 ? (
          <p className="text-muted-foreground text-[11px] leading-snug">
            Edited: <span className="font-mono">{changedKeys.join(", ")}</span>
          </p>
        ) : (
          <p className="text-muted-foreground/70 text-[11px] italic">
            Arguments are unchanged from what the AI generated.
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={sent}
            onClick={reset}
            title="Restore the AI's original arguments"
          >
            <RotateCcw className="mr-1 h-3 w-3" /> Reset
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={sent}
            onClick={cancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 text-xs"
            disabled={sent || Boolean(validation)}
            onClick={execute}
          >
            {sent ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <CornerDownLeft className="mr-1 h-3 w-3" />}
            Execute
          </Button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The stack — every pending confirm renders its own card (parallel calls
// gate independently, PRD §7).
// ---------------------------------------------------------------------------

export function ToolConfirmStack() {
  const byId = usePendingToolConfirms((s) => s.byId);
  const pendings = useMemo(
    () => Object.values(byId).sort((a, b) => a.opened_at - b.opened_at),
    [byId],
  );
  if (pendings.length === 0) return null;
  return (
    <div data-testid="tool-confirm-stack" className="space-y-2.5">
      {pendings.map((c) => (
        <ToolConfirmCard key={c.confirm_id} confirm={c} />
      ))}
    </div>
  );
}
