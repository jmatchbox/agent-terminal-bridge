import { detectSecretLikeInput } from "./riskClassifier";
import { isTerminalId } from "./terminalId";

export type SuggestedMode = "pasteOnly" | "run";
export type RequestDecision =
  | SuggestedMode
  | "rejected"
  | "expired"
  | "invalid";

export interface TerminalInputRequest {
  readonly version: 1;
  readonly requestId: string;
  readonly terminalId: string;
  readonly operation: "sendText";
  readonly text: string;
  readonly suggestedMode: SuggestedMode;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface TerminalInputResponse {
  readonly version: 1;
  readonly requestId: string;
  readonly terminalId: string | null;
  readonly decision: RequestDecision;
  readonly completedAt: string;
  readonly message?: string;
}

export interface RequestLimits {
  readonly maxCharacters: number;
  readonly maxLines: number;
  readonly maxExpirySeconds: number;
  readonly rejectSecretLikeInput: boolean;
}

export type InvalidRequestReasonCode = "incomplete-json" | "invalid-request";

export type RequestCandidate =
  | {
      readonly kind: "valid";
      readonly request: TerminalInputRequest;
    }
  | {
      readonly kind: "invalid";
      readonly requestId: string;
      readonly terminalId: string | null;
      readonly reasonCode: InvalidRequestReasonCode;
      readonly message: string;
    };

const REQUEST_ID_PATTERN = /^req-[A-Za-z0-9_-]{1,116}$/u;
export function isSafeRequestId(value: string): boolean {
  return REQUEST_ID_PATTERN.test(value);
}

export function parseRequestDocument(
  fileRequestId: string,
  content: string,
  limits: RequestLimits,
): RequestCandidate {
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/u, "")) as unknown;
  } catch {
    return invalid(
      fileRequestId,
      null,
      "incomplete-json",
      "Request JSON is incomplete or invalid.",
    );
  }
  if (!isRecord(value)) {
    return invalid(fileRequestId, null, "invalid-request", "Request must be a JSON object.");
  }
  const suppliedTerminalId = typeof value.terminalId === "string" ? value.terminalId : null;
  const terminalId =
    suppliedTerminalId !== null && isTerminalId(suppliedTerminalId)
      ? suppliedTerminalId
      : null;
  if (value.version !== 1) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Unsupported request version.");
  }
  if (value.requestId !== fileRequestId || !isSafeRequestId(fileRequestId)) {
    return invalid(fileRequestId, terminalId, "invalid-request", "requestId must match the request filename.");
  }
  if (terminalId === null) {
    return invalid(fileRequestId, null, "invalid-request", "terminalId is invalid.");
  }
  if (value.operation !== "sendText") {
    return invalid(fileRequestId, terminalId, "invalid-request", "Unsupported request operation.");
  }
  if (typeof value.text !== "string" || value.text.trim().length === 0) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request text cannot be empty.");
  }
  if (value.text.length > limits.maxCharacters) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request text exceeds maxCharacters.");
  }
  const lineCount = countLines(value.text);
  if (lineCount > limits.maxLines) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request text exceeds maxLines.");
  }
  if (containsForbiddenControlCharacter(value.text)) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request text contains a forbidden control character.");
  }
  if (value.suggestedMode !== "pasteOnly" && value.suggestedMode !== "run") {
    return invalid(fileRequestId, terminalId, "invalid-request", "suggestedMode is invalid.");
  }
  if (typeof value.reason !== "string" || value.reason.trim().length === 0) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request reason cannot be empty.");
  }
  if (value.reason.length > 1000) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request reason is too long.");
  }
  if (typeof value.createdAt !== "string" || typeof value.expiresAt !== "string") {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request timestamps are invalid.");
  }
  const createdAt = Date.parse(value.createdAt);
  const expiresAt = Date.parse(value.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= createdAt) {
    return invalid(fileRequestId, terminalId, "invalid-request", "Request timestamps are invalid.");
  }
  if (expiresAt - createdAt > limits.maxExpirySeconds * 1000) {
    return invalid(
      fileRequestId,
      terminalId,
      "invalid-request",
      "Request expiry exceeds the configured expireSeconds limit.",
    );
  }
  if (limits.rejectSecretLikeInput) {
    const secretReason = detectSecretLikeInput(value.text);
    if (secretReason !== undefined) {
      return invalid(fileRequestId, terminalId, "invalid-request", secretReason);
    }
  }
  const request: TerminalInputRequest = Object.freeze({
    version: 1,
    requestId: fileRequestId,
    terminalId,
    operation: "sendText",
    text: value.text,
    suggestedMode: value.suggestedMode,
    reason: value.reason,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  });
  return { kind: "valid", request };
}

export function countLines(text: string): number {
  return text.split(/\r\n|\r|\n/u).length;
}

export function isMultiline(text: string): boolean {
  return countLines(text) > 1;
}

function invalid(
  requestId: string,
  terminalId: string | null,
  reasonCode: InvalidRequestReasonCode,
  message: string,
): RequestCandidate {
  return { kind: "invalid", requestId, terminalId, reasonCode, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsForbiddenControlCharacter(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code < 0x20 && character !== "\t" && character !== "\r" && character !== "\n") || code === 0x7f) {
      return true;
    }
  }
  return false;
}
