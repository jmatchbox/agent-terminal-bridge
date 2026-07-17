import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { StreamingLineParser } from "../src/lineParser";

describe("StreamingLineParser", () => {
  it("splits LF-delimited lines and preserves a partial line", () => {
    const parser = new StreamingLineParser();
    const result = parser.push("one\ntwo\npartial");
    assert.deepEqual(result.lines, ["one", "two"]);
    assert.equal(result.partialLine, "partial");
  });

  it("handles CRLF split across chunks once", () => {
    const parser = new StreamingLineParser();
    assert.deepEqual(parser.push("one\r").lines, []);
    assert.deepEqual(parser.push("\ntwo\r\n").lines, ["one", "two"]);
  });

  it("models a lone carriage return as line overwrite", () => {
    const parser = new StreamingLineParser();
    const result = parser.push("progress 10%\rprogress 20%\r\n");
    assert.deepEqual(result.lines, ["progress 20%"]);
  });

  it("preserves serial output that uses repeated carriage returns before LF", () => {
    const parser = new StreamingLineParser();
    const result = parser.push(
      "Warning: ethernet using random MAC address\r\r\n" +
      "=> boot\r\r\n" +
      "Unknown command 'boot' - try 'help'\r\r\n",
    );
    assert.deepEqual(result.lines, [
      "Warning: ethernet using random MAC address",
      "=> boot",
      "Unknown command 'boot' - try 'help'",
    ]);
  });

  it("preserves a trailing carriage return as overwrite state across executions", () => {
    const parser = new StreamingLineParser();
    parser.push("Done\r\r");
    assert.equal(parser.finish().partialLine, "Done");
    const nextExecution = parser.push("npm test\n");
    assert.deepEqual(nextExecution.lines, ["npm test"]);
  });

  it("preserves empty lines consistently", () => {
    const parser = new StreamingLineParser();
    assert.deepEqual(parser.push("\n\n").lines, ["", ""]);
  });

  it("bounds an overlong partial line", () => {
    const parser = new StreamingLineParser(4);
    const result = parser.push("abcdef");
    assert.equal(result.partialLine, "abcd");
    assert.equal(result.truncated, true);
  });

  it("preserves unicode across chunk calls", () => {
    const parser = new StreamingLineParser();
    parser.push("測");
    const result = parser.push("試\n");
    assert.deepEqual(result.lines, ["測試"]);
  });
});
