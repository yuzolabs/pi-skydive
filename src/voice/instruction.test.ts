import { describe, expect, test } from "bun:test";
import { extractAssistantText, sanitizeVoiceInstruction, truncateForSpeech } from "./instruction";

describe("sanitizeVoiceInstruction", () => {
  test("accepts trimmed natural language instructions", () => {
    expect(sanitizeVoiceInstruction("  メモ帳を開いて  ")).toBe("メモ帳を開いて");
  });

  test("rejects empty input and slash commands", () => {
    expect(sanitizeVoiceInstruction("")).toBeNull();
    expect(sanitizeVoiceInstruction("   ")).toBeNull();
    expect(sanitizeVoiceInstruction("/skydive mode full")).toBeNull();
  });

  test("caps very long instructions", () => {
    const result = sanitizeVoiceInstruction("a".repeat(2_500));
    expect(result).toHaveLength(2_000);
  });
});

describe("extractAssistantText", () => {
  test("joins only assistant text blocks", () => {
    const message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "internal reasoning" },
        { type: "text", text: "設定画面を開きました。" },
        { type: "toolCall", name: "skydive_act", arguments: {} },
        { type: "text", text: "次に進みます。" },
      ],
    };
    expect(extractAssistantText(message)).toBe("設定画面を開きました。\n次に進みます。");
  });

  test("ignores non-assistant messages and empty text", () => {
    expect(extractAssistantText({ role: "user", content: "hi" })).toBeNull();
    expect(extractAssistantText({ role: "assistant", content: [{ type: "toolCall" }] })).toBeNull();
    expect(extractAssistantText(null)).toBeNull();
    expect(extractAssistantText("text")).toBeNull();
  });
});

describe("truncateForSpeech", () => {
  test("trims and caps spoken text", () => {
    expect(truncateForSpeech("  hello  ")).toBe("hello");
    expect(truncateForSpeech("b".repeat(5_000))).toHaveLength(4_000);
  });
});
