# Comment DM

Self-hosted Instagram comment-to-DM automation on Cloudflare Workers. It is a small, free replacement for the ManyChat feature where someone comments a word on your post and gets a DM with a link.

- Someone comments a keyword (say `LINK`) on your post or Reel. They get a DM with your message and a link button, sent as a Meta *private reply*.
- Optionally, it also replies under the comment ("Sent! Check your DMs"). The reply is picked at random from the variants you write, and there's an hourly and a daily cap.
- **Ask first** mode sends a DM with a button first. When the person taps it, the link arrives.
- Each person gets the link once, link opens are counted, and a live webhook log makes setup easy to check.
- It slows down or pauses on its own when Meta says so.
- It runs on Cloudflare's free plan, and your access token stays in your own Cloudflare account, encrypted.

v1 is for one owner (you) with one or more Instagram accounts. It is built so it can become multi-tenant later, where other people connect their own accounts. See [Roadmap](#roadmap-multi-tenant).

---

## Setup

You need:
- a Cloudflare account (free) and Node.js 20 or newer;
- an Instagram **professional** account (Business or Creator) linked to a **Facebook Page**;
- a Meta **business portfolio** (business.facebook.com) that owns the Page and the Instagram account.

Plan on about 30 minutes.

### 1. Deploy the Worker

```bash
npm install
npx wrangler login
```

Set the four secrets. Wrangler prompts for each value.

```bash
npx wrangler secret put ADMIN_PASSWORD      # your dashboard password, 16+ characters
npx wrangler secret put ENCRYPTION_KEY      # paste the output of: openssl rand -base64 32
npx wrangler secret put META_VERIFY_TOKEN   # any long random string; you'll paste it into Meta too
npx wrangler secret put META_APP_SECRET     # from your Meta app, step 3
```

Then deploy:

```bash
npm run deploy
```

Write down the URL it prints, for example `https://comment-dm.yourname.workers.dev`. The steps below call it `WORKER`.

Optional settings in `wrangler.jsonc` → `vars`:

| Name | What it does |
| --- | --- |
| `OWNER_NAME`, `CONTACT_EMAIL` | Shown on the privacy and data deletion pages Meta requires. |
| `DM_PER_HOUR` | DMs per hour per account. Default 150. |
| `PUBLIC_REPLIES_PER_HOUR`, `PUBLIC_REPLIES_PER_DAY` | Public reply caps. Defaults 15 and 100. Public replies are what get accounts flagged, so keep these low. |
| `GRAPH_VERSION` | Meta Graph API version. Default `v27.0`. |

Recommended: once you have your Meta app (step 3), save its App ID with `npx wrangler secret put META_APP_ID`. It lets the daily check see whether another tool (like ManyChat) is also subscribed to your account.

### 2. Prepare the Instagram account

In the Instagram app, turn on **Settings → Messages and story replies → Message controls → Connected tools → Allow access to messages**. Without it, Meta refuses every DM.

### 3. Create the Meta app

1. At developers.facebook.com, create an app with the **Manage messaging & content on Instagram** use case (Instagram API with Facebook Login). Make the business portfolio that owns your Page its owner.
2. Under **App settings → Basic**:
   - set **Privacy policy URL** to `WORKER/privacy`;
   - set **User data deletion URL** to `WORKER/data-deletion`;
   - copy the **App secret** into the `META_APP_SECRET` secret, and the **App ID** into the `META_APP_ID` secret (recommended).
3. Under **Webhooks**, choose the **Instagram** object:
   - set the callback URL to `WORKER/webhook`;
   - set the verify token to the same value as `META_VERIFY_TOKEN`;
   - select **Verify and save**, then subscribe to `comments`, `messages` and `messaging_postbacks`.
4. Under **Use cases → Customize → Permissions and features**, select **Add** on `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`, `pages_show_list`, `pages_read_engagement` and `business_management`. A new app starts with none of them added.
5. Publish the app (switch it to **Live**). Webhooks for comments from people who have no role on your app only arrive for a live app.

### 4. Make a token that never expires

In **business.facebook.com → Settings → Users → System users**:

1. Add a system user with the Admin role.
2. **Assign assets**: your app (full control), your Facebook Page (full control) and your Instagram account (full control).
3. **Generate token** for your app. Set the expiry to **Never** and pick these permissions:
   `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`, `pages_show_list`, `pages_manage_metadata`, `pages_read_engagement`, `business_management`.

Copy the token. It starts with `EAA`.

**If Add is greyed out under System users** (common when the app and the Instagram account sit in different business portfolios), make the token from the app instead. Go to **Use cases → Customize → API setup with Unified login**:

1. In step 1, select **Create new configuration** and keep the template: a system-user token that never expires.
2. In step 2, select **Add account**, pick the **Instagram Tester** role and enter your Instagram username. Accept the invite at instagram.com → **Settings → Apps and websites → Tester Invites**.
3. Back in step 2, select **Generate token**. In the Meta window that opens, continue with Facebook, switch **Business portfolio** to the one that holds your Instagram account, tick the account, and continue. Copy the token it shows.

### 5. Connect and create an automation

1. Open `WORKER/admin` and sign in with `ADMIN_PASSWORD`.
2. Paste the token and select **Connect account**. The app finds your Instagram account and its Page, and turns webhooks on for both.
3. Select **New automation**, then:
   - pick a post or choose any post (carousels work too: a comment on any slide counts);
   - add keywords;
   - write the DM and the link (type `{link}` in the message to show the link in the text too, for people on instagram.com);
   - optionally, add public replies.
   The preview shows what people will see.

### 6. Smoke test

Do this before you switch ManyChat off.

1. From a **different** Instagram account, comment your keyword on the post. Comments from your own account are always ignored.
2. In the dashboard, open **Setup → Recent webhooks**. The comment should appear within a few seconds. (Comments that match nothing show there for a while, but are only saved while the dashboard is open, so keep it open while you test. If the words match an automation pinned to another post, it says so.)
3. **Activity** should show it as **Sent**, and the other account should have the DM.

If nothing shows up in Recent webhooks:
- check that the app is **Live** and that the webhook fields are subscribed (step 3);
- open **Setup** and select **Check now**. It checks the token and turns webhooks on again if needed;
- if your own test comments arrive but comments from other accounts don't, Meta wants **Advanced Access** for `instagram_manage_comments` and `instagram_manage_messages`. Request it under **App Review → Permissions and features**.

When it works, turn off the matching ManyChat automation (or disconnect ManyChat), so people don't get two DMs. Setup warns you when another tool is still subscribed to the account (this needs `META_APP_ID`).

---

## Things Meta decides

- **One private reply per comment, within 7 days.** A comment that arrives while sending is paused still gets its DM later, as long as the 7 days haven't passed.
- **Ask first:** the link after the tap must go out within 24 hours of the tap. It is normally sent within seconds.
- **Buttons:** Meta doesn't officially document button templates for Instagram, though they work today. If Meta refuses the button, the DM goes out as plain text with the link, and Activity says so. If the hourly limit has no room for the plain text just then, it goes out first when there is room, without trying the button again. Buttons don't show on instagram.com, only in the app. If your audience uses the web, type `{link}` in the message: it becomes the link (the counted one, when link opens are counted). With **Ask first**, people on instagram.com can't tap the button, so they can't ask for the link.
- **Rate limits:** when Meta says slow down, sending pauses for 15 minutes, doubling up to 4 hours, then picks up again. A spam block or account restriction (error 368, or subcodes such as 2207051) pauses everything for 24 hours, public replies included; connecting a new token during it doesn't end it early. If Instagram refuses several new conversations in a row, sending pauses for 30 minutes. A dead token pauses sending until you connect again. A person who can't be messaged (error 551) only fails their own DM.
- **Unclear answers:** when Meta times out or answers with a server error, the DM may or may not have arrived. It is retried after 1, 5 and 15 minutes; Meta refuses a second private reply to the same comment, so a retry can't send it twice. Meanwhile, that person's other comments on the same automation wait, so "once per person" holds. If you retry a comment that failed this way, the first try still counts: when Meta then refuses a second reply, it is marked **Probably sent**.
- **Which route DMs take:** with a linked Facebook Page, DMs are tried through the Page with its Page token first. If Meta refuses that route for permissions, the app switches to sending through the Instagram account with your system user token, and remembers that. A refused Page route never counts towards the permission pause: only the account route's own answer does. Setup shows which route is in use. This switch hasn't been tried against a live account yet, so check Activity after your first real comment.
- **Once per person** is permanent: the app keeps a small list of who got each automation's link, even after activity older than 90 days is cleared. If someone's first DM failed, a later comment from them still gets one.
- **Carousels and unknown posts:** if a comment's webhook names no post, or a post id the app doesn't know, and a pinned automation would match its words, the app asks Meta which post the comment is on (at most 3 times per webhook, each unknown id only once). An automation pinned to that post wins over one for any post. If Meta can't be asked right then, the app answers the webhook with an error, so Meta sends it again later.

## What it costs

Nothing, on Cloudflare's free plan, for normal creator volume. The free plan includes 100,000 Worker requests, 100,000 Durable Object requests, 100,000 SQLite rows written and 5 million rows read per day, shared by all your accounts.

Measured in the tests (`free plan budget`), counting every row from the webhook to the cleanup 90 days later:
- a comment answered with a DM and a public reply writes **25 rows**, so about 4,000 answered comments a day fit;
- an **Ask first** comment plus the tap that follows writes **37 rows**, so about 2,700 a day;
- a comment that matches nothing writes **nothing** (it is only saved while the dashboard is open);
- sending a DM reads about **17 rows**, even with 2,000 other comments waiting.

Each webhook is 1 Worker request plus 1 to 2 Durable Object requests.

A few things keep the free limits safe during a viral spike:
- a long queue waits for its sending time instead of waking the account object for every new comment;
- the hourly DM count is kept in memory and recounted at most once a minute, so a burst doesn't read the send log on every comment;
- the dashboard counts at most 100 waiting items;
- each send run stays under the free plan's 50 outbound calls.

The dashboard polls every 15 seconds, but only while it is open and visible.

---

## Local development

```bash
cp .dev.vars.example .dev.vars   # then fill it in
npm run dev                      # http://localhost:8787
npm test                         # unit and end-to-end tests in the Workers runtime
npm run check                    # typecheck + tests + deploy dry run
```

The tests run against real Durable Objects in `workerd`, with Meta's API faked (see `test/helpers.ts`). For a local preview without a real Meta account, point `GRAPH_BASE_OVERRIDE` in `.dev.vars` at a fake Graph server.

## How it works

```
Instagram ──webhook──▶ Worker /webhook ──verify signature──▶ DirectoryDO (which account?)
                                                         └──▶ AccountDO.ingest  (stored, deduped, then 200 OK)
                                                                  │ alarm
                                                                  ▼
                                                          paced send queue ──▶ Graph API: private reply, public reply
Dashboard /admin ──session──▶ Worker /api ──▶ AccountDO (automations, activity, health)
Cron every 5 min ──▶ AccountDO.tick (recover interrupted sends; daily token and webhook check)
```

- **`src/account.ts`**: one SQLite Durable Object per Instagram account. It is single-threaded and strongly consistent, so a comment can't be sent twice and the hourly budget can't be overrun.
  - A comment is stored before the webhook is acknowledged, and Meta's retries are deduplicated by comment id.
  - The object's alarm sends in due order inside the hourly budget, and stops each run before the free plan's 50 outbound calls.
- **`src/directory.ts`**: the list of connected accounts and their owners, plus the sign-in throttle.
- **`src/graph.ts`**: the Meta Graph client. It sorts every error into what to do next: wait, stop, retry, or give up.
- **`src/admin.html`**: the dashboard, one file of plain HTML, CSS and JavaScript with no build step. It follows Apple's Human Interface Guidelines for accessibility, color, type and motion.

**Security:**
- Access tokens are encrypted with AES-GCM, using a key derived from `ENCRYPTION_KEY`.
- Every webhook's HMAC signature is checked against the raw body.
- The session cookie is HttpOnly, Secure and SameSite=Strict. Changing `ADMIN_PASSWORD` signs everyone out.
- API writes need a custom header and a same-origin request.
- The dashboard runs under a nonce-based Content Security Policy and builds all text with `textContent`.
- Sign-in attempts are counted before the password is checked: 10 per 15 minutes per IP address (per /64 for IPv6), and 50 in total. A browser that has signed in before gets a cookie, sent only to the sign-in form, that exempts it from the overall limit (not from its own), so someone guessing from many addresses can't lock you out. A new browser can still be refused while that happens. Each client is one small counter row, and blocked attempts are refused from memory, so guessing can't eat the daily row budget. Signing out clears the cookie, and only this site can sign you out; to end every session, change `ADMIN_PASSWORD`.
- Tracked links (`/l/…`) redirect only to a URL that has already gone out in a DM. Guessing addresses can't reveal a link you've edited but not sent yet, and a turned-off automation sends nothing, button taps included. Automation numbers aren't reused after a reconnect, so a link in an old DM never leads to a new automation.
- Disconnecting an account turns its webhooks off at Meta first, then deletes its token and data.

## Roadmap: multi-tenant

The seams are already in place:
- every account has an `owner` in the directory;
- sessions carry a subject (`sub`), and the API only shows the signed-in owner's accounts;
- connecting goes through a single path, `discover(token)` → `AccountDO.connectAccount()`.

To let other people connect their own accounts, add:
- a users table;
- a "Continue with Facebook" OAuth callback that calls `discover()` with the token Meta returns;
- App Review for Advanced Access;
- per-tenant limits;
- Meta's signed data-deletion callback.

## License

MIT
