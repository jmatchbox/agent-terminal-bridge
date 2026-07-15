type ParserState = "text" | "escape" | "csi" | "osc" | "oscEscape";

export class StreamingAnsiSanitizer {
  private state: ParserState = "text";

  public push(chunk: string): string {
    let output = "";
    for (const character of chunk) {
      switch (this.state) {
        case "text":
          if (character === "\u001B") {
            this.state = "escape";
          } else if (character === "\u009B") {
            this.state = "csi";
          } else {
            output += character;
          }
          break;
        case "escape":
          if (character === "[") {
            this.state = "csi";
          } else if (character === "]") {
            this.state = "osc";
          } else if (isEscapeIntermediate(character)) {
            this.state = "escape";
          } else {
            this.state = "text";
          }
          break;
        case "csi":
          if (character === "\u001B") {
            this.state = "escape";
          } else if (isCsiFinal(character)) {
            this.state = "text";
          }
          break;
        case "osc":
          if (character === "\u0007") {
            this.state = "text";
          } else if (character === "\u001B") {
            this.state = "oscEscape";
          }
          break;
        case "oscEscape":
          if (character === "\\") {
            this.state = "text";
          } else if (character !== "\u001B") {
            this.state = "osc";
          }
          break;
      }
    }
    return output;
  }

  public finish(): string {
    this.state = "text";
    return "";
  }

  public reset(): void {
    this.state = "text";
  }
}

export function stripAnsi(value: string): string {
  const sanitizer = new StreamingAnsiSanitizer();
  return sanitizer.push(value) + sanitizer.finish();
}

function isEscapeIntermediate(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x20 && code <= 0x2f;
}

function isCsiFinal(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x40 && code <= 0x7e;
}
