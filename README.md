# Skedwave (self-hosted)

Free Instagram comment-to-DM automation that you host yourself. Someone comments a keyword, they get a DM with your link. It runs on your own Cloudflare account, on the free plan. A free alternative to ManyChat's comment automations.

![Automations](docs/screenshots/automations.png)

## What it does

- Someone comments a keyword (say `LINK`) on a post or Reel, and gets a DM with your message and a link button. Keywords can be words, numbers or emoji (🙌 also matches 🙌🏽).
- Followers and non-followers both get it. Non-followers find it in Message Requests.
- **Link picture:** the link goes as a plain link, so Instagram shows the page's picture, title and site under it, the same as a link you send from the app. Each page shows its own picture (its `og:image`). Turn it off per automation with **Show the page's picture** to send a message with a button instead.
- **Ask first:** the DM shows a button first, and the link arrives when they tap it.
- **Follow-up:** with Ask first, you can send one more message (say "Enjoy!") the first time someone opens the link.
- Optional public reply under the comment, picked at random from the replies you write.
- **Like their comment:** optional. The account likes the comment once the DM goes out.
- **Reuse:** copy an automation for a new video. The messages, buttons and replies come along. Pick the new post, change the keyword and link, and press **Go live**.
- **Drafts:** **Save draft** keeps your work without sending anything. Editing a live automation? It keeps answering with the old version until you press **Go live**.
- **Preview:** a phone shows the comment and the DM the way they look on Instagram. **View on Instagram** opens the post you picked.
- Once per person (can be turned off per automation), link-open counts, and an Activity log.
- Slows down or pauses on its own when Meta says so.
- Your access token stays in your Cloudflare account, encrypted.

| New automation | Activity |
| --- | --- |
| ![New automation](docs/screenshots/editor.png) | ![Activity](docs/screenshots/activity.png) |

## Limits

- **Automations:** no limit.
- **DMs:** 750 first DMs an hour per Instagram account, Meta's limit for replies to comments ([Meta docs](https://developers.facebook.com/docs/messenger-platform/overview/rate-limiting)). It's shared by all your posts and automations. Anything past that waits in a queue and goes out as room frees up. Lower it with `DM_PER_HOUR`.
- **Ask first:** the link after a tap doesn't count toward the 750 and doesn't wait behind queued comments. It goes into a conversation the person opened, which Meta limits per second, not per hour.
- **Public replies:** 15 an hour and 100 a day per account, so the account doesn't get flagged.
- **Comment likes:** 100 an hour and 1,000 a day per account (change with `LIKES_PER_HOUR` and `LIKES_PER_DAY`). Only for accounts connected with a Facebook-login token (starts with `EAA`), and Instagram doesn't allow liking comments from private accounts. The token needs `instagram_manage_engagement`: see [Turn on comment likes](#turn-on-comment-likes).
- **Meta's rules:** one DM per comment, within 7 days of the comment (the app stops trying at 6.5 days). Ask first: the link must go out within 24 hours of the tap (the app stops at 23 hours). The follow-up too: someone who opens the link a day or more after tapping doesn't get it.
- **Link picture:** with Ask first, the link goes in a message of its own (so only the picture card shows), and your message follows it. Without Ask first, Meta allows one message per comment, so your text and the link share it and the picture shows under the text. A page with no picture shows just the link. With **Count link opens** on, the link is this app's short address: Instagram follows it to your page for the picture, and its visit isn't counted as an open.
- **Follow-up:** works only with Ask first and **Count link opens** on. Instagram allows more messages only after the person taps a button, and the counted link is how the app knows they opened it.
- **Cloudflare free plan:** about 4,000 answered comments a day, or about 2,400 with Ask first, shared by all your accounts. It resets daily.
- **Cloudflare Workers Paid ($5 a month):** 50 million rows written a month are included, about 2 million answered comments. Use it if you post a lot.

## Setup (about 30 minutes)

You need:
- a Cloudflare account (free) and Node.js 22.12 or newer;
- an Instagram professional account (Business or Creator) linked to a Facebook Page;
- a Meta business portfolio (business.facebook.com) that owns the Page.

### 1. Deploy

```bash
git clone https://github.com/furqan4545/skedwave_selfhosted.git
cd skedwave_selfhosted
npm install
npx wrangler login
```

```bash
npx wrangler secret put ADMIN_PASSWORD      # dashboard password, 16+ characters
npx wrangler secret put ENCRYPTION_KEY      # paste the output of: openssl rand -base64 32
npx wrangler secret put META_VERIFY_TOKEN   # any long random string
```

```bash
npm run deploy
```

- Note the URL it prints, like `https://comment-dm.you.workers.dev`. Below it's called `WORKER`.
- Optional settings live in `wrangler.jsonc` → `vars`: `OWNER_NAME`, `CONTACT_EMAIL`, `DM_PER_HOUR`, `PUBLIC_REPLIES_PER_HOUR`, `PUBLIC_REPLIES_PER_DAY`, `LIKES_PER_HOUR`, `LIKES_PER_DAY`.

### 2. Instagram

- In the Instagram app: **Settings → Messages and story replies → Message controls → Connected tools → Allow access to messages**. Without it, Meta refuses every DM.

### 3. Meta app

At developers.facebook.com:

- Create an app with the **Manage messaging & content on Instagram** use case. Make the business portfolio that owns your Page its owner.
- **App settings → Basic:**
  - Privacy policy URL: `WORKER/privacy`
  - User data deletion URL: `WORKER/data-deletion`
  - Save the App secret with `npx wrangler secret put META_APP_SECRET`.
  - Optional: save the App ID with `npx wrangler secret put META_APP_ID`. It lets Setup warn you when another tool, like ManyChat, is still connected.
