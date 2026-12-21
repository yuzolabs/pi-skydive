export const CROSS_PROVIDER_IMAGE_PLACEHOLDER =
  "[image omitted: sending to another provider is not permitted]";

export function stripDisallowedImages<T extends object>(
  messages: readonly T[],
  shouldRemove: (imageData: string) => boolean,
): readonly T[] | undefined {
  let changed = false;
  const nextMessages = messages.map((message) => {
    if (!("content" in message)) {
      return message;
    }
    const content = message.content;
    if (!Array.isArray(content)) {
      return message;
    }
    let messageChanged = false;
    const nextContent = content.map((block: unknown) => {
      if (typeof block !== "object" || block === null) {
        return block;
      }
      if (!("type" in block) || block.type !== "image") {
        return block;
      }
      if (!("data" in block) || typeof block.data !== "string") {
        return block;
      }
      if (!shouldRemove(block.data)) {
        return block;
      }
      messageChanged = true;
      return { type: "text", text: CROSS_PROVIDER_IMAGE_PLACEHOLDER };
    });
    if (!messageChanged) {
      return message;
    }
    changed = true;
    return { ...message, content: nextContent };
  });
  return changed ? nextMessages : undefined;
}
