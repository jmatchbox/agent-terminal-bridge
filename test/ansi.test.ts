import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripAnsi } from "../src/ansi";

describe("stripAnsi", () => {
  it("removes SGR color sequences", () => {
    assert.equal(stripAnsi("\u001B[31mred\u001B[0m"), "red");
  });

  it("removes cursor movement sequences", () => {
    assert.equal(stripAnsi("before\u001B[2K\u001B[1Gafter"), "beforeafter");
  });

  it("removes OSC title sequences", () => {
    assert.equal(stripAnsi("\u001B]0;terminal title\u0007output"), "output");
  });

  it("preserves ordinary unicode and line endings", () => {
    assert.equal(stripAnsi("測試\r\noutput\n"), "測試\r\noutput\n");
  });
});
