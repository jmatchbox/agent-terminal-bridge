export interface RingBufferSnapshot {
  readonly lines: readonly string[];
  readonly sequence: number;
  readonly truncated: boolean;
}

export class LineRingBuffer {
  private readonly values: string[];
  private start = 0;
  private size = 0;
  private sequence = 0;
  private truncated = false;

  public constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("Ring buffer capacity must be a positive integer.");
    }
    this.values = new Array<string>(capacity);
  }

  public append(lines: readonly string[]): void {
    for (const line of lines) {
      this.sequence += 1;
      if (this.size < this.capacity) {
        const index = (this.start + this.size) % this.capacity;
        this.values[index] = line;
        this.size += 1;
      } else {
        this.values[this.start] = line;
        this.start = (this.start + 1) % this.capacity;
        this.truncated = true;
      }
    }
  }

  public clear(): void {
    this.values.fill("");
    this.start = 0;
    this.size = 0;
    this.sequence = 0;
    this.truncated = false;
  }

  public snapshot(): RingBufferSnapshot {
    const lines: string[] = [];
    for (let offset = 0; offset < this.size; offset += 1) {
      const value = this.values[(this.start + offset) % this.capacity];
      if (value !== undefined) {
        lines.push(value);
      }
    }
    return {
      lines,
      sequence: this.sequence,
      truncated: this.truncated,
    };
  }
}
