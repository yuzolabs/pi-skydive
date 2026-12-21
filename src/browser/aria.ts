import type { AccessibilityNode } from "./types";

interface MutableNode {
  readonly nodeId: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly children: MutableNode[];
}

function parseLine(content: string): { role: string; name: string; value?: string } {
  const colonIndex = content.indexOf(":");
  const head = colonIndex === -1 ? content : content.slice(0, colonIndex);
  const value = colonIndex === -1 ? undefined : content.slice(colonIndex + 1).trim();
  const quoteStart = head.indexOf('"');
  const quoteEnd = quoteStart === -1 ? -1 : head.indexOf('"', quoteStart + 1);
  const name = quoteStart !== -1 && quoteEnd !== -1 ? head.slice(quoteStart + 1, quoteEnd) : "";
  const rolePart = quoteStart === -1 ? head : head.slice(0, quoteStart);
  const role = rolePart.trim().split(/\s+/)[0] ?? "generic";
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
