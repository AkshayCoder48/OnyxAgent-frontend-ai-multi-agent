// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { db } from "@/lib/db";
import { conversationService } from "@/lib/services";
import { createProject } from "@/lib/projects/service";
import { searchChats } from "@/lib/search/search";
import { indexConversationMessages } from "@/lib/search/indexer";
import { useConversationStore } from "@/stores/conversation-store";
import { useActivityExpansionStore } from "@/stores/activity-expansion-store";
import { useChatStore } from "@/stores/chat-store";
import { useResearchStore } from "@/stores/research-store";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { startNewChatSession, startTemporaryChatSession } from "./new-chat";
import {
  filterHiddenConversations,
  filterNormalConversations,
  getPrivateKeyboardProps,
  isPrivateKeyboardChat,
  shouldProtectTemporaryDiscard,
} from "./privacy";
import { AutoFadingPrivacyNotice } from "@/components/chat/chat-container";
import { ChatInput } from "@/components/chat/chat-input";
import { ToolCallCard } from "@/components/chat/tool-call-card";
import {
  ProjectHeaderActions,
  ProjectHeaderBackButton,
  ProjectHeaderSubheader,
} from "@/components/projects/project-chrome";
import type { Project, ToolCall } from "@/types";

vi.mock("@/hooks/use-data", () => ({
  useProviders: () => ({ providers: [] }),
}));

vi.mock("@/hooks/use-dictation", () => ({
  useDictation: () => ({
    supported: false,
    active: false,
    recording: false,
    seconds: 0,
    interim: "",
    error: null,
    start: vi.fn(),
    stop: vi.fn(),
  }),
}));

const USER_ID = "user-privacy-test";

