import { describe, expect, it } from "vitest";
import { decodeEntities, parsePreview } from "../src/preview";

describe("page preview", () => {
  it("reads og tags, makes the picture link absolute and decodes entities", () => {
    const html = `<head><meta content='/a/b.png?x=1&amp;y=2' property='og:image'><META NAME="og:title" CONTENT="Tom &#39;n&#x27; Jerry &mdash; guide"></head>`;
    expect(parsePreview(html, "https://site.example/blog/post")).toEqual({ image: "https://site.example/a/b.png?x=1&y=2", title: "Tom 'n' Jerry — guide" });
  });

  it("falls back to twitter:image, then image_src, and to <title>", () => {
    expect(parsePreview(`<meta name="twitter:image" content="https://cdn.example/t.jpg"><title> My   page </title>`, "https://s.example/")).toEqual({ image: "https://cdn.example/t.jpg", title: "My page" });
    expect(parsePreview(`<link rel="image_src" href="//cdn.example/i.jpg">`, "https://s.example/").image).toBe("https://cdn.example/i.jpg");
  });

  it("keeps only https pictures", () => {
    expect(parsePreview(`<meta property="og:image" content="http://insecure.example/a.jpg">`, "https://s.example/").image).toBeNull();
    expect(parsePreview(`<meta property="og:image" content="javascript:alert(1)">`, "https://s.example/").image).toBeNull();
    expect(parsePreview(`<p>nothing</p>`, "https://s.example/")).toEqual({ image: null, title: null });
  });

  it("prefers the secure picture link and the first of repeated tags", () => {
    const html = `<meta property="og:image" content="https://a.example/1.jpg"><meta property="og:image" content="https://a.example/2.jpg"><meta property="og:image:secure_url" content="https://a.example/s.jpg">`;
    expect(parsePreview(html, "https://s.example/").image).toBe("https://a.example/s.jpg");
  });

  it("ignores tags in comments and scripts, and empty ones", () => {
    const html = `<!-- <meta property="og:image" content="https://old.example/x.jpg"> -->
      <script>const s = '<meta property="og:image" content="https://js.example/y.jpg">';</script>
      <meta property="og:image" content=""><meta property="og:image" content="https://real.example/z.jpg">`;
    expect(parsePreview(html, "https://s.example/").image).toBe("https://real.example/z.jpg");
  });

  it("decodes common named entities and drops titles that didn't decode", () => {
    expect(decodeEntities("Caf&eacute; &raquo; Blog &middot; &frac12; &Eacute;")).toBe("Café » Blog · ½ É");
    expect(parsePreview(`<title>Caf\uFFFD guide</title>`, "https://s.example/").title).toBeNull();
  });

  it("leaves unknown or broken entities as they are", () => {
    expect(decodeEntities("a &bogus; b &#0; c &#xD800; d &amp;")).toBe("a &bogus; b &#0; c &#xD800; d &");
  });
});
