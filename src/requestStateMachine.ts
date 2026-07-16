import type {
  RequestCandidate,
  RequestDecision,
  SuggestedMode,
  TerminalInputRequest,
  TerminalInputResponse,
} from "./requestProtocol";

export type ApprovalDecision = SuggestedMode | "rejected";

export interface RequestStateMachineDependencies<TTarget> {
  readonly responseExists: (requestId: string) => Promise<boolean>;
  readonly resolveTarget: (terminalId: string) => TTarget | undefined;
  readonly requestApproval: (
    request: TerminalInputRequest,
    target: TTarget,
  ) => Promise<ApprovalDecision>;
  readonly isTargetCurrent: (
    terminalId: string,
    target: TTarget,
  ) => boolean;
  readonly sendText: (
    target: TTarget,
    text: string,
    addNewLine: boolean,
  ) => void;
  readonly writeResponse: (response: TerminalInputResponse) => Promise<void>;
  readonly cleanupHistory: () => Promise<void>;
  readonly completedRequestHistoryLimit?: number;
  readonly now?: () => Date;
  readonly onError?: (error: unknown) => void;
}

export class RequestStateMachine<TTarget> {
  private readonly inFlightRequestIds = new Set<string>();
  private readonly completedRequestIds = new Map<string, true>();
  private readonly completedRequestHistoryLimit: number;
  private readonly queue: RequestCandidate[] = [];
  private readonly idleResolvers = new Set<() => void>();
  private draining = false;

  public constructor(
    private readonly dependencies: RequestStateMachineDependencies<TTarget>,
  ) {
    this.completedRequestHistoryLimit = Math.max(
      1,
      Math.floor(dependencies.completedRequestHistoryLimit ?? 1000),
    );
  }

  public get pendingCount(): number {
    return this.queue.length + (this.draining ? 1 : 0);
  }

  public enqueue(candidate: RequestCandidate): boolean {
    const requestId =
      candidate.kind === "valid" ? candidate.request.requestId : candidate.requestId;
    if (
      this.inFlightRequestIds.has(requestId) ||
      this.completedRequestIds.has(requestId)
    ) {
      return false;
    }
    this.inFlightRequestIds.add(requestId);
    this.queue.push(candidate);
    void this.drain();
    return true;
  }

  public whenIdle(): Promise<void> {
    if (!this.draining && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.add(resolve);
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const candidate = this.queue.shift();
        if (candidate !== undefined) {
          await this.process(candidate);
        }
      }
    } finally {
      this.draining = false;
      for (const resolve of this.idleResolvers) {
        resolve();
      }
      this.idleResolvers.clear();
    }
  }

  private async process(candidate: RequestCandidate): Promise<void> {
    const requestId =
      candidate.kind === "valid" ? candidate.request.requestId : candidate.requestId;
    try {
      if (await this.dependencies.responseExists(requestId)) {
        return;
      }
      if (candidate.kind === "invalid") {
        await this.finalize(
          candidate.requestId,
          candidate.terminalId,
          "invalid",
          candidate.message,
        );
        return;
      }
      const request = candidate.request;
      if (this.isExpired(request)) {
        await this.finalize(request.requestId, request.terminalId, "expired");
        return;
      }
      const target = this.dependencies.resolveTarget(request.terminalId);
      if (target === undefined) {
        await this.finalize(
          request.requestId,
          request.terminalId,
          "invalid",
          "The target terminal session is not active.",
        );
        return;
      }
      let decision: ApprovalDecision | 'expired';
      try {
        decision = await this.requestApprovalBeforeExpiry(request, target);
      } catch (error: unknown) {
        this.dependencies.onError?.(error);
        await this.finalize(
          request.requestId,
          request.terminalId,
          "invalid",
          "The approval interface failed. No terminal input was sent.",
        );
        return;
      }
      if (decision === 'expired') {
        await this.finalize(request.requestId, request.terminalId, 'expired');
        return;
      }
      if (this.isExpired(request)) {
        await this.finalize(request.requestId, request.terminalId, "expired");
        return;
      }
      if (decision === "rejected") {
        await this.finalize(request.requestId, request.terminalId, "rejected");
        return;
      }
      if (!this.dependencies.isTargetCurrent(request.terminalId, target)) {
        await this.finalize(
          request.requestId,
          request.terminalId,
          "invalid",
          "The target terminal session changed before approval completed.",
        );
        return;
      }
      this.dependencies.sendText(target, request.text, decision === "run");
      await this.finalize(request.requestId, request.terminalId, decision);
    } catch (error: unknown) {
      this.dependencies.onError?.(error);
    } finally {
      this.rememberCompleted(requestId);
    }
  }

  private isExpired(request: TerminalInputRequest): boolean {
    return this.now().getTime() >= Date.parse(request.expiresAt);
  }

  private async requestApprovalBeforeExpiry(
    request: TerminalInputRequest,
    target: TTarget,
  ): Promise<ApprovalDecision | 'expired'> {
    const remainingMs = Date.parse(request.expiresAt) - this.now().getTime();
    if (remainingMs <= 0) {
      return 'expired';
    }
    let timeout: NodeJS.Timeout | undefined;
    const expiry = new Promise<'expired'>((resolve) => {
      timeout = setTimeout(() => resolve('expired'), remainingMs);
    });
    try {
      return await Promise.race([
        this.dependencies.requestApproval(request, target),
        expiry,
      ]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  }

  private async finalize(
    requestId: string,
    terminalId: string | null,
    decision: RequestDecision,
    message?: string,
  ): Promise<void> {
    await this.dependencies.writeResponse({
      version: 1,
      requestId,
      terminalId,
      decision,
      completedAt: this.now().toISOString(),
      ...(message === undefined ? {} : { message }),
    });
    await this.dependencies.cleanupHistory();
  }

  private now(): Date {
    return this.dependencies.now?.() ?? new Date();
  }

  private rememberCompleted(requestId: string): void {
    this.inFlightRequestIds.delete(requestId);
    this.completedRequestIds.delete(requestId);
    this.completedRequestIds.set(requestId, true);
    while (this.completedRequestIds.size > this.completedRequestHistoryLimit) {
      const oldest = this.completedRequestIds.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.completedRequestIds.delete(oldest);
    }
  }
}
