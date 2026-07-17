export interface LineParserResult {
  readonly lines: readonly string[];
  readonly partialLine: string;
  readonly truncated: boolean;
}

export class StreamingLineParser {
  private currentLine = "";
  private pendingCarriageReturn = false;
  private truncated = false;

  public constructor(private readonly maxLineCharacters = 32_768) {
    if (!Number.isInteger(maxLineCharacters) || maxLineCharacters < 1) {
      throw new RangeError("Maximum line length must be a positive integer.");
    }
  }

  public push(chunk: string): LineParserResult {
    const lines: string[] = [];
    for (const character of chunk) {
      if (this.pendingCarriageReturn) {
        if (character === "\n") {
          this.pendingCarriageReturn = false;
          lines.push(this.currentLine);
          this.currentLine = "";
          continue;
        }
        if (character === "\r") {
          continue;
        }
        this.pendingCarriageReturn = false;
        this.currentLine = "";
      }

      if (character === "\r") {
        this.pendingCarriageReturn = true;
      } else if (character === "\n") {
        lines.push(this.currentLine);
        this.currentLine = "";
      } else if (this.currentLine.length < this.maxLineCharacters) {
        this.currentLine += character;
      } else {
        this.truncated = true;
      }
    }

    return {
      lines,
      partialLine: this.currentLine,
      truncated: this.truncated,
    };
  }

  public finish(): LineParserResult {
    this.pendingCarriageReturn = false;
    return {
      lines: [],
      partialLine: this.currentLine,
      truncated: this.truncated,
    };
  }

  public clear(): void {
    this.currentLine = "";
    this.pendingCarriageReturn = false;
    this.truncated = false;
  }

  public get partialLine(): string {
    return this.currentLine;
  }

  public get hasTruncatedLine(): boolean {
    return this.truncated;
  }
}
