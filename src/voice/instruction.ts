const MAX_VOICE_INSTRUCTION_CHARS = 2_000;
const MAX_SPOKEN_CHARS = 4_000;

export function sanitizeVoiceInstruction(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("/")) {
    return null;
  }
  return trimmed.slice(0, MAX_VOICE_INSTRUCTION_CHARS);
}

export function extractAssistantText(message: unknown): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "assistant" || !Array.isArray(record.content)) {
    return null;
  }
  const parts: string[] = [];
  for (const block of record.content) {
    if (typeof block !== "object" || block === null) {
      continue;
    }
    const entry = block as { type?: unknown; text?: unknown };
    if (entry.type === "text" && typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined.length === 0 ? null : joined;
}

export function truncateForSpeech(text: string): string {
  return text.trim().slice(0, MAX_SPOKEN_CHARS);
}
