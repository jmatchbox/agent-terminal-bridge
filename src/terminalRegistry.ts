import { randomUUID } from "node:crypto";

import * as vscode from "vscode";

import type { CaptureState, SessionMetadata } from "./types";

export interface TerminalIdentity {
  readonly terminal: vscode.Terminal;
  readonly terminalId: string;
  readonly createdAt: string;
  name: string;
}

export class TerminalRegistry {
  private readonly identities = new Map<vscode.Terminal, TerminalIdentity>();

  public create(terminal: vscode.Terminal): TerminalIdentity {
    const existing = this.identities.get(terminal);
    if (existing !== undefined) {
      return existing;
    }
    const identity: TerminalIdentity = {
      terminal,
      terminalId: createTerminalId(),
      createdAt: new Date().toISOString(),
      name: terminal.name,
    };
    this.identities.set(terminal, identity);
    return identity;
  }

  public get(terminal: vscode.Terminal): TerminalIdentity | undefined {
    return this.identities.get(terminal);
  }

  public rename(terminal: vscode.Terminal, name: string): TerminalIdentity | undefined {
    const identity = this.identities.get(terminal);
    const normalizedName = name.trim();
    if (identity === undefined || normalizedName.length === 0) {
      return undefined;
    }
    identity.name = normalizedName.slice(0, 80);
    return identity;
  }

  public remove(terminal: vscode.Terminal): TerminalIdentity | undefined {
    const identity = this.identities.get(terminal);
    this.identities.delete(terminal);
    return identity;
  }

  public toMetadata(
    identity: TerminalIdentity,
    state: CaptureState,
    captureEnabled: boolean,
    lastOutputAt: string | null,
  ): SessionMetadata {
    return {
      terminalId: identity.terminalId,
      name: identity.name,
      terminalTitle: identity.terminal.name,
      captureEnabled,
      state,
      createdAt: identity.createdAt,
      lastOutputAt,
    };
  }
}

export function createTerminalId(): string {
  return `terminal-${randomUUID()}`;
}
