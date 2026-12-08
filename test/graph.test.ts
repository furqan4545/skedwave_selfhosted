import { describe, expect, it } from "vitest";
import { classify, modeForToken } from "../src/graph";

describe("classify", () => {
  const kind = (status: number, err?: object) => classify(status, err as never).kind;
  it("maps Meta errors to what we should do", () => {
    expect(kind(429)).toBe("throttle");
    expect(kind(400, { code: 4 })).toBe("throttle");
    expect(kind(400, { code: 613 })).toBe("throttle");
    expect(kind(400, { code: 368 })).toBe("blocked");
    expect(kind(400, { code: 190 })).toBe("token");
    expect(kind(400, { code: 10, error_subcode: 2534001 })).toBe("thread");
    expect(kind(400, { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" })).toBe("comment");
    expect(kind(400, { code: 551 })).toBe("recipient");
    expect(kind(400, { code: 10, error_subcode: 2018108 })).toBe("recipient");
    expect(kind(400, { code: 100, error_subcode: 1545041 })).toBe("recipient");
    // Restriction subcodes win over the throttle and permission codes they ride on.
    expect(kind(400, { code: 4, error_subcode: 2207051 })).toBe("blocked");
    expect(kind(400, { code: 10, error_subcode: 2534029 })).toBe("blocked");
    expect(kind(400, { code: 100, error_subcode: 2207050 })).toBe("blocked");
    expect(kind(400, { code: 200, error_subcode: 1893063 })).toBe("blocked");
    expect(kind(400, { code: 10, error_subcode: 2534022 })).toBe("window");
    expect(kind(400, { code: 10 })).toBe("permission");
    expect(kind(400, { code: 100, message: "Invalid template button type" })).toBe("template");
    expect(kind(400, { code: 100, message: "Invalid comment_id" })).toBe("permanent");
    expect(kind(500, { code: 2 })).toBe("unknown");
    expect(kind(0, { message: "network" })).toBe("unknown");
  });
});

describe("modeForToken", () => {
  it("tells Instagram tokens from Facebook ones", () => {
    expect(modeForToken("IGAAx123")).toBe("instagram");
    expect(modeForToken("EAAB123")).toBe("unified");
  });
});
