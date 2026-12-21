export const CROSS_PROVIDER_IMAGE_PLACEHOLDER =
  "[image omitted: sending to another provider is not permitted]";

export function stripDisallowedImages<T extends object>(
  messages: readonly T[],
  shouldRemove: (imageData: string) => boolean,
): boolean {
  let changed = false;
  for (const message of messages) {
    if (!("content" in message)) {
      continue;
    }
    const content = message.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (let index = 0; index < content.length; index += 1) {
      const block: unknown = content[index];
      if (typeof block !== "object" || block === null) {
        continue;
      }
      if (!("type" in block) || block.type !== "image") {
        continue;
      }
      if (!("data" in block) || typeof block.data !== "string") {
        continue;
      }
      if (!shouldRemove(block.data)) {
        continue;
      }
      content[index] = { type: "text", text: CROSS_PROVIDER_IMAGE_PLACEHOLDER };
      changed = true;
    }
  }
  return changed;
}
