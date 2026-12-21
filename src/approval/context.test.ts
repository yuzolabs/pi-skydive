import { describe, expect, test } from "bun:test";
import { CROSS_PROVIDER_IMAGE_PLACEHOLDER, stripDisallowedImages } from "./context";

describe("cross-provider image filter", () => {
  test("replaces disallowed images with a text placeholder", () => {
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
    const changed = stripDisallowedImages(messages, (data) => data === "secret");
    expect(changed).toBe(true);
    const content = messages[0]?.content ?? [];
    expect(content[1]).toEqual({ type: "text", text: CROSS_PROVIDER_IMAGE_PLACEHOLDER });
    expect(content[2]).toEqual({ type: "image", data: "allowed", mimeType: "image/png" });
  });

  test("leaves messages unchanged when every image is allowed", () => {
    const messages = [
      { role: "user", content: [{ type: "image", data: "ok", mimeType: "image/png" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "custom" },
    ];
    const snapshot = JSON.stringify(messages);
    expect(stripDisallowedImages(messages, () => false)).toBe(false);
    expect(JSON.stringify(messages)).toBe(snapshot);
  });
});
