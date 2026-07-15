import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LineRingBuffer } from "../src/ringBuffer";

describe("LineRingBuffer", () => {
  it("preserves lines up to its capacity", () => {
    const buffer = new LineRingBuffer(3);
    buffer.append(["one", "two", "three"]);
    assert.deepEqual(buffer.snapshot(), {
      lines: ["one", "two", "three"],
      sequence: 3,
      truncated: false,
    });
  });

  it("retains only the newest lines after overflow", () => {
    const buffer = new LineRingBuffer(3);
    buffer.append(["one", "two", "three", "four", "five"]);
    assert.deepEqual(buffer.snapshot(), {
      lines: ["three", "four", "five"],
      sequence: 5,
      truncated: true,
    });
  });

  it("clears content and sequence state", () => {
    const buffer = new LineRingBuffer(2);
    buffer.append(["one", "two", "three"]);
    buffer.clear();
    assert.deepEqual(buffer.snapshot(), {
      lines: [],
      sequence: 0,
      truncated: false,
    });
  });

  it("rejects invalid capacity", () => {
    assert.throws(() => new LineRingBuffer(0), RangeError);
  });
});
