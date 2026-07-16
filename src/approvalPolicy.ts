import { classifyRisk } from "./riskClassifier";

export type ApprovalMode = "always" | "readOnlyAutoApprove";

export interface ApprovalPolicy {
  readonly mode: ApprovalMode;
  readonly readOnlyCommandPatterns: readonly string[];
  readonly additionalDangerousCommandPatterns: readonly string[];
}

export interface ApprovalPolicyAssessment {
  readonly autoApprove: boolean;
  readonly reasons: readonly string[];
}

export const DEFAULT_READ_ONLY_COMMAND_PATTERNS: readonly string[] = [
  "(?:pwd|whoami|hostname|date|uptime|id|uname|Get-Date|Get-Location)",
  "(?:ls|dir|ps|Get-ChildItem|Get-Process)(?:\\s+[^;&|<>\\r\\n]+)?",
  "git\\s+(?:status|diff|log|show)(?:\\s+[^;&|<>\\r\\n]+)?",
  "git\\s+branch\\s+--show-current",
  "systemctl\\s+status(?:\\s+[^;&|<>\\r\\n]+)?",
  "(?:echo|printf|Write-Output)(?:\\s+[^;&|<>\\r\\n]+)?",
];

const SHELL_CONTROL_PATTERN = /(?:\r|\n|[;&|<>`(){}]|\$|%[^%\r\n]+%)/u;
const UNSAFE_READ_ONLY_OPTION_PATTERN =
  /\bgit\s+(?:diff|log|show)\b.*(?:--output(?:=|\s)|--ext-diff\b|--textconv\b)/iu;

export function evaluateApprovalPolicy(
  text: string,
  policy: ApprovalPolicy,
): ApprovalPolicyAssessment {
  if (policy.mode !== "readOnlyAutoApprove") {
    return confirmationRequired("approval-mode-always");
  }

  const command = text.trim();
  if (SHELL_CONTROL_PATTERN.test(command)) {
    return confirmationRequired("shell-control-syntax");
  }
  if (UNSAFE_READ_ONLY_OPTION_PATTERN.test(command)) {
    return confirmationRequired("unsafe-read-only-command-option");
  }
  if (classifyRisk(command).warnings.length > 0) {
    return confirmationRequired("built-in-risk-classifier");
  }

  const dangerousResult = matchesAnyPattern(
    command,
    policy.additionalDangerousCommandPatterns,
    false,
  );
  if (!dangerousResult.valid) {
    return confirmationRequired("invalid-dangerous-command-pattern");
  }
  if (dangerousResult.matches) {
    return confirmationRequired("additional-dangerous-command-pattern");
  }

  const readOnlyResult = matchesAnyPattern(
    command,
    policy.readOnlyCommandPatterns,
    true,
  );
  if (!readOnlyResult.valid) {
    return confirmationRequired("invalid-read-only-command-pattern");
  }
  if (!readOnlyResult.matches) {
    return confirmationRequired("not-in-read-only-allowlist");
  }

  return {
    autoApprove: true,
    reasons: ["read-only-allowlist-match"],
  };
}

function matchesAnyPattern(
  text: string,
  patterns: readonly string[],
  requireFullMatch: boolean,
): { readonly matches: boolean; readonly valid: boolean } {
  const compiledPatterns: RegExp[] = [];
  for (const source of patterns) {
    try {
      compiledPatterns.push(
        new RegExp(
          requireFullMatch ? "^(?:" + source + ")$" : source,
          "iu",
        ),
      );
    } catch {
      return { matches: false, valid: false };
    }
  }
  return {
    matches: compiledPatterns.some((pattern) => pattern.test(text)),
    valid: true,
  };
}

function confirmationRequired(reason: string): ApprovalPolicyAssessment {
  return {
    autoApprove: false,
    reasons: [reason],
  };
}
