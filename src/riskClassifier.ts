export interface RiskAssessment {
  readonly warnings: readonly string[];
}

const SECRET_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /-----BEGIN (?:(?:RSA |EC |OPENSSH )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/u,
    reason: "Private key material is not allowed in terminal input requests.",
  },
  {
    pattern: /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|svcacct-)?)[A-Za-z0-9_-]{16,}\b/u,
    reason: "The request appears to contain an access token or API key.",
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
    reason: "The request appears to contain an AWS access key.",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/u,
    reason: "The request appears to contain a Google API key.",
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/u,
    reason: "The request appears to contain a Slack credential.",
  },
  {
    pattern: /\b(?:npm_|sk_live_)[0-9A-Za-z_-]{16,}\b/u,
    reason: "The request appears to contain a service credential.",
  },
  {
    pattern: /\beyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\b/u,
    reason: "The request appears to contain a JSON Web Token.",
  },
  {
    pattern: /\bAuthorization\s*:\s*Bearer\s+\S+/iu,
    reason: "Bearer credentials are not allowed in terminal input requests.",
  },
  {
    pattern:
      /\b(?:password|passwd|(?:[a-z0-9]+[_-])*secret|access[_-]?token|api[_-]?key|secret[_-]?access[_-]?key|accountkey)\s*[:=]\s*["']?[^\s"']{8,}/iu,
    reason: "The request appears to contain a secret value.",
  },
  {
    pattern:
      /(?:^|\s)--(?:password|passwd|token|api-key|client-secret)(?:=|\s+)["']?[^\s"']{8,}/iu,
    reason: "The request appears to pass a secret on the command line.",
  },
  {
    pattern: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]{8,}@/iu,
    reason: "The request appears to contain credentials in a URL.",
  },
];

export function detectSecretLikeInput(text: string): string | undefined {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.reason;
}

export function classifyRisk(text: string): RiskAssessment {
  const warnings = new Set<string>();
  const segments = splitCommandSegments(text);
  for (const source of segments) {
    const segment = normalizeCommand(source);
    if (segment.length === 0) {
      continue;
    }
    if (/^(?:rm|dd|mkfs(?:\.[a-z0-9_-]+)?|reboot|shutdown|flash|erase|shred|fw_setenv|restart-computer|stop-computer)\b/u.test(segment)) {
      warnings.add("The request contains a destructive or system-level command.");
    }
    if (/^systemctl(?:\s+--?(?:user|system|no-block))*\s+restart\b/u.test(segment)) {
      warnings.add("The request restarts a system service.");
    }
    if (/^(?:kill|pkill|killall|stop-process)\b/u.test(segment)) {
      warnings.add("The request terminates a process.");
    }
    if (/^(?:chmod|chown)\b(?=.*\s(?:-[^\s]*r[^\s]*|--recursive)(?:\s|$))/u.test(segment)) {
      warnings.add("The request changes permissions or ownership recursively.");
    }
    if (/^git(?:\s+-c\s+\S+)*\s+reset\s+--hard\b/u.test(segment)) {
      warnings.add("The request discards Git working tree changes.");
    }
    if (/^git(?:\s+-c\s+\S+)*\s+clean\b(?=.*\s(?:-[^\s]*f[^\s]*|--force)(?:\s|$))/u.test(segment)) {
      warnings.add("The request deletes untracked Git files.");
    }
    if (/^(?:sh|bash|dash|fish|ksh|zsh|cmd|pwsh|powershell)(?:\s|$)/u.test(segment)) {
      warnings.add("The request invokes a command interpreter.");
    }
    if (/^(?:eval|source|invoke-expression)(?:\s|$)/u.test(segment)) {
      warnings.add("The request dynamically evaluates commands or script content.");
    }
    if (/^(?:remove-item|del|erase|rmdir)\b/u.test(segment)) {
      warnings.add("The request deletes files or directories.");
    }
    if (/^set-acl\b/u.test(segment)) {
      warnings.add("The request changes filesystem access controls.");
    }
    if (/^(?:format|format-volume|clear-disk|initialize-disk)\b/u.test(segment)) {
      warnings.add("The request contains a destructive disk or filesystem command.");
    }
  }
  return { warnings: [...warnings] };
}

function normalizeCommand(source: string): string {
  const tokens = tokenizeCommand(source);
  while (tokens.length > 0 && isEnvironmentAssignment(tokens[0] ?? "")) {
    tokens.shift();
  }
  while (tokens.length > 0) {
    const command = executableName(tokens[0] ?? "");
    if (command === "sudo") {
      tokens.shift();
      consumeOptions(
        tokens,
        new Set([
          "-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt",
          "-c", "--close-from", "-t", "--command-timeout", "-r", "--chroot",
          "-d", "--chdir",
        ]),
      );
      continue;
    }
    if (command === "env") {
      tokens.shift();
      consumeOptions(tokens, new Set(["-u", "--unset", "-c", "--chdir", "-s", "--split-string"]));
      while (tokens.length > 0 && isEnvironmentAssignment(tokens[0] ?? "")) {
        tokens.shift();
      }
      continue;
    }
    if (command === "command" || command === "builtin" || command === "nohup") {
      tokens.shift();
      consumeOptions(tokens, new Set());
      continue;
    }
    break;
  }
  if (tokens[0] !== undefined) {
    tokens[0] = executableName(tokens[0]);
  }
  return tokens.join(" ").toLowerCase();
}

function executableName(value: string): string {
  const name = value.split(/[\\/]/u).at(-1) ?? value;
  return name.replace(/\.exe$/iu, "").replace(/^[({]+/u, "");
}

function isEnvironmentAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(value);
}

function consumeOptions(
  tokens: string[],
  optionsWithValues: ReadonlySet<string>,
): void {
  while (tokens[0]?.startsWith("-") === true) {
    const option = (tokens.shift() ?? "").toLowerCase();
    if (
      optionsWithValues.has(option) &&
      !option.includes("=") &&
      tokens.length > 0
    ) {
      tokens.shift();
    }
  }
}

function tokenizeCommand(source: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else if (character.codePointAt(0) === 92 && quote === '"' && index + 1 < source.length) {
        index += 1;
        token += source[index] ?? "";
      } else {
        token += character;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (token.length > 0) {
        tokens.push(token);
        token = "";
      }
    } else {
      token += character;
    }
  }
  if (token.length > 0) {
    tokens.push(token);
  }
  return tokens;
}

function splitCommandSegments(text: string): readonly string[] {
  const segments: string[] = [];
  let segment = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const flush = (): void => {
    if (segment.trim().length > 0) {
      segments.push(segment);
    }
    segment = "";
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (escaped) {
      segment += character;
      escaped = false;
      continue;
    }
    if (
      character.codePointAt(0) === 92 &&
      quote !== "'" &&
      (text[index + 1] === "\\" || text[index + 1] === '"' || text[index + 1] === "'")
    ) {
      segment += character;
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      segment += character;
      if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      segment += character;
      continue;
    }
    if (character === ";" || character === "|" || character === "&" || character === "\n" || character === "\r") {
      flush();
      continue;
    }
    segment += character;
  }
  flush();
  return segments;
}
