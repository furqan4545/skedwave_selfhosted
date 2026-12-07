import { describe, expect, it } from "vitest";
import { parseWebhook } from "../src/parse";

describe("parseWebhook", () => {
  it("reads comments from entry.changes (Facebook login shape)", () => {
    const out = parseWebhook({
      object: "instagram",
      entry: [{ id: "IG1", time: 1, changes: [{ field: "comments", value: { id: "C1", text: "link", from: { id: "U1", username: "ann" }, media: { id: "M1", media_product_type: "REELS" } } }] }],
    });
    expect(out.get("IG1")?.comments[0]).toMatchObject({ commentId: "C1", fromId: "U1", fromUsername: "ann", mediaId: "M1", text: "link" });
  });

  it("prefers comment_id and reads the flat entry shape", () => {
    const out = parseWebhook({ entry: [{ id: "IG1", field: "comments", value: { comment_id: "C2", id: "X", text: "hi", from: { id: "U2", self_ig_scoped_id: "S" } } }] });
    expect(out.get("IG1")?.comments[0]).toMatchObject({ commentId: "C2", selfScopedId: "S" });
  });

  it("reads postbacks and quick replies, skips echoes and our own messages", () => {
    const out = parseWebhook({
      entry: [{
        id: "IG1",
        messaging: [
          { sender: { id: "U1" }, recipient: { id: "IG1" }, timestamp: 5, postback: { mid: "P1", payload: "open:3", title: "Send me the link" } },
          { sender: { id: "U2" }, timestamp: 6, message: { mid: "Q1", quick_reply: { payload: "open:4" } } },
          { sender: { id: "IG1" }, message: { mid: "E1", is_echo: true, text: "x" } },
          { sender: { id: "U3" }, message: { mid: "E2", is_echo: true } },
          { sender: { id: "U4" }, message: { mid: "T1", text: "just text" } },
        ],
      }],
    });
    const taps = out.get("IG1")!.taps;
    expect(taps.map((t) => [t.mid, t.payload])).toEqual([["P1", "open:3"], ["Q1", "open:4"]]);
  });

  it("ignores junk without throwing", () => {
    expect(parseWebhook(null).size).toBe(0);
    expect(parseWebhook({ entry: [null, 1, { id: "IG1", changes: [null, { field: "comments", value: { text: "no ids" } }] }] }).size).toBe(0);
  });
});
