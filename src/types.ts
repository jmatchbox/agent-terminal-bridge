export type CaptureState =
  | "disabled"
  | "waiting"
  | "armed"
  | "capturing"
  | "unavailable"
  | "stale"
  | "error";

export interface SessionMetadata {
  readonly terminalId: string;
  readonly name: string;
  readonly terminalTitle: string;
  readonly captureEnabled: boolean;
  readonly state: CaptureState;
  readonly createdAt: string;
  readonly lastOutputAt: string | null;
}

export interface SessionsDocument {
  readonly version: 1;
  readonly sessions: readonly SessionMetadata[];
}

export interface OutputDocument {
  readonly version: 1;
  readonly terminalId: string;
  readonly sequence: number;
  readonly capturedAt: string;
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

export interface OutputSnapshot {
  readonly terminalId: string;
  readonly capturedAt: string;
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

export interface RuntimeDocument {
  readonly version: 1;
  readonly extensionInstanceId: string;
  readonly startedAt: string;
  readonly lastHeartbeatAt: string;
  readonly requestWatcherReady: boolean;
}
