import type { AccessibilityNode } from "./types";

interface MutableNode {
  readonly nodeId: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly children: MutableNode[];
}

function findClosingQuote(content: string, quoteStart: number): number {
  for (let index = quoteStart + 1; index < content.length; index += 1) {
    const character = content[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === '"') {
      return index;
    }
  }
  return -1;
}

function parseQuotedName(content: string, quoteStart: number, quoteEnd: number): string {
  if (quoteEnd === -1) {
    return content.slice(quoteStart + 1);
  }
  const quoted = content.slice(quoteStart, quoteEnd + 1);
  try {
    const parsed: unknown = JSON.parse(quoted);
    if (typeof parsed === "string") {
      return parsed;
    }
  } catch {
    // Keep the raw text when the quoted name is not valid JSON.
  }
  return content.slice(quoteStart + 1, quoteEnd);
}

function parseLine(content: string): { role: string; name: string; value?: string } {
  const quoteStart = content.indexOf('"');
  if (quoteStart === -1) {
    const colonIndex = content.indexOf(":");
    const head = colonIndex === -1 ? content : content.slice(0, colonIndex);
    const value = colonIndex === -1 ? undefined : content.slice(colonIndex + 1).trim();
    const role = head.trim().split(/\s+/)[0] ?? "generic";
    return value === undefined || value.length === 0
      ? { role, name: "" }
      : { role, name: "", value };
  }
  const quoteEnd = findClosingQuote(content, quoteStart);
  const name = parseQuotedName(content, quoteStart, quoteEnd);
  const rolePart = content.slice(0, quoteStart);
  const role = rolePart.trim().split(/\s+/)[0] ?? "generic";
  const rest = quoteEnd === -1 ? "" : content.slice(quoteEnd + 1);
  const colonIndex = rest.indexOf(":");
  const value = colonIndex === -1 ? undefined : rest.slice(colonIndex + 1).trim();
  return value === undefined || value.length === 0 ? { role, name } : { role, name, value };
}

function toNode(node: MutableNode): AccessibilityNode {
  return {
    nodeId: node.nodeId,
    role: node.role,
    name: node.name,
    ...(node.value === undefined ? {} : { value: node.value }),
    children: node.children.map(toNode),
  };
}

export function parseAriaSnapshot(snapshot: string): AccessibilityNode {
  const root: MutableNode = { nodeId: "a11y-0", role: "WebArea", name: "", children: [] };
  const stack: Array<{ indent: number; node: MutableNode }> = [{ indent: -1, node: root }];
  let counter = 0;
  for (const rawLine of snapshot.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trimStart();
    if (!trimmed.startsWith("- ")) {
      continue;
    }
    const parsed = parseLine(trimmed.slice(2).trim());
    counter += 1;
    const node: MutableNode = {
      nodeId: `a11y-${counter}`,
      role: parsed.role,
      name: parsed.name,
      ...(parsed.value === undefined ? {} : { value: parsed.value }),
      children: [],
    };
    while (stack.length > 1 && indent <= (stack[stack.length - 1]?.indent ?? -1)) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]?.node ?? root;
    parent.children.push(node);
    stack.push({ indent, node });
  }
  return toNode(root);
}
