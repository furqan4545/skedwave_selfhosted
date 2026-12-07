import type { IncomingComment, IncomingTap, IngestBatch } from "./types";

/** Hard cap on items taken from one webhook POST. Meta batches up to 1,000 updates. */
const MAX_ITEMS = 2000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined;

function commentFrom(accountId: string, value: unknown): IncomingComment | null {
  if (!isObj(value)) return null;
  // Instagram Login puts the comment id in value.id; Unified / Facebook Login use value.comment_id.
  const commentId = str(value.comment_id) ?? str(value.id);
  const from = isObj(value.from) ? value.from : undefined;
  const fromId = str(from?.id);
  if (!commentId || !fromId) return null;
  const media = isObj(value.media) ? value.media : undefined;
  return {
    accountId,
    commentId,
    text: typeof value.text === "string" ? value.text : "",
    fromId,
    fromUsername: str(from?.username),
    selfScopedId: str(from?.self_ig_scoped_id),
    mediaId: str(media?.id),
    // Comments on an ad built from a post carry the ad's media id plus the post's here.
    originalMediaId: str(media?.original_media_id),
    parentId: str(value.parent_id),
  };
}

function tapFrom(accountId: string, ev: unknown): IncomingTap | null {
  if (!isObj(ev)) return null;
  const sender = isObj(ev.sender) ? str(ev.sender.id) : undefined;
  if (!sender || sender === accountId) return null; // our own outgoing messages come back too
  const message = isObj(ev.message) ? ev.message : undefined;
  if (message?.is_echo) return null;

  const postback = isObj(ev.postback) ? ev.postback : undefined;
  if (postback) {
    const payload = str(postback.payload);
    if (!payload) return null;
    return { accountId, senderId: sender, payload, mid: str(postback.mid) ?? `pb:${sender}:${str(ev.timestamp) ?? payload}`, title: str(postback.title) };
  }
  const qr = message && isObj(message.quick_reply) ? message.quick_reply : undefined;
  if (qr) {
    const payload = str(qr.payload);
    if (!payload) return null;
    return { accountId, senderId: sender, payload, mid: str(message?.mid) ?? `qr:${sender}:${str(ev.timestamp) ?? payload}` };
  }
  return null;
}

/**
 * Turn a Meta webhook body into per-account batches of comments and button taps.
 * Handles every documented shape: entry[].changes[] (field "comments"), the flat
 * entry { field, value } shape from one Instagram doc example, entry[].messaging[]
 * and messaging delivered as changes (field "messages" / "messaging_postbacks").
 * Unknown fields are ignored, so new webhook types never crash the handler.
 */
export function parseWebhook(body: unknown): Map<string, IngestBatch> {
  const out = new Map<string, IngestBatch>();
  if (!isObj(body) || !Array.isArray(body.entry)) return out;
  let count = 0;
  const batch = (id: string) => {
    let b = out.get(id);
    if (!b) out.set(id, (b = { comments: [], taps: [] }));
    return b;
  };

  for (const entry of body.entry) {
    if (!isObj(entry)) continue;
    const accountId = str(entry.id);
    if (!accountId) continue;

    const changes = Array.isArray(entry.changes) ? entry.changes : "field" in entry ? [entry] : [];
    for (const change of changes) {
      if (count >= MAX_ITEMS) return out;
      if (!isObj(change)) continue;
      if (change.field === "comments") {
        const c = commentFrom(accountId, change.value);
        if (c) (batch(accountId).comments.push(c), count++);
      } else if (change.field === "messages" || change.field === "messaging_postbacks") {
        const t = tapFrom(accountId, change.value);
        if (t) (batch(accountId).taps.push(t), count++);
      }
    }

    if (Array.isArray(entry.messaging)) {
      for (const ev of entry.messaging) {
        if (count >= MAX_ITEMS) return out;
        const t = tapFrom(accountId, ev);
        if (t) (batch(accountId).taps.push(t), count++);
      }
    }
  }
  return out;
}
