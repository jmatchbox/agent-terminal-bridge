export interface RiskAssessment {
  readonly warnings: readonly string[];
}

const SECRET_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
    reason: "Private key material is not allowed in terminal input requests.",
  },
  {
    pattern: /\b(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]{16,}\b/u,
    reason: "The request appears to contain an access token or API key.",
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/u,
    reason: "The request appears to contain an AWS access key.",
  },
  {
    pattern: /\bAuthorization\s*:\s*Bearer\s+\S+/iu,
    reason: "Bearer credentials are not allowed in terminal input requests.",
  },
  {
    pattern:
      /\b(?:password|passwd|access[_-]?token|api[_-]?key|secret)\s*[:=]\s*["']?[^\s"']{8,}/iu,
    reason: "The request appears to contain a secret value.",
  },
];

export function detectSecretLikeInput(text: string): string | undefined {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.reason;
}

export function classifyRisk(text: string): RiskAssessment {
  const warnings = new Set<string>();
  const segments = text.split(/(?:\r?\n|&&|\|\||[;|])/u);
  for (const source of segments) {
    const segment = source
      .trim()
      .replace(/^(?:sudo\s+)+/iu, "")
      .toLowerCase();
    if (segment.length === 0) {
      continue;
    }
    if (/^(?:rm|dd|mkfs(?:\.[a-z0-9_-]+)?|reboot|shutdown|flash|erase|fw_setenv)\b/u.test(segment)) {
      warnings.add("The request contains a destructive or system-level command.");
    }
    if (/^systemctl\s+restart\b/u.test(segment)) {
      warnings.add("The request restarts a system service.");
    }
    if (/^(?:kill|pkill|killall)\b/u.test(segment)) {
      warnings.add("The request terminates a process.");
    }
    if (/^(?:chmod|chown)\s+-[^\s]*r\b/u.test(segment)) {
      warnings.add("The request changes permissions or ownership recursively.");
    }
    if (/^git\s+reset\s+--hard\b/u.test(segment)) {
      warnings.add("The request discards Git working tree changes.");
    }
    if (/^git\s+clean\s+-[^\s]*f/u.test(segment)) {
      warnings.add("The request deletes untracked Git files.");
    }
    if (/^(?:sh|bash|zsh|pwsh|powershell)(?:\s|$)/u.test(segment)) {
      warnings.add("The request invokes a command interpreter.");
    }
  }
  return { warnings: [...warnings] };
}
