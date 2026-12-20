import { describe, expect, test } from "bun:test";
import { PACKAGE_NAME } from "./index";

describe("package", () => {
  test("exports package name", () => {
    expect(PACKAGE_NAME).toBe("pi-skydive");
  });
});
