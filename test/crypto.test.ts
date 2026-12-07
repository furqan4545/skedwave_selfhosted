import { describe, expect, it } from "vitest";
import { createSession, readSession, seal, unseal, verifyMetaSignature } from "../src/crypto";
import { sign } from "./helpers";

const KEY = "test-encryption-key-0123456789abcdef";

describe("verifyMetaSignature", () => {
  it("accepts the right secret and names it", async () => {
    const body = new TextEncoder().encode('{"a":1}');
    const header = await sign("ig-secret", body);
    expect(await verifyMetaSignature(body.buffer as ArrayBuffer, header, [{ label: "meta", value: "meta-secret" }, { label: "instagram", value: "ig-secret" }])).toBe("instagram");
  });
  it("rejects wrong, missing or malformed signatures", async () => {
    const body = new TextEncoder().encode("{}");
    expect(await verifyMetaSignature(body.buffer as ArrayBuffer, await sign("other", body), [{ label: "meta", value: "meta-secret" }])).toBeNull();
    expect(await verifyMetaSignature(body.buffer as ArrayBuffer, null, [{ label: "meta", value: "meta-secret" }])).toBeNull();
    expect(await verifyMetaSignature(body.buffer as ArrayBuffer, "sha256=zz", [{ label: "meta", value: "meta-secret" }])).toBeNull();
    expect(await verifyMetaSignature(body.buffer as ArrayBuffer, await sign("x", body), [{ label: "meta", value: undefined }])).toBeNull();
  });
});

describe("seal", () => {
  it("round-trips and never stores the plaintext", async () => {
    const boxed = await seal(KEY, "EAAsecret");
    expect(boxed).not.toContain("EAAsecret");
    expect(await unseal(KEY, boxed)).toBe("EAAsecret");
    await expect(unseal("another-key-0123456789abcdef", boxed)).rejects.toThrow();
  });
  it("refuses a short key", async () => {
    await expect(seal("short", "x")).rejects.toThrow(/ENCRYPTION_KEY/);
  });
});

describe("sessions", () => {
  it("are valid until they expire or the password changes", async () => {
    const t = await createSession(KEY, "pw-one", "admin", 60_000);
    expect(await readSession(KEY, "pw-one", t)).toMatchObject({ sub: "admin" });
    expect(await readSession(KEY, "pw-two", t)).toBeNull();
    expect(await readSession(KEY, "pw-one", t.slice(0, -2) + "xx")).toBeNull();
    expect(await readSession(KEY, "pw-one", await createSession(KEY, "pw-one", "admin", -1))).toBeNull();
  });
});