- **Webhooks → Instagram:**
  - Callback URL `WORKER/webhook`, verify token = your `META_VERIFY_TOKEN`, then **Verify and save**.
  - Subscribe to `comments`, `messages` and `messaging_postbacks`.
- **Use cases → Customize → Permissions and features:** **Add** `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`, `pages_show_list`, `pages_read_engagement`, `business_management`. To like comments, add `instagram_manage_engagement` too.
- Publish the app (**Live**). Until then, only comments from people with a role on the app arrive.

### 4. A token that never expires

**Option A, system user** (business.facebook.com → **Settings → Users → System users**):

- Add a system user with the Admin role.
- **Assign assets:** your app, Page and Instagram account, all with full control.
- **Generate token:** expiry **Never**, with the permissions from step 3 plus `pages_manage_metadata`. It starts with `EAA`.

**Option B, if Add is greyed out** (the app and the Instagram account are in different portfolios). In the app, go to **Use cases → Customize → API setup with Unified login**:

- Step 1: **Create new configuration**, and keep the template (system-user token, never expires).
  - To like comments, add `instagram_manage_engagement` to it under **Facebook Login for Business → Configurations → Edit → Permissions**. The **Edit permissions** box on the API setup page doesn't list it.
- Step 2: **Add account** with the **Instagram Tester** role. Accept it at instagram.com → **Settings → Apps and websites → Tester Invites**.
- **Generate token.** In the Meta window, switch **Business portfolio** to the one with your Instagram account, tick the account, and copy the token.

### 5. Connect

- Open `WORKER/admin` and sign in with `ADMIN_PASSWORD`.
- Paste the token and select **Connect account**. It finds your Instagram account and Page, and turns webhooks on.
- Select **New automation**, then pick a post (or any post), add keywords, and write the DM and link. The preview shows what people will see. Press **Go live** to turn it on, or **Save draft** to finish later.
- Put `{link}` in the message to show the link as text too: buttons don't show on instagram.com.

![Setup](docs/screenshots/setup.png)

### 6. Test

- From a **different** Instagram account, comment your keyword. Comments from your own account are ignored.
- **Setup → Recent webhooks** shows it within seconds, and **Activity** shows **Sent**.
- If nothing arrives:
  - Check that the app is **Live** and the webhook fields are subscribed.
  - Select **Setup → Check now**.
  - If only accounts with a role on the app work, request **Advanced Access** for `instagram_manage_comments` and `instagram_manage_messages` under **App Review**.
- Turn off the same automation in ManyChat, so nobody gets two DMs.

## Turn on comment likes

Already set up without likes? A token only has the permissions it was made with, so you need a new one. Your automations and history stay.

1. **Use cases → Customize → Permissions and features:** **Add** `instagram_manage_engagement`.
2. Put it on the token:
   - Option A: tick it when you generate the system user's token.
   - Option B: **Facebook Login for Business → Configurations → Edit → Permissions**, tick it, **Save**.
3. Generate a new token, the same way as in step 4.
4. In `WORKER/admin`: **Setup → Connect another account**, paste the new token, **Connect account**. The same Instagram account just gets the new token.
5. In each automation: **Edit → Like their comment**, then **Go live**. **Setup → Limits** shows the likes sent.

## Good to know

- If Meta refuses the button, the DM goes out as plain text with the link.
- Instagram makes the link picture itself and keeps it for a while. Changing an automation's link shows the new page's picture right away. Changing the picture on the same page can take a while to show.
- When Meta says slow down, sending pauses for 15 minutes, doubling up to 4 hours. A spam block pauses that account for 24 hours (**Resume now** ends it early).
- If Instagram refuses the DM for three comments in a row, the account most likely can't send DMs right now (check Instagram › Settings › Account status). Sending pauses for 30 minutes, then tries one DM, pausing longer each time it's refused, up to 2 hours. The comments wait in line. Once a DM goes through, comments that piled up during the pause go out 30 seconds apart for a day, so a long queue doesn't go out in one burst. New comments don't wait behind them: they go at the normal pace. The same slow day follows a 24-hour spam pause, however it ends.
- A comment's first DM goes out 15 seconds after the comment (`COMMENT_DELAY_SECONDS`), and every message (first DMs, tapped links, follow-ups) is 20 seconds apart (`DM_MIN_GAP_SECONDS`), so replies never look instant or come in a burst. After a pause, the comments that waited go out 30 seconds apart.
- Meta gives each app an hourly allowance (200 × its users, counting both requests and Meta's processing time). Skedwave reads Meta's usage gauge on every answer: at 70% the backlog, public replies and likes wait; at 85% new comments wait too; tapped links always go. If Meta still says slow down, sending pauses 15 minutes, doubling while it keeps saying so.
- Comments over an hour old when their DM finally goes out (after a pause) get the DM only: no public reply and no like, so catching up doesn't look like a bot.
- Someone who tapped the button more than once while their link waited gets the link once.
- A comment that came in during a pause still gets its DM if it is less than 6.5 days old.

## Local development

```bash
cp .dev.vars.example .dev.vars   # then fill it in
npm run dev                      # http://localhost:8787
npm test                         # tests in the Workers runtime, Meta's API faked
npm run check                    # typecheck + tests + deploy dry run
```

## How it works

- A Cloudflare Worker checks each webhook's signature and hands the comment to that account's SQLite Durable Object (`src/account.ts`).
- The comment is stored, then a paced queue sends the DMs within the hourly budget.
- Tokens are encrypted with AES-GCM, using a key derived from `ENCRYPTION_KEY`.
- The dashboard is one HTML file (`src/admin.html`, plus shared CSS from `src/pages.ts`) with no build step.

## Coming next

- A hosted Skedwave with sign-up, so you don't have to deploy anything.

## License

MIT
