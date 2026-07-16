import {
  countLines,
  isMultiline,
  type TerminalInputRequest,
} from "./requestProtocol";
import { classifyRisk } from "./riskClassifier";

export interface ApprovalTargetSnapshot {
  readonly terminalId: string;
  readonly name: string;
  readonly terminalTitle: string;
  readonly shellIntegrationAvailable: boolean;
  readonly shellExecutionActive: boolean;
}

export interface ApprovalPresentation {
  readonly detail: string;
  readonly lineCount: number;
  readonly multiline: boolean;
  readonly previewText: string;
}

export function createApprovalPresentation(
  request: TerminalInputRequest,
  target: ApprovalTargetSnapshot,
): ApprovalPresentation {
  const multiline = isMultiline(request.text);
  const lineCount = countLines(request.text);
  const warnings = [
    ...createShellStateWarnings(target, multiline),
    ...classifyRisk(request.text).warnings,
  ];
  const warningDetail = warnings
    .map((warning, index) => `SAFETY WARNING ${index + 1} OF ${warnings.length}: ${warning}`)
    .join("\n");
  const detail = [
    `Session: ${target.name}`,
    `Terminal title: ${target.terminalTitle}`,
    `Terminal ID: ${target.terminalId}`,
    `Requested mode: ${request.suggestedMode}`,
    `Reason: ${request.reason}`,
    `Lines: ${lineCount}`,
    "The exact immutable request snapshot is open in a read-only editor.",
    "Warnings are written as text so they do not depend on color or icons.",
    "",
    warningDetail,
    "",
    "Requested text (exact snapshot; no content is omitted):",
    request.text,
  ].join("\n");
  return Object.freeze({
    detail,
    lineCount,
    multiline,
    previewText: request.text,
  });
}

function createShellStateWarnings(
  target: ApprovalTargetSnapshot,
  multiline: boolean,
): readonly string[] {
  const warnings: string[] = [];
  if (target.shellExecutionActive) {
    warnings.push(
      "Shell integration reports an active command. Input may be consumed by that process instead of a shell prompt.",
    );
  } else if (!target.shellIntegrationAvailable) {
    warnings.push(
      "Shell integration is unavailable, so the extension cannot observe whether a command is running.",
    );
  } else {
    warnings.push(
      "No active shell execution is reported, but the extension still cannot verify an idle or empty shell prompt.",
    );
  }
  warnings.push(
    "Text is sent to the terminal's current input position. Existing typed text may be combined with it, and a password prompt, SSH session, REPL, or other process may consume it as stdin.",
  );
  warnings.push(
    "Risk detection is heuristic. Aliases, shell expansions, and script contents may hide behavior that the extension cannot classify.",
  );
  if (multiline) {
    warnings.push(
      "This is multiline input. Embedded line breaks may execute earlier lines, so Paste Only is disabled.",
    );
  }
  return warnings;
}
