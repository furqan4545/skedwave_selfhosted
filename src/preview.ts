/**
 * The picture and title a page shows when it's shared: its og:image and og:title, the same
 * tags Instagram and other apps read for link previews. Used to send the link as a card
 * with the page's picture, and to show that card in the editor.
 */

export interface PagePreview {
  /** An https picture link, or null when the page has none. */
  image: string | null;
  title: string | null;
}

/**
 * facebookexternalhit is the name Instagram's own link previews use. Sites that only put
 * their tags in the page for known preview bots (pre-rendered apps, streamed Next.js pages)
 * then show us what they show Instagram.
 */
const UA = "Mozilla/5.0 (compatible; SkedwaveBot/1.0; link preview) facebookexternalhit/1.1";
/** Plenty for any page's <head>, and for tags a page streams into its body. */
const MAX_BYTES = 512 * 1024;
/** Redirects followed. Each one is a request, and a Worker has a fixed number per run. */
const MAX_REDIRECTS = 3;

/**
 * Look the page up. Null when it couldn't be read (timeout, error page, blocked, too many
 * redirects), so the caller can try again later; `{ image: null }` when it was read and has
 * no picture. `onRequest` is called once per request made, redirects included.
 */
export async function pagePreview(url: string, timeoutMs = 5_000, onRequest: () => void = () => {}): Promise<PagePreview | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let at: URL;
  try {
    at = new URL(url);
    for (let hops = 0; ; hops++) {
      if (at.protocol !== "https:" && at.protocol !== "http:") return null;
      onRequest();
      res = await fetch(at.toString(), {
        redirect: "manual",
        headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
        signal,
      });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!next) break;
      await res.body?.cancel();
      if (hops >= MAX_REDIRECTS) return null;
      at = new URL(next, at);
    }
  } catch {
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  // A link straight to a picture is its own picture.
  if (type.startsWith("image/")) {
    await res.body?.cancel();
    return { image: httpsOnly(at.toString()), title: null };
  }
  if (type && !type.includes("html")) {
    await res.body?.cancel();
    return { image: null, title: null };
  }
  const html = await readPage(res, charsetOf(type));
  return parsePreview(html, at.toString());
}

const charsetOf = (contentType: string): string | null => /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? null;

/**
 * The start of the page as text. Stops at </head> once a picture tag has been seen; a page
 * that streams its tags into the body is read further, up to MAX_BYTES.
 */
async function readPage(res: Response, headerCharset: string | null): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  const ascii = new TextDecoder("utf-8");
  let text = "";
  let bytes = 0;
  try {
    while (bytes < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      // Tags are plain ASCII in every encoding a page is likely to use, so this is enough to find them.
      text += ascii.decode(value, { stream: true });
      if (/<\/head\s*>/i.test(text) && /<meta\b[^>]*(?:og:image|twitter:image)/i.test(text)) break;
    }
  } catch {
    /* use what arrived */
  } finally {
    reader.cancel().catch(() => {});
  }
  const charset = headerCharset ?? /<meta\b[^>]*charset\s*=\s*["']?([\w.:-]+)/i.exec(text)?.[1]?.toLowerCase() ?? "utf-8";
  if (charset === "utf-8" || charset === "utf8") return text;
  try {
    const all = new Uint8Array(bytes);
    let o = 0;
    for (const c of chunks) {
      all.set(c, o);
      o += c.byteLength;
    }
    return new TextDecoder(charset).decode(all);
  } catch {
    return text; // an encoding this runtime doesn't know: titles with odd characters are dropped below
  }
}

/** Pulled out for tests: the preview in a page's HTML, with links made absolute against `base`. */
export function parsePreview(page: string, base: string): PagePreview {
  // Tags inside comments and scripts aren't the page's.
  const html = page.replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[\s\S]*?<\/script\s*>/gi, "");
  const meta = new Map<string, string>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const a = attrs(tag);
    const key = (a.property ?? a.name ?? a.itemprop ?? "").toLowerCase();
    const value = decodeEntities(a.content ?? "").trim();
    if (key && value && !meta.has(key)) meta.set(key, value);
  }
  let linkImage: string | undefined;
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const a = attrs(tag);
    if ((a.rel ?? "").toLowerCase().split(/\s+/).includes("image_src") && a.href) {
      linkImage = decodeEntities(a.href).trim();
      break;
    }
  }
  const raw = ["og:image:secure_url", "og:image:url", "og:image", "twitter:image", "twitter:image:src", "image"]
    .map((k) => meta.get(k))
    .find((v) => !!v) ?? linkImage;
  let image: string | null = null;
  if (raw) {
    try {
      image = httpsOnly(new URL(raw, base).toString());
    } catch {
      image = null;
    }
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1];
  const title = clean(meta.get("og:title") || meta.get("twitter:title") || (titleTag ? decodeEntities(titleTag) : ""));
  return { image, title };
}

const httpsOnly = (u: string): string | null => (/^https:\/\//i.test(u) && u.length <= 2000 ? u : null);

/** One line, at most 200 characters. A title that didn't decode (U+FFFD) is dropped rather than sent garbled. */
const clean = (s: string): string | null => {
  const t = s.replace(/\s+/g, " ").trim().slice(0, 200);
  return t && !t.includes("�") ? t : null;
};

/** The attributes of one tag. Names lowercased; values as written, quoted or not. */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s"'<>\/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let m = re.exec(tag); m; m = re.exec(tag)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", laquo: "«", raquo: "»", middot: "·", bull: "•",
  copy: "©", reg: "®", trade: "™", deg: "°", times: "×", euro: "€", pound: "£", yen: "¥", cent: "¢",
  sect: "§", para: "¶", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", agrave: "à", egrave: "è", ograve: "ò",
  acirc: "â", ecirc: "ê", ocirc: "ô", auml: "ä", euml: "ë", ouml: "ö", uuml: "ü", iuml: "ï", ccedil: "ç",
  ntilde: "ñ", szlig: "ß", aring: "å", oslash: "ø", aelig: "æ",
  Aacute: "Á", Eacute: "É", Oacute: "Ó", Uacute: "Ú", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", Ccedil: "Ç", Ntilde: "Ñ",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : whole;
    }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? whole;
  });
}
