import { describe, expect, test } from "bun:test";
import { CROSS_PROVIDER_IMAGE_PLACEHOLDER, stripDisallowedImages } from "./context";

describe("cross-provider image filter", () => {
  test("replaces disallowed images without mutating the original messages", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "secret", mimeType: "image/png" },
          { type: "image", data: "allowed", mimeType: "image/png" },
        ],
      },
    ];
    const snapshot = JSON.stringify(messages);
    const filtered = stripDisallowedImages(messages, (data) => data === "secret");
    expect(filtered).toBeDefined();
    const content = filtered?.[0]?.content ?? [];
    expect(content[1]).toEqual({ type: "text", text: CROSS_PROVIDER_IMAGE_PLACEHOLDER });
    expect(content[2]).toEqual({ type: "image", data: "allowed", mimeType: "image/png" });
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(filtered?.[0]).not.toBe(messages[0]);
    expect(filtered?.[0]?.content).not.toBe(messages[0]?.content);
  });

  test("leaves messages unchanged when every image is allowed", () => {
    const messages = [
      { role: "user", content: [{ type: "image", data: "ok", mimeType: "image/png" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "custom" },
    ];
    const snapshot = JSON.stringify(messages);
    expect(stripDisallowedImages(messages, () => false)).toBeUndefined();
    expect(JSON.stringify(messages)).toBe(snapshot);
  });
});
