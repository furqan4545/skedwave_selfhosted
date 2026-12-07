import { describe, expect, it } from "vitest";
import { truncateUtf8 } from "../src/account";
import { clientKey } from "../src/index";

describe("truncateUtf8", () => {
  it("cuts by UTF-8 bytes without splitting a character", () => {
    expect(truncateUtf8("hello", 10)).toBe("hello");
    expect(truncateUtf8("héllo", 2)).toBe("h"); // é is 2 bytes
    expect(truncateUtf8("🔥🔥", 5)).toBe("🔥"); // each is 4 bytes
    expect(new TextEncoder().encode(truncateUtf8("ü".repeat(800), 1000)).length).toBeLessThanOrEqual(1000);
  });
});

describe("clientKey", () => {
  it("counts IPv6 sign-in attempts per /64 and IPv4 per address", () => {
    expect(clientKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:0db8:0001:0002:ffff:1:2:3")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8::5")).toBe("2001:db8:0:0::/64");
  });
});
