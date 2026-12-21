import { describe, expect, test } from "bun:test";
import { evaluateLocalTarget, isLocalTarget, siteForUrl } from "./targets";

describe("local browser target policy", () => {
  test("allows loopback http and https targets", () => {
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1:8080/form",
      "http://[::1]:3000/",
      "https://localhost/secure",
    ]) {
      expect(evaluateLocalTarget(url).kind).toBe("allow");
    }
  });

  test("rejects local file urls and allows about:blank", () => {
    expect(evaluateLocalTarget("file:///C:/temp/page.html")).toEqual({
      kind: "deny",
      reason: "unsupported_scheme",
    });
    expect(evaluateLocalTarget("about:blank").kind).toBe("allow");
  });

  test("rejects external targets", () => {
    expect(evaluateLocalTarget("https://example.com/")).toEqual({
      kind: "deny",
      reason: "external_target_not_allowed",
    });
    expect(evaluateLocalTarget("http://192.168.1.10/")).toEqual({
      kind: "deny",
      reason: "external_target_not_allowed",
    });
  });

  test("rejects unsupported schemes and invalid urls", () => {
    expect(evaluateLocalTarget("javascript:alert(1)")).toEqual({
      kind: "deny",
      reason: "unsupported_scheme",
    });
    expect(evaluateLocalTarget("not a url")).toEqual({ kind: "deny", reason: "invalid_url" });
    expect(isLocalTarget("data:text/html,hi")).toBe(false);
  });

  test("rejects remote hosts and UNC paths on file urls", () => {
    expect(evaluateLocalTarget("file://evil.example.com/share/page.html")).toEqual({
      kind: "deny",
      reason: "external_target_not_allowed",
    });
    expect(evaluateLocalTarget("file:////server/share/page.html")).toEqual({
      kind: "deny",
      reason: "external_target_not_allowed",
    });
    expect(evaluateLocalTarget("file:///C:/temp/page.html")).toEqual({
      kind: "deny",
      reason: "unsupported_scheme",
    });
  });

  test("distinguishes origins including ports and schemes", () => {
    expect(siteForUrl("http://localhost:3000/a")).toBe("http://localhost:3000");
    expect(siteForUrl("http://localhost:4000/a")).toBe("http://localhost:4000");
    expect(siteForUrl("https://localhost:3000/a")).toBe("https://localhost:3000");
    expect(siteForUrl("file:///C:/temp/a.html")).toBe("");
  });
});
