import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyRisk, detectSecretLikeInput } from "../src/riskClassifier";

describe("risk classifier", () => {
  it("warns for destructive command positions", () => {
    assert.ok(classifyRisk("rm -rf ./tmp").warnings.length > 0);
    assert.ok(classifyRisk("sudo git reset --hard HEAD~1").warnings.length > 0);
    assert.ok(classifyRisk("echo ok; systemctl restart mctpd").warnings.length > 0);
    assert.ok(classifyRisk("env MODE=test sudo -n rm -rf ./tmp").warnings.length > 0);
    assert.ok(classifyRisk("git -C repo reset --hard HEAD~1").warnings.length > 0);
    assert.ok(classifyRisk("git clean -d -f").warnings.length > 0);
    assert.ok(classifyRisk("chmod -v -R ./tree").warnings.length > 0);
    assert.ok(classifyRisk("systemctl --user restart mctpd").warnings.length > 0);
    assert.ok(classifyRisk("C:\\\\Windows\\\\System32\\\\shutdown.exe /s").warnings.length > 0);
    assert.ok(classifyRisk("cd data\\; rm -rf /").warnings.length > 0);
  });

  it("does not flag destructive words used as ordinary arguments", () => {
    assert.deepEqual(classifyRisk("grep kill process.log").warnings, []);
    assert.deepEqual(classifyRisk("ls firmware").warnings, []);
    assert.deepEqual(classifyRisk("echo 'rm -rf ./tmp; kill 1'").warnings, []);
  });

  it("warns when a pipeline invokes a command interpreter", () => {
    assert.ok(classifyRisk("echo payload | sh").warnings.length > 0);
  });

  it("detects representative secret formats", () => {
    assert.notEqual(detectSecretLikeInput("Authorization: Bearer abc.def.ghi"), undefined);
    assert.notEqual(
      detectSecretLikeInput("-----BEGIN OPENSSH PRIVATE KEY-----"),
      undefined,
    );
    assert.notEqual(
      detectSecretLikeInput("curl --api-key sk_live_1234567890abcdefghijkl"),
      undefined,
    );
    assert.notEqual(
      detectSecretLikeInput("https://agent:correct-horse-battery-staple@example.test"),
      undefined,
    );
    assert.notEqual(
      detectSecretLikeInput("export secret=correct-horse-battery"),
      undefined,
    );
    assert.notEqual(
      detectSecretLikeInput("db_secret=hunter2hunter2"),
      undefined,
    );
  });

  it("does not reject ordinary token-related prose", () => {
    assert.equal(detectSecretLikeInput("echo token_monitor is ready"), undefined);
    assert.equal(
      detectSecretLikeInput("550e8400-e29b-41d4-a716-446655440000"),
      undefined,
    );
    assert.equal(
      detectSecretLikeInput("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
      undefined,
    );
  });
});
