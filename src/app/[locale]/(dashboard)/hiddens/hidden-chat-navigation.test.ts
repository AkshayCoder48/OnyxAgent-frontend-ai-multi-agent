/**
 * Hidden-chat navigation fix (MASTER PRD Part 9) — source contracts.
 *
 * THE BUG: /hiddens/<chatId> called the RAW store action
 * (selectConversation on the conversation store), which switches the id
 * but never fetches messages — and on that route the ?id= auto-hydration
 * never runs (the id is a PATH param) while the container's mount-refresh
 * skips un-hydrated selections. Opening a hidden chat rendered an EMPTY
 * thread, and refresh kept it empty.
 *
 * THE CONTRACT: the hidden route goes through the SAME guarded loader the
 * sidebar rows use (select + fetch + state reset), independent of the
 * normal chat list — and never writes a redundant ?id= query param.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) =>
  readFileSync(join(process.cwd(), rel), "utf8");

const PAGE = "src/app/[locale]/(dashboard)/hiddens/[chatId]/page.tsx";
const HOOK = "src/hooks/use-conversations.ts";
const WORKSPACE = "src/components/chat/chat-workspace.tsx";

describe("hidden chat opens through the guarded loader (Part 9)", () => {
  it("the /hiddens/[chatId] page uses useConversations' loader — not the raw store action", () => {
    const src = read(PAGE);
    // The guarded loader (select + fetch + reset)…
    expect(src).toContain("useConversations()");
    expect(src).toMatch(/selectConversation\(chatId,\s*\{\s*skipUrlParam: true\s*\}\)/);
    // …never the raw store action (which selects but fetches nothing).
    expect(src).not.toMatch(
      /useConversationStore\(\(s\) => s\.selectConversation\)/,
    );
  });

  it("the guarded loader supports path-param routes: skipUrlParam never writes ?id=", () => {
    const src = read(HOOK);
    expect(src).toContain("skipUrlParam?: boolean");
    expect(src).toMatch(
      /if \(!opts\?\.skipUrlParam\) \{\s*\n\s*setUrlParam\("id", targetIsTemporary \? null : id\);/,
    );
  });

  it("hidden resolution reads the DB directly — the normal chat list is never consulted", () => {
    const src = read(PAGE);
    // The page resolves the conversation by ID from the database; it must
    // not require membership in the normal (includeHidden: false) list.
    expect(src).toContain("db.conversations.get(chatId)");
    expect(src).not.toContain("conversations.find(");
  });

  it("unknown hidden ids still fall back to the /hiddens list", () => {
    const src = read(PAGE);
    expect(src).toMatch(/router\.replace\(`\/\$\{locale}\/hiddens`\)/);
  });

  // ── HIDDEN-CHAT LEAK FIX (user report 2026-12-22: "hidden chats are
  // still in /chats route") ────────────────────────────────────────────
  it("a hidden current selection never renders on the /chat route (route guard resets to a new chat)", () => {
    const src = read(WORKSPACE);
    // The guard exists, fires ONLY on /chat (never on /hiddens), and uses
    // the canonical new-chat reset — not a redirect back into the hidden
    // chat (which would trap the user who deliberately left it).
    expect(src).toMatch(/HIDDEN-ROUTE GUARD/);
    expect(src).toContain('onHiddenRoute = /\\/hiddens(\\/|$)/.test(path)');
    expect(src).toContain('onChatRoute = /\\/chat\\/?$/.test(path)');
    expect(src).toContain("if (onChatRoute && !onHiddenRoute) {");
    expect(src).toContain("startNewChatSession();");
  });

  it("?id= auto-hydration refuses hidden conversations (verifyInList checks visibility)", () => {
    const src = read(HOOK);
    // The ?id= path is exclusive to /chat — a hidden id must select
    // nothing there. Hidden chats still open via /hiddens/<chatId> (that
    // route never passes verifyInList).
    expect(src).toMatch(/targetIsHidden = Boolean\(targetRow\?\.is_hidden\)/);
    expect(src).toMatch(/if \(!exists \|\| targetIsHidden\) \{/);
  });
});
