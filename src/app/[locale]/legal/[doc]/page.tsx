import { notFound } from "next/navigation";

/**
 * LEGAL PAGES (pre-launch security audit 12.1) — the register form and the
 * cookie banner link to /legal/terms, /legal/privacy and /legal/cookies;
 * these pages are the target of those links. Static, no data access.
 */

interface LegalDoc {
  title: string;
  updated: string;
  sections: Array<{ heading: string; body: string[] }>;
}

const DOCS: Record<string, LegalDoc> = {
  terms: {
    title: "Terms of Service",
    updated: "December 2026",
    sections: [
      {
        heading: "1. What this app is",
        body: [
          "This application is a local-first AI assistant workspace. Your conversations, settings and uploaded files are stored primarily in YOUR browser (IndexedDB and the browser's private filesystem), on your device. Cloud sync, when you enable it, stores an encrypted snapshot of your conversations on our server under a per-install token so that only your own devices can read it back.",
          "The AI features run either with provider accounts you connect yourself (your keys, your billing) or with server-provided models, in isolated cloud sandboxes that are destroyed after use.",
        ],
      },
      {
        heading: "2. Your responsibilities",
        body: [
          "You are responsible for the API keys you connect and for keeping your device unlock passphrase secret. Do not use the app to break the law, to attack systems you do not own, or to generate content that harms others. Automated abuse of the service (scraping, key sharing, denial of service) is prohibited and rate-limited.",
          "The AI can make mistakes. Verify important outputs — especially code, commands and factual claims — before you rely on them.",
        ],
      },
      {
        heading: "3. Service limits and changes",
        body: [
          "We may change or discontinue features. Server-backed features (cloud sync, server-held model keys) may be capped or rate-limited per user or per IP. We aim to keep the local-first core functional without any server.",
        ],
      },
      {
        heading: "4. Liability",
        body: [
          "The service is provided \"as is\" without warranties. To the maximum extent permitted by law, we are not liable for indirect or consequential damages, lost data or lost profits arising from use of the app.",
        ],
      },
      {
        heading: "5. Deleting your data",
        body: [
          "You can delete individual conversations at any time. Account deletion (Settings → Account) wipes every local table, your browser filesystem data and your storage artifacts. Cloud-synced snapshots are removed with the conversations they mirror.",
        ],
      },
    ],
  },
  privacy: {
    title: "Privacy Policy",
    updated: "December 2026",
    sections: [
      {
        heading: "What stays on your device",
        body: [
          "Conversations, messages, tool results, uploaded files, API keys (encrypted with your passphrase via AES-GCM) and settings live in your browser's storage on your device. They are not sent to our server unless a feature explicitly needs it.",
        ],
      },
      {
        heading: "What we process on the server",
        body: [
          "AI turns you send are relayed to the model provider you chose (or the server-provided one) to be answered, and executed in a temporary cloud sandbox. Cloud sync, if enabled, stores your conversation snapshots server-side under a random per-install token; the token never leaves your device, and rows are namespaced so only your devices can read them.",
          "Server logs contain error summaries and rate-limit counters — not message content or credentials.",
        ],
      },
      {
        heading: "Third parties",
        body: [
          "Model providers (e.g. OpenAI-compatible endpoints you configure), E2B (cloud sandbox execution), and any integrations you connect (e.g. Composio) receive only the data needed to perform your request. We do not sell data. There are no advertising or analytics trackers in this app.",
        ],
      },
      {
        heading: "Your choices",
        body: [
          "You can clear or delete your data at any time (Settings → Account → Delete account; /clear in chat). Disconnecting a provider removes its stored key. You can keep cloud sync off entirely — the app is fully usable local-first.",
        ],
      },
    ],
  },
  cookies: {
    title: "Cookie Notice",
    updated: "December 2026",
    sections: [
      {
        heading: "The few cookies we use",
        body: [
          "Session preference (functional): remembers your interface choices locally.",
          "OAuth state (strictly necessary, HttpOnly, 10-minute lifetime): only during a Pollinations account connect, to protect the login against CSRF — deleted right after.",
          "No analytics, advertising or tracking cookies are set by this app. Local storage on your device holds your data and preferences; clearing site data in your browser removes everything.",
        ],
      },
    ],
  },
};

export function generateStaticParams(): Array<{ doc: string }> {
  return Object.keys(DOCS).map((doc) => ({ doc }));
}

export default async function LegalPage({
  params,
}: {
  params: Promise<{ doc: string }>;
}) {
  const { doc } = await params;
  const content = DOCS[doc];
  if (!content) notFound();
  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <h1 className="text-3xl font-bold tracking-tight">{content.title}</h1>
      <p className="mt-2 text-sm text-neutral-500">Last updated: {content.updated}</p>
      <div className="mt-8 space-y-8">
        {content.sections.map((section) => (
          <section key={section.heading}>
            <h2 className="text-lg font-semibold">{section.heading}</h2>
            {section.body.map((paragraph, i) => (
              <p key={i} className="mt-3 leading-relaxed text-neutral-700 dark:text-neutral-300">
                {paragraph}
              </p>
            ))}
          </section>
        ))}
      </div>
    </main>
  );
}
