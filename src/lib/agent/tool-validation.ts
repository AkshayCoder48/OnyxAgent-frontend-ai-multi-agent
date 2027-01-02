"use client";

/**
 * TOOL-ARGUMENT SCHEMA VALIDATION (Unified Execution Flow PRD §5):
 * before a requested tool executes, validate its name (done by the
 * normalize ladder) AND its arguments against the ACTIVE tool definition's
 * schema — required fields present, declared property types honored. An
 * invalid call resolves to a STRUCTURED tool result (never executed,
 * never a silent drop, never an escalation into a provider error) so the
 * model can re-issue corrected arguments on the next round.
 *
 * Validation is deliberately CONSERVATIVE: only `required` fields and the
 * basic declared types of KNOWN properties are checked; unknown extra
 * properties pass unless the schema explicitly forbids them
 * (`additionalProperties: false`), and internal keys (`_streaming`,
 * `_preemit`) are always ignored. A tool without a declared schema is
 * never blocked.
 */

export interface ToolArgIssue {
  /** The offending parameter path (top-level key). */
  param: string;
  /** What the schema expects, e.g. "required string", "number". */
  expected: string;
  /** What actually arrived, e.g. "missing", "string". */
  received: string;
}

export type ToolArgValidation =
  | { ok: true }
  | { ok: false; issues: ToolArgIssue[] };

/** Keys that are runtime bookkeeping, never model-provided arguments. */
const INTERNAL_ARG_KEYS = new Set(["_streaming", "_preemit", "__corrected", "__error"]);

interface JsonSchemaLike {
  type?: unknown;
  properties?: unknown;
  required?: unknown;
  additionalProperties?: unknown;
}

const TYPEOF_BY_SCHEMA_TYPE: Record<string, string> = {
  string: "string",
  number: "number",
  integer: "number",
  boolean: "boolean",
  array: "object",
  object: "object",
};

function typeOfValue(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/**
 * Validate ONE tool's arguments. Pure; no registry access — the caller
 * passes the tool's parameter schema (the SAME definition shipped to the
 * model, so validation and the model's view can never disagree).
 */
export function validateToolArgs(
  parameters: unknown,
  args: Record<string, unknown> | null | undefined,
): ToolArgValidation {
  if (!parameters || typeof parameters !== "object") return { ok: true };
  const schema = parameters as JsonSchemaLike;
  const props =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, JsonSchemaLike & { enum?: unknown }>)
      : null;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((f): f is string => typeof f === "string")
    : [];
  // Without declared structure there is nothing to validate against.
  if (!props && required.length === 0) return { ok: true };
  const clean: Record<string, unknown> =
    args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const issues: ToolArgIssue[] = [];

  // 1. Required fields must be present and non-empty.
  for (const field of required) {
    if (INTERNAL_ARG_KEYS.has(field)) continue;
    const v = clean[field];
    if (v === undefined || v === null || v === "") {
      issues.push({
        param: field,
        expected: `required ${props?.[field]?.type ?? "value"}`,
        received: v === undefined ? "missing" : v === null ? "null" : "empty string",
      });
    }
  }

  // 2. Declared property types must be honored (only for present values).
  if (props) {
    for (const [key, def] of Object.entries(props)) {
      if (INTERNAL_ARG_KEYS.has(key)) continue;
      const v = clean[key];
      if (v === undefined || v === null) continue; // absence handled above
      if (!def || typeof def !== "object") continue;
      const schemaType = typeof def.type === "string" ? def.type : "";
      const jsType = TYPEOF_BY_SCHEMA_TYPE[schemaType];
      if (!jsType) continue; // no/unknown declared type → unvalidated
      const actual = typeOfValue(v);
      const matches =
        jsType === actual ||
        (schemaType === "integer" && actual === "number" && Number.isInteger(v)) ||
        (schemaType === "array" && actual === "array");
      if (!matches) {
        issues.push({ param: key, expected: schemaType, received: actual });
        continue;
      }
      // Enum values, when declared, must be honored exactly.
      if (Array.isArray(def.enum) && def.enum.length > 0) {
        const enumStrings = def.enum.filter(
          (e): e is string => typeof e === "string",
        );
        if (enumStrings.length > 0 && !enumStrings.includes(v as string)) {
          issues.push({
            param: key,
            expected: `one of: ${enumStrings.join(", ")}`,
            received: JSON.stringify(v).slice(0, 80),
          });
        }
      }
    }

    // 3. Unknown extra properties — blocked ONLY when explicitly forbidden.
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(clean)) {
        if (INTERNAL_ARG_KEYS.has(key) || key in props) continue;
        issues.push({
          param: key,
          expected: "not a parameter of this tool (schema forbids extra properties)",
          received: typeOfValue(clean[key]),
        });
      }
    }
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true };
}

/** The structured tool-result payload for an invalid-arguments call —
 * the model sees exactly what to fix and can re-issue immediately. */
export function invalidToolArgsResult(
  toolName: string,
  issues: readonly ToolArgIssue[],
): Record<string, unknown> {
  return {
    error: {
      code: "INVALID_TOOL_ARGUMENTS",
      message: `The arguments for '${toolName}' do not match its active definition — the call was not executed.`,
      issues: issues.map((i) => ({
        param: i.param,
        expected: i.expected,
        received: i.received,
      })),
      fix: `Re-issue the call with: ${issues
        .map((i) =>
          i.received === "missing" || i.received === "null" || i.received === "empty string"
            ? `${i.param} (${i.expected})`
            : `${i.param} as ${i.expected}`,
        )
        .join(", ")}.`,
    },
  };
}
