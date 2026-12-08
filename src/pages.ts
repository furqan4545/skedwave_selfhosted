import type { Env } from "./types";

/**
 * Small server-rendered pages (sign in, legal pages, errors) and the design tokens the
 * dashboard shares. Everything interpolated is escaped.
 */

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Tokens and base styles. Light and dark follow the system; there is no in-app switch. */
export const BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f2f2f7; --card: #ffffff; --raised: #ffffff;
  /* Text colours keep 4.5:1 or more on every tinted surface they sit on (checked against the composited tints). */
  --label: #1d1d1f; --secondary: #5c5c61;
  --accent: #0a66c2; --on-accent: #ffffff; --accent-soft: rgba(10, 102, 194, 0.1);
  --ok: #157233; --warn: #845700; --bad: #b3261e;
  --ok-soft: rgba(21, 114, 51, 0.1); --warn-soft: rgba(132, 87, 0, 0.12); --bad-soft: rgba(179, 38, 30, 0.1);
  --field-border: #8a8a8e; --separator: rgba(60, 60, 67, 0.16); --fill: rgba(120, 120, 128, 0.12);
  --bubble-them: #e9e9eb; --bubble-me: #0a66c2; --on-bubble-me: #ffffff;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 4px 16px rgba(0, 0, 0, 0.06);
  --shadow-sheet: 0 12px 48px rgba(0, 0, 0, 0.22);
  --radius: 0.875rem; --radius-sm: 0.625rem;
  --ease-out: cubic-bezier(0.32, 0.72, 0, 1);
  --font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #000000; --card: #1c1c1e; --raised: #2c2c2e;
    --label: #f5f5f7; --secondary: #a1a1a6;
    --accent: #4ea1ff; --on-accent: #0b0b0c; --accent-soft: rgba(78, 161, 255, 0.16);
    --ok: #3fb950; --warn: #e3b341; --bad: #ff8a80;
    --ok-soft: rgba(63, 185, 80, 0.16); --warn-soft: rgba(227, 179, 65, 0.16); --bad-soft: rgba(255, 107, 97, 0.16);
    --field-border: #76767a; --separator: rgba(84, 84, 88, 0.6); --fill: rgba(120, 120, 128, 0.24);
    --bubble-them: #26252a; --bubble-me: #2563eb; --on-bubble-me: #ffffff;
    --shadow: 0 0 0 1px rgba(255, 255, 255, 0.06);
    --shadow-sheet: 0 0 0 1px rgba(255, 255, 255, 0.08), 0 16px 56px rgba(0, 0, 0, 0.6);
  }
}
@media (prefers-contrast: more) {
  :root { --secondary: #3a3a3c; --field-border: #1d1d1f; --separator: rgba(60, 60, 67, 0.5); --ok: #0f5c2a; --warn: #6b4600; --bad: #9c1c16; --accent: #00509e; }
  @media (prefers-color-scheme: dark) { :root { --secondary: #d1d1d6; --field-border: #f5f5f7; --separator: rgba(235, 235, 245, 0.5); --ok: #5fd46f; --warn: #f0c45a; --bad: #ffa198; --accent: #7cb9ff; } }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--label); font: 1rem/1.5 var(--font); -webkit-font-smoothing: antialiased; }
h1, h2, h3 { margin: 0; line-height: 1.2; }
h1 { font-size: 1.75rem; font-weight: 700; letter-spacing: -0.02em; }
h2 { font-size: 1.25rem; font-weight: 650; letter-spacing: -0.01em; }
h3 { font-size: 1.0625rem; font-weight: 600; }
p { margin: 0; }
a { color: var(--accent); text-underline-offset: 0.15em; }
.muted { color: var(--secondary); }
.small { font-size: 0.875rem; }
.card { background: var(--card); border-radius: var(--radius); box-shadow: var(--shadow); }
label { display: block; font-weight: 600; font-size: 0.9375rem; margin-bottom: 0.375rem; }
input[type=text], input[type=password], input[type=url], input[type=search], textarea, select {
  width: 100%; min-height: 2.75rem; padding: 0.625rem 0.75rem; font: inherit; color: var(--label);
  background: var(--card); border: 1px solid var(--field-border); border-radius: var(--radius-sm);
}
textarea { min-height: 5.5rem; resize: vertical; line-height: 1.45; }
input::placeholder, textarea::placeholder { color: var(--secondary); opacity: 1; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
input:focus-visible, textarea:focus-visible, select:focus-visible { outline-offset: 0; border-color: var(--accent); }
[aria-invalid=true] { border-color: var(--bad) !important; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 0.375rem;
  min-height: 2.75rem; min-width: 2.75rem; padding: 0 1.125rem; border: 0; border-radius: 999px;
  font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; white-space: nowrap;
  background: var(--fill); color: var(--label);
  transition: transform 100ms ease-out, background-color 150ms ease-out, opacity 150ms ease-out;
  -webkit-tap-highlight-color: transparent; touch-action: manipulation;
}
.btn:active { transform: scale(0.97); }
.btn.primary { background: var(--accent); color: var(--on-accent); }
.btn.danger { background: var(--bad-soft); color: var(--bad); }
.btn.plain { background: transparent; color: var(--accent); padding: 0 0.75rem; }
.btn[disabled], .btn[aria-busy=true] { opacity: 0.55; cursor: default; transform: none; }
.error-text { color: var(--bad); font-size: 0.875rem; margin-top: 0.375rem; }
.visually-hidden { position: absolute !important; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .btn, .btn:active { transform: none; transition-property: background-color, opacity; }
}
`;

function shell(n: string, title: string, body: string, extraCss = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style nonce="${n}">${BASE_CSS}
.page { min-height: 100dvh; display: grid; place-items: center; padding: 1.5rem; }
.panel { width: 100%; max-width: 26rem; padding: 2rem 1.75rem; }
.panel h1 { margin-bottom: 0.5rem; }
.panel p + p, .panel ul { margin-top: 0.75rem; }
.prose { max-width: 42rem; margin: 0 auto; padding: 3rem 1.5rem 4rem; }
.prose h1 { margin-bottom: 1rem; } .prose h2 { margin: 2rem 0 0.5rem; } .prose p, .prose ul { margin-top: 0.75rem; }
.prose li + li { margin-top: 0.375rem; }
code { font: 0.875rem/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--fill); padding: 0.125rem 0.375rem; border-radius: 0.375rem; }
${extraCss}</style>
</head>
<body>${body}</body>
</html>`;
}

export function loginPage(n: string, error?: string): string {
  return shell(
    n,
    "Sign in · Skedwave",
    `<main class="page">
  <form class="card panel" method="post" action="/login" novalidate>
    <h1>Skedwave</h1>
    <p class="muted">Sign in to manage your Instagram automations.</p>
    <div class="field">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus
        ${error ? `aria-invalid="true" aria-describedby="password-error"` : ""}>
      ${error ? `<p class="error-text" id="password-error" role="alert">${esc(error)}</p>` : ""}
    </div>
    <button class="btn primary" type="submit">Sign in</button>
  </form>
</main>`,
    `.field { margin: 1.5rem 0 1.25rem; } form .btn { width: 100%; }`,
  );
}

export function messagePage(n: string, title: string, text: string, list: string[] = []): string {
  return shell(
    n,
    `${title} · Skedwave`,
    `<main class="page"><div class="card panel">
  <h1>${esc(title)}</h1>
  <p class="muted">${esc(text)}</p>
  ${list.length ? `<ul>${list.map((x) => `<li><code>${esc(x)}</code></li>`).join("")}</ul>` : ""}
</div></main>`,
  );
}

const owner = (env: Env) => esc(env.OWNER_NAME || "The operator of this service");
const contact = (env: Env) =>
  env.CONTACT_EMAIL ? `<a href="mailto:${esc(env.CONTACT_EMAIL)}">${esc(env.CONTACT_EMAIL)}</a>` : "the contact listed on the Instagram profile";

/** Meta requires a privacy policy URL before an app can go live. */
export function privacyPage(n: string, env: Env): string {
  return shell(
    n,
    "Privacy policy",
    `<main class="prose">
<h1>Privacy policy</h1>
<p>${owner(env)} uses this service to answer comments on its own Instagram posts with a direct message.</p>
<h2>What we receive</h2>
<p>When you comment on one of our posts or tap a button in a message we sent, Instagram tells this service your Instagram-scoped ID, your username, the text of your comment and which post it was on. If a message we send you has a follow-up, its link is your own: when you open it, we note that you opened it and when.</p>
<h2>What we do with it</h2>
<ul>
<li>Check whether the comment asked for something, such as a link, and if so send you one direct message with it.</li>
<li>Remember that we already answered, so you don't get the same message twice.</li>
<li>Count how many messages were sent and links opened, without tracking you across other sites.</li>
<li>If the message has a follow-up, send you one more message the first time you open its link, within a day of your tap.</li>
<li>Like your comment, if the account chose to.</li>
</ul>
<p>We don't sell this information, share it with anyone else or use it for advertising.</p>
<h2>How long we keep it</h2>
<p>Comment records are deleted automatically after 90 days, button taps and opened follow-up links after 30 days, links you never opened after about a day, and send logs after 2 days. So that you never get the same message twice, we keep a short list of which messages you've already been sent, holding only your Instagram-scoped ID, until you ask us to delete it.</p>
<h2>Your choices</h2>
<p>You can ask us to delete your information at any time. See <a href="/data-deletion">data deletion</a>, or contact ${contact(env)}.</p>
</main>`,
  );
}

/** Meta requires a data deletion URL (or callback) before an app can go live. */
export function deletionPage(n: string, env: Env): string {
  return shell(
    n,
    "Data deletion",
    `<main class="prose">
<h1>Delete your data</h1>
<p>To have everything this service stored about you deleted, send your Instagram username to ${contact(env)} with the subject “Delete my data”.</p>
<p>We delete it within 30 days and reply to confirm. Comment and tap records are also deleted automatically within 90 days. The list of messages you've already been sent, which holds only your Instagram-scoped ID, is kept until you ask.</p>
</main>`,
  );
}
