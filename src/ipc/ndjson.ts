export class LineFramer {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        lines.push(line);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush(): string | null {
    if (this.buffer.length === 0) {
      return null;
    }
    let line = this.buffer;
    this.buffer = "";
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    return line.length > 0 ? line : null;
  }
}

export function encodeLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}
