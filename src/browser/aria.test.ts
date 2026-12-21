import { describe, expect, test } from "bun:test";
import { parseAriaSnapshot } from "./aria";

describe("aria snapshot parser", () => {
  test("builds a tree with roles, names, values, and nesting", () => {
    const root = parseAriaSnapshot(
      [
        '- heading "Title" [level=1]',
        "- list:",
        '  - listitem "First"',
        '  - listitem "Second"',
        '- textbox "Name": John',
      ].join("\n"),
    );
    expect(root.role).toBe("WebArea");
    expect(root.children).toHaveLength(3);
    expect(root.children[0]).toMatchObject({ role: "heading", name: "Title" });
    expect(root.children[1]?.role).toBe("list");
    expect(root.children[1]?.children).toHaveLength(2);
    expect(root.children[2]).toMatchObject({ role: "textbox", name: "Name", value: "John" });
  });

  test("returns an empty web area for an empty snapshot", () => {
    const root = parseAriaSnapshot("");
    expect(root.children).toHaveLength(0);
  });
});
