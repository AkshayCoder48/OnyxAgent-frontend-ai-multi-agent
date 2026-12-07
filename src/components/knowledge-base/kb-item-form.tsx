"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { KB_LIMITS } from "./kb-shared";

/** Raw form state — a knowledge document: title (filename) + text. */
export interface KBItemFormValues {
  title: string;
  content: string;
}

/** Normalized values handed to kbSave / kbUpdate. */
export interface KBItemFormSubmit {
  title: string;
  content: string;
}

interface KBItemFormProps {
  initial: KBItemFormValues;
  submitLabel: string;
  submitting: boolean;
  onSubmit: (values: KBItemFormSubmit) => void | Promise<void>;
  onCancel?: () => void;
}

/**
 * The knowledge document form shared by the "Add knowledge" dialog and the
 * edit mode of the detail dialog. Owns its field state (mounted fresh per
 * dialog open by the parents) and validates title + content. (Recall
 * documents have no type/category/tags metadata — those KV-era fields
 * retired with the old store; the title becomes the document's filename.)
 */
export function KBItemForm({
  initial,
  submitLabel,
  submitting,
  onSubmit,
  onCancel,
}: KBItemFormProps) {
  const [title, setTitle] = React.useState(initial.title);
  const [content, setContent] = React.useState(initial.content);

  const valid = title.trim().length > 0 && content.trim().length > 0;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid || submitting) return;
    void onSubmit({
      title: title.trim(),
      content,
    });
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="kb-item-title">Title</Label>
        <Input
          id="kb-item-title"
          value={title}
          maxLength={KB_LIMITS.title}
          required
          autoComplete="off"
          placeholder="e.g. Deployment conventions"
          onChange={(e) => setTitle(e.target.value)}
        />
        <p className="text-[11px] leading-relaxed text-muted-foreground/80">
          The title becomes the document filename — cite it by that name.
        </p>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="kb-item-content">Content</Label>
          <span
            aria-hidden
            className="font-mono text-[11px] tabular-nums text-muted-foreground/70"
          >
            {content.length.toLocaleString()} / {KB_LIMITS.content.toLocaleString()}
          </span>
        </div>
        <Textarea
          id="kb-item-content"
          value={content}
          rows={12}
          maxLength={KB_LIMITS.content}
          required
          placeholder="The knowledge itself — decisions, conventions, research findings, notes… (plain text or Markdown; Recall chunks and indexes it for hybrid search)"
          className="scrollbar-thin leading-relaxed"
          onChange={(e) => setContent(e.target.value)}
        />
      </div>

      <div className="flex items-center justify-end gap-2 border-t pt-4">
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={submitting || !valid}>
          {submitting ? <Loader2 aria-hidden className="animate-spin" /> : null}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