describe("Hidden Chats, Temporary Chats, P0 Keyboard Privacy, and Default-Collapsed Tools", () => {
  beforeEach(async () => {
    cleanup();
    await db.conversations.clear();
    await db.messages.clear();
    await db.tool_calls.clear();
    await db.chat_files.clear();
    await db.message_search_index.clear();
    useConversationStore.getState().reset();
    useChatStore.getState().clearMessages();
    useResearchStore.setState({ byTurn: {}, currentTurnId: null });
    useToolDisplayStore.getState().setMode("technical");
  });

  it("hides and unhides chats preserving original id, messages, attachments, and search isolation", async () => {
    const conv = await conversationService.create(USER_ID, "Secret Architecture Plan");
    const msg = await conversationService.addMessage(conv.id, USER_ID, {
      role: "user",
      content: "Keep this hidden token quartz987token",
    });
    await db.chat_files.put({
      id: "file_1",
      user_id: USER_ID,
      conversation_id: conv.id,
      message_id: msg.id,
      filename: "notes.txt",
      mime_type: "text/plain",
      size: 12,
      storage_path: "users/u/files/file_1/notes.txt",
      file_type: "text",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await indexConversationMessages(conv.id);

    // Before hiding: present in normal list & search
    expect((await conversationService.list(USER_ID)).map((c) => c.id)).toContain(conv.id);
    const beforeSearch = await searchChats("quartz987token", { scope: "all", userId: USER_ID });
    expect(beforeSearch.hits.some((r) => r.conversationId === conv.id)).toBe(true);

    // Hide chat
    await conversationService.hide(conv.id, true);

    // Excluded from normal list, search, and regular filters; present in listHidden with SAME id
    expect(await conversationService.list(USER_ID)).toEqual([]);
    const hiddenList = await conversationService.listHidden(USER_ID);
    expect(hiddenList.map((c) => c.id)).toEqual([conv.id]);
    expect(hiddenList[0]?.is_hidden).toBe(true);
    expect(filterNormalConversations(hiddenList)).toEqual([]);

    const duringHiddenSearch = await searchChats("quartz987token", { scope: "all", userId: USER_ID });
    expect(duringHiddenSearch.hits).toEqual([]);

    // Messages and attachments remain intact
    const messagesWhileHidden = await conversationService.getMessages(conv.id, USER_ID);
    expect(messagesWhileHidden).toHaveLength(1);
    expect(messagesWhileHidden[0]?.content).toContain("quartz987token");
    expect(await db.chat_files.where("conversation_id").equals(conv.id).count()).toBe(1);

    // Unhide returns it to regular history preserving original ID
    await conversationService.hide(conv.id, false);
    const normalAfterUnhide = await conversationService.list(USER_ID);
    expect(normalAfterUnhide.map((c) => c.id)).toEqual([conv.id]);
    expect(await conversationService.listHidden(USER_ID)).toEqual([]);
  });

  it("exposes Hidden Chats ONLY through the /hiddens route + its picker/buttons — NO hide-family slash commands", async () => {
    // (User directives stacked: 2026-12-22 removed the /hide slash command
    // — hiding happens via the "Hide a chat" picker on the hiddens page;
    // 2026-12-23 PRD §3 removed the /unhide command too — unhiding lives in
    // the /hiddens page's "Unhide" button and the in-chat privacy strip.)
    const hiddensPageSrc = readFileSync(
      join(process.cwd(), "src/app/[locale]/(dashboard)/hiddens/page.tsx"),
      "utf8",
    );
    const hiddenChatPageSrc = readFileSync(
      join(process.cwd(), "src/app/[locale]/(dashboard)/hiddens/[chatId]/page.tsx"),
      "utf8",
    );
    const slashSrc = readFileSync(
      join(process.cwd(), "src/components/chat/slash-commands.ts"),
      "utf8",
    );

    // The list route: private-keyboard search, open → /hiddens/<chatId>,
    // unhide + permanent delete, and the "Hide a chat" picker.
    expect(hiddensPageSrc).toContain("getPrivateKeyboardProps");
    expect(hiddensPageSrc).toContain("Search hidden conversations");
    expect(hiddensPageSrc).toContain("`/${locale}/hiddens/${conversation.id}`");
    expect(hiddensPageSrc).toContain("Unhide");
    expect(hiddensPageSrc).toContain("Permanently delete");

    // The chat route: selects the conversation in the shared store and
    // renders the normal workspace.
    expect(hiddenChatPageSrc).toContain("selectConversation");
    expect(hiddenChatPageSrc).toContain("<ChatWorkspace />");
    expect(hiddenChatPageSrc).toContain("router.replace(`/${locale}/hiddens`)");

    // The command surface: NO hide-family slash commands exist anymore —
    // both directions are deliberate UI actions (hiddens page picker /
    // Unhide button, in-chat privacy strip).
    expect(slashSrc).not.toContain('name: "hide"');
    expect(slashSrc).not.toContain('name: "unhide"');
    expect(slashSrc).not.toContain("ctx.hideChat?.()");
    expect(slashSrc).not.toContain("ctx.unhideChat?.()");
    const chatContainerSrc = readFileSync(
      join(process.cwd(), "src/components/chat/chat-container.tsx"),
      "utf8",
    );
    expect(chatContainerSrc).not.toMatch(/(?<![A-Za-z])hideChat/);
    expect(chatContainerSrc).not.toMatch(/(?<![A-Za-z])unhideChat/);
    expect(chatContainerSrc).toContain("handleUnhideCurrent");
  });

  it("saves a Temporary Chat to All Chats in place — full history intact, no duplicates, temp state cleared", async () => {
    startTemporaryChatSession();
    const tempConv = await conversationService.create(USER_ID, "Temporary chat", undefined, {
      isTemporary: true,
    });
    // A full conversation: user + assistant messages, a tool call + result,
    // an attachment record — all persisted under the SAME id.
    const userMsg = await conversationService.addMessage(tempConv.id, USER_ID, {
      role: "user",
      content: "Build me a landing page for a coffee shop",
    });
    await conversationService.addMessage(tempConv.id, "assistant", {
      role: "assistant",
      content: "Done — the landing page is ready.",
      toolCalls: [
        {
          id: "tc-save-1",
          name: "create_file",
          args: { path: "index.html", content: "<h1>Brew</h1>" },
          status: "success",
          result: "created index.html",
        },
      ],
    });
    await db.chat_files.add({
      id: "file-save-1",
      conversation_id: tempConv.id,
      user_id: USER_ID,
      name: "logo.png",
      mime_type: "image/png",
      size: 1234,
      storage_key: "local:logo.png",
      created_at: new Date().toISOString(),
    } as never);

    // Preconditions: invisible in the list, temp mode on.
    expect(await conversationService.list(USER_ID, { includeArchived: true })).toEqual([]);
    expect(useConversationStore.getState().isTemporaryMode).toBe(true);

    // SAVE → ALL CHATS.
    const saved = await conversationService.saveTemporaryToAllChats(tempConv.id);
    expect(saved).not.toBeNull();
    expect(saved?.is_temporary).toBeFalsy();
    // Same id — in place, no duplicate row.
    expect(saved?.id).toBe(tempConv.id);
    const rows = await db.conversations.where("user_id").equals(USER_ID).toArray();
    expect(rows.filter((r) => r.id === tempConv.id)).toHaveLength(1);

    // The full history is intact under the SAME conversation id.
    const msgs = await conversationService.getMessages(tempConv.id, USER_ID);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[0]?.content).toBe(userMsg.content);
    const files = await db.chat_files.where("conversation_id").equals(tempConv.id).toArray();
    expect(files.map((f) => f.name)).toEqual(["logo.png"]);

    // NOW openable from the regular list; the title was derived from the
    // first user message (not the generic "Temporary chat").
    const list = await conversationService.list(USER_ID, { includeArchived: true });
    expect(list.map((c) => c.id)).toEqual([tempConv.id]);
    expect(list[0]?.title).toContain("landing page");

    // Idempotent: saving again does not create a duplicate and succeeds.
    const again = await conversationService.saveTemporaryToAllChats(tempConv.id);
    expect(again?.id).toBe(tempConv.id);
    expect(await db.conversations.where("user_id").equals(USER_ID).count()).toBe(1);  });

  it("isolates Temporary Chats from regular history, Hidden Chats, search, and cleans up safely", async () => {
    startTemporaryChatSession();
    expect(useConversationStore.getState().isTemporaryMode).toBe(true);
    expect(useConversationStore.getState().currentConversationId).toBeNull();

    const tempConv = await conversationService.create(USER_ID, "Temporary chat", undefined, {
      isTemporary: true,
    });
    await conversationService.addMessage(tempConv.id, USER_ID, {
      role: "user",
      content: "ephemeral secret phrase temponly456token",
    });

    // Excluded from normal list, archived list, Hidden Chats, and global search
    expect(await conversationService.list(USER_ID, { includeArchived: true })).toEqual([]);
    expect(await conversationService.listHidden(USER_ID)).toEqual([]);
    expect(filterHiddenConversations([tempConv])).toEqual([]);
    const tempSearch = await searchChats("temponly456token", { scope: "all", userId: USER_ID });
    expect(tempSearch.hits).toEqual([]);

    // Active execution guard requires explicit confirmation when running
    expect(shouldProtectTemporaryDiscard(true)).toBe(true);
    expect(shouldProtectTemporaryDiscard(false)).toBe(false);

    // Cleanup orphaned temporary chats respects active executions
    const tempRunning = await conversationService.create(USER_ID, "Temporary chat", undefined, {
      isTemporary: true,
    });
    const purged = await conversationService.cleanupOrphanedTemporary(
      USER_ID,
      new Set([tempRunning.id]),
    );
    expect(purged).toBe(1);
    expect(await db.conversations.get(tempConv.id)).toBeUndefined();
    expect(await db.conversations.get(tempRunning.id)).toBeDefined();

    // Discarding deletes conversation + messages
    await conversationService.discardTemporary(tempRunning.id);
    expect(await db.conversations.get(tempRunning.id)).toBeUndefined();

    // Starting normal chat exits temporary mode cleanly
    startNewChatSession();
    expect(useConversationStore.getState().isTemporaryMode).toBe(false);
  });

  it("enforces P0 Keyboard Privacy for Hidden & Temporary Chats while preserving normal chats", () => {
    expect(isPrivateKeyboardChat({ isHidden: false, isTemporary: false })).toBe(false);
    expect(isPrivateKeyboardChat({ isHidden: true, isTemporary: false })).toBe(true);
    expect(isPrivateKeyboardChat({ isHidden: false, isTemporary: true })).toBe(true);
    expect(getPrivateKeyboardProps(false)).toEqual({});

    // Normal chat retains normal keyboard behavior (no private keyboard attributes)
    const { rerender } = render(<ChatInput onSend={vi.fn()} isConnected privateKeyboard={false} />);
    const normalTextarea = screen.getByRole("textbox");
    expect(normalTextarea.getAttribute("data-private-keyboard")).toBeNull();
    expect(normalTextarea.getAttribute("autocomplete")).toBeNull();

    // Hidden / Temporary chat enables full keyboard privacy attributes
    rerender(<ChatInput onSend={vi.fn()} isConnected privateKeyboard />);
    const privateTextarea = screen.getByRole("textbox");
    expect(privateTextarea.getAttribute("data-private-keyboard")).toBe("true");
    expect(privateTextarea.getAttribute("autocomplete")).toBe("off");
    expect(privateTextarea.getAttribute("autocorrect")).toBe("off");
    expect(privateTextarea.getAttribute("autocapitalize")).toBe("off");
    expect(privateTextarea.getAttribute("spellcheck")).toBe("false");
    expect(privateTextarea.getAttribute("aria-autocomplete")).toBe("none");
    expect(privateTextarea.getAttribute("data-lpignore")).toBe("true");
  });

  it("AUTO-ENLARGE → AUTO-COLLAPSE (user directive 2026-12-29): running cards mount OPEN, the settle folds them; manual toggles during the run are honored", () => {
    const webSearchRunning: ToolCall = {
      id: "tc_web_1",
      name: "web_search",
      args: { query: "latest onyx docs" },
      status: "running",
      startedAt: 1000,
    };

    // A card that first renders while RUNNING (the normal live case) is
    // ENLARGED — the user watches the live output without clicking.
    const { rerender } = render(<ToolCallCard toolCall={webSearchRunning} />);
    const trigger = screen.getAllByRole("button")[0]!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Settling (output done) AUTO-COLLAPSES back to the compact row.
    const webSearchCompleted: ToolCall = {
      ...webSearchRunning,
      status: "completed",
      endedAt: 2000,
      result: JSON.stringify({
        query: "latest onyx docs",
        results: [{ title: "Onyx Docs", url: "https://example.com", snippet: "Summary" }],
      }),
    };
    rerender(<ToolCallCard toolCall={webSearchCompleted} />);
    expect(screen.getAllByRole("button")[0]!.getAttribute("aria-expanded")).toBe("false");

    // Manual click expands, and second click collapses
    const getToggle = () => screen.getAllByRole("button")[0]!;
    fireEvent.click(getToggle());
    expect(getToggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(getToggle());
    expect(getToggle().getAttribute("aria-expanded")).toBe("false");

    // A manual toggle DURING the run is honored — the settle only folds
    // cards the auto-expand opened. (Reset the SHARED machine — the ids
    // are reused across sections and manual intent must never leak.)
    cleanup();
    useActivityExpansionStore.getState().resetExpansion();
    const { rerender: rerender2 } = render(<ToolCallCard toolCall={webSearchRunning} />);
    fireEvent.click(screen.getAllByRole("button")[0]!); // user closes mid-run
    rerender2(<ToolCallCard toolCall={webSearchCompleted} />);
    // The user's manual close is honored: the settle never forces the card
    // back open (and never re-folds what the user already folded).
    expect(screen.getAllByRole("button")[0]!.getAttribute("aria-expanded")).toBe("false");

    // Other tools follow the same contract: running = open at mount,
    // settled = collapsed (image/video search, run_terminal).
    useActivityExpansionStore.getState().resetExpansion();
    for (const tool of [
      { id: "tc_img", name: "image_search", args: { query: "cats" }, status: "completed" as const, result: "{}" },
      { id: "tc_vid", name: "video_search", args: { query: "demo" }, status: "completed" as const, result: "{}" },
      { id: "tc_term", name: "run_terminal", args: { command: "ls" }, status: "running" as const },
    ]) {
      cleanup();
      render(<ToolCallCard toolCall={tool} />);
      expect(screen.getAllByRole("button")[0]!.getAttribute("aria-expanded")).toBe(
        tool.status === "running" ? "true" : "false",
      );
    }

    // Simple mode follows the SAME contract for settled web_search.
    cleanup();
    useToolDisplayStore.getState().setMode("simple");
    render(<ToolCallCard toolCall={webSearchCompleted} />);
    expect(screen.getAllByRole("button")[0]!.getAttribute("aria-expanded")).toBe("false");
  });

  it("moves an existing conversation into a project and back to general chats while blocking temporary chats", async () => {
    await db.projects.clear();
    const project = await createProject({
      user_id: USER_ID,
      name: "Launch Plan",
      goal: "Ship release notes safely",
    });
    const conv = await conversationService.create(USER_ID, "Release Readiness");
    await conversationService.addMessage(conv.id, USER_ID, {
      role: "user",
      content: "Check rollout metrics",
    });
    await indexConversationMessages(conv.id);

    const movedTo = await conversationService.moveToProject(conv.id, project.id);
    expect(movedTo?.previousProjectId).toBeNull();
    expect(movedTo?.conversation.project_id).toBe(project.id);
    expect((await db.conversations.get(conv.id))?.project_id).toBe(project.id);
    const indexRowsAfterMove = await db.message_search_index
      .where("conversation_id")
      .equals(conv.id)
      .toArray();
    expect(indexRowsAfterMove.every((r) => r.project_id === project.id)).toBe(true);

    const movedBack = await conversationService.moveToProject(conv.id, null);
    expect(movedBack?.previousProjectId).toBe(project.id);
    expect(movedBack?.conversation.project_id ?? null).toBeNull();

    const tempConv = await conversationService.create(USER_ID, "Temp", undefined, {
      isTemporary: true,
    });
    expect(await conversationService.moveToProject(tempConv.id, project.id)).toBeNull();
  });

  it("renders AutoFadingPrivacyNotice as a spaced borderless strip that fades out automatically AND recalls on hover", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <AutoFadingPrivacyNotice privacyMode="hidden" onUnhideChat={vi.fn()} fadeDelayMs={3200} />,
      );
      const notice = screen.getByTestId("privacy-auto-notice");
      // The visual strip is the inner element now (the wrapper carries the
      // hover/focus recall handlers + the faded ghost affordance).
      const strip = notice.firstElementChild as HTMLElement;
      expect(notice.getAttribute("data-faded")).toBe("false");
      expect(notice.textContent).toContain("Hidden Chat · Kept out of regular history");
      expect(strip.className).not.toContain("rounded-");
      expect(strip.className).toContain("border-b");

      act(() => {
        vi.advanceTimersByTime(3250);
      });
      expect(notice.getAttribute("data-faded")).toBe("true");
      expect(strip.getAttribute("aria-hidden")).toBe("true");

      // RECALL: once faded, hovering the notice region reveals it again —
      // the Unhide/Exit buttons were previously unreachable after the fade
      // (the reported complaint).
      act(() => {
        fireEvent.mouseEnter(notice);
      });
      expect(notice.getAttribute("data-faded")).toBe("false");
      expect(strip.getAttribute("aria-hidden")).toBe("false");
      // While revealed, the timer is paused — it does not fade under the
      // cursor. Leaving re-arms a (short) fade.
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(notice.getAttribute("data-faded")).toBe("false");
      act(() => {
        fireEvent.mouseLeave(notice);
        vi.advanceTimersByTime(2_000);
      });
      expect(notice.getAttribute("data-faded")).toBe("true");

      rerender(
        <AutoFadingPrivacyNotice
          key="temp"
          privacyMode="temporary"
          onCloseTemporaryChat={vi.fn()}
          fadeDelayMs={3200}
        />,
      );
      const tempNotice = screen.getByTestId("privacy-auto-notice");
      expect(tempNotice.textContent).toContain("Temporary Chat · Not saved to history");
      expect(tempNotice.getAttribute("data-faded")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("integrates project subheader & actions inside chat header without direct Hidden Chats button in sidebar or mobile KB overlaps", () => {
    const sampleProject: Project = {
      id: "proj_hdr_1",
      user_id: USER_ID,
      name: "Onyx Research",
      description: null,
      goal: "Verify header layout",
      instructions: "",
      instructions_history: [],
      icon: "folder",
      accent_color: "#D97757",
      memory_settings: {
        enabled: true,
        cross_chat_retrieval: true,
        automatic_updates: true,
        context_budget_chars: 4000,
      },
      model_preferences: { preferred_model: null },
      resources: [],
      is_archived: false,
      pinned: false,
      sort_order: 0,
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    render(
      <div>
        <ProjectHeaderBackButton />
        <ProjectHeaderSubheader project={sampleProject} projectActive />
        <ProjectHeaderActions project={sampleProject} />
      </div>,
    );
    expect(screen.getByText("Onyx Research")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to general chats" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Onyx Research chat history" })).toBeTruthy();

    const sidebarSrc = readFileSync(
      join(process.cwd(), "src/components/chat/conversation-sidebar.tsx"),
      "utf8",
    );
    const cmdPaletteSrc = readFileSync(
      join(process.cwd(), "src/components/layout/command-palette.tsx"),
      "utf8",
    );
    const agentSettingsSrc = readFileSync(
      join(process.cwd(), "src/components/settings/section-agent-settings.tsx"),
      "utf8",
    );
    const workspaceSrc = readFileSync(
      join(process.cwd(), "src/components/chat/chat-workspace.tsx"),
      "utf8",
    );
    // (The Knowledge Base panel — kb-panel.tsx — was removed entirely in the
    // persistence rework, 3ec950f "Knowledge Base removed"; its mobile
    // layout pins went with it.)

    // DESIGN CHANGE (2026-12-17): hidden chats live BEHIND THE /hiddens
    // ROUTE — the sidebar carries NO hidden-chats control at all (no eye
    // button, no "Hide Chat" menu item), and the palette/settings entries
    // navigate to the route.
    expect(sidebarSrc).not.toContain(">Hidden Chats<");
    expect(sidebarSrc).not.toContain('title="Hidden chats"');
    expect(sidebarSrc).not.toContain('"Hide Chat"');
    expect(sidebarSrc).not.toContain("OPEN_HIDDEN_CHATS_EVENT");
    expect(sidebarSrc).toContain("Move to project");
    expect(cmdPaletteSrc).toContain("Open hidden chats");
    expect(cmdPaletteSrc).toContain("ROUTES.HIDDENS");
    expect(agentSettingsSrc).toContain("Manage Hidden Chats");
    expect(agentSettingsSrc).toContain("ROUTES.HIDDENS");
    expect(workspaceSrc).toContain("<ProjectHeaderSubheader");
    expect(workspaceSrc).not.toContain("<ProjectChrome");
  });

  it("chat sidebar: true HIDE state (distinct from rail collapse), persisted, with header + Ctrl/Cmd+B wiring", async () => {
    const { useChatSidebarStore } = await import("@/stores/chat-sidebar-store");
    act(() => {
      useChatSidebarStore.getState().hide();
    });
    expect(useChatSidebarStore.getState().hidden).toBe(true);
    // HIDE is orthogonal to the icon-rail collapse.
    expect(useChatSidebarStore.getState().collapsed).toBe(false);
    act(() => {
      useChatSidebarStore.getState().toggleCollapsed();
    });
    expect(useChatSidebarStore.getState().collapsed).toBe(true);
    expect(useChatSidebarStore.getState().hidden).toBe(true);
    act(() => {
      useChatSidebarStore.getState().show();
    });
    expect(useChatSidebarStore.getState().hidden).toBe(false);
    expect(useChatSidebarStore.getState().collapsed).toBe(true); // untouched by show

    // Persisted geometry only — the mobile sheet's isOpen is ephemeral.
    const persisted = JSON.parse(window.localStorage.getItem("chat-sidebar-storage") ?? "{}");
    expect(persisted.state).toMatchObject({ collapsed: true, hidden: false });
    expect(persisted.state).not.toHaveProperty("isOpen");

    // Reset for other tests.
    act(() => {
      useChatSidebarStore.getState().expand();
      useChatSidebarStore.getState().show();
    });

    // Wiring: the sidebar carries the full-hide control + zero-width hidden
    // state; the workspace carries the Ctrl/Cmd+B shortcut and the
    // header show button.
    const sidebarSrc = readFileSync(
      join(process.cwd(), "src/components/chat/conversation-sidebar.tsx"),
      "utf8",
    );
    const workspaceSrc = readFileSync(
      join(process.cwd(), "src/components/chat/chat-workspace.tsx"),
      "utf8",
    );
    expect(sidebarSrc).toContain('aria-label="Hide conversations sidebar"');
    expect(sidebarSrc).toContain("data-hidden={isHidden}");
    expect(sidebarSrc).toContain("PanelLeftClose");
    expect(workspaceSrc).toContain('e.key.toLowerCase() === "b"');
    expect(workspaceSrc).toContain('aria-label="Show conversations sidebar"');
  });
});
