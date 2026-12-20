import type {
  CatalogModel,
  ExecutionTarget,
  HarnessHealth,
  ManagedWorkerProcess,
  ObservedTarget,
  QuotaSnapshot,
  TokenUsage,
  ToolCallStatus,
  TranscriptCompleteness,
  TranscriptEntryKind,
  TranscriptEntryRole,
  TurnError,
  TurnUnknownReason,
  UsageCost,
} from "@star/protocol";

/**
 * Protocol-agnostic handle representing the managed harness worker servicing an
 * active turn (e.g. a stdio worker process or an HTTP/SSE server lease).
 */
export type HarnessWorkerHandle = {
  readonly workerId: string;
  readonly harness: string;
  readonly harnessVersion?: string | undefined;
  readonly pid?: number | undefined;
  readonly pgid?: number | undefined;
};

export type HarnessWorkerPoolStats = {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly managedProcesses: readonly ManagedWorkerProcess[];
};

export type HarnessWorkerEvictionResult = {
  readonly evictedCount: number;
  readonly evictedPids: readonly number[];
};

export type HarnessProbeOutcome = {
  readonly health: HarnessHealth;
  readonly models: readonly CatalogModel[];
};

export type HarnessQuotaProbeOutcome =
  | {
      readonly status: "updated";
      readonly observedAt: string;
      readonly snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">;
    }
  | {
      readonly status: "no_data";
      readonly observedAt: string;
    }
  | {
      readonly status: "probe_failed";
      readonly observedAt: string;
      readonly error: string;
      readonly snapshot?:
        | Omit<QuotaSnapshot, "snapshotId" | "nodeId">
        | undefined;
    };

export type ManagedWorkerRegistration = {
  readonly workerToken: string;
  readonly env: Readonly<Record<string, string>>;
};

export type ManagedWorkerLifecycleCallbacks = {
  readonly onWorkerCreated?:
    | ((info: {
        readonly workerId: string;
        readonly harness: string;
        readonly exclusiveSessionId?: string | undefined;
        readonly supportsPerSessionEnvIdentity?: boolean | undefined;
      }) => ManagedWorkerRegistration)
    | undefined;
  readonly onWorkerAttached?:
    | ((info: {
        readonly workerId: string;
        readonly harness: string;
        readonly sessionId: string;
      }) => void)
    | undefined;
  readonly onWorkerClosed?: ((workerId: string) => void) | undefined;
};

export type HarnessTurnRequest = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly nativeSessionId?: string | undefined;
  readonly target: ExecutionTarget;
  readonly prompt: string;
  readonly cwd: string;
  readonly tracingEnabled: boolean;
  readonly allowNestedDispatch?: boolean | undefined;
  readonly managedCallerEnv?:
    | {
        readonly sessionId: string;
        readonly callerToken: string;
      }
    | undefined;
};

export type HarnessStreamEvent =
  | {
      readonly kind: "observed_target";
      readonly observedTarget: ObservedTarget;
    }
  | {
      readonly kind: "transcript_item";
      readonly harnessVersion?: string | undefined;
      readonly itemKind: TranscriptEntryKind;
      readonly role: TranscriptEntryRole;
      readonly observedAt?: string | undefined;
      readonly nativeType?: string | undefined;
      readonly nativeItemId?: string | undefined;
      readonly toolCallId?: string | undefined;
      readonly parentToolCallId?: string | undefined;
      readonly contentText?: string | undefined;
      readonly completeness: TranscriptCompleteness;
      readonly omittedBytes?: number | undefined;
      readonly summary?: string | undefined;
      readonly attachment?:
        | {
            readonly attachmentId?: string | undefined;
            readonly delivery: "inline_bytes" | "external_reference";
            readonly mediaType?: string | undefined;
            readonly originalName?: string | undefined;
            readonly bytesBase64?: string | undefined;
            readonly externalUri?: string | undefined;
          }
        | undefined;
      readonly nativePayload?: unknown;
      readonly extraFields?: Readonly<Record<string, unknown>> | undefined;
    }
  | {
      readonly kind: "tool_call";
      readonly harnessVersion?: string | undefined;
      readonly toolCallId: string;
      readonly parentToolCallId?: string | undefined;
      readonly nativeType?: string | undefined;
      readonly nativeItemId?: string | undefined;
      readonly toolName: string;
      readonly status: ToolCallStatus;
      readonly observedAt?: string | undefined;
      readonly durationMs?: number | undefined;
      readonly completeness: TranscriptCompleteness;
      readonly inputCompleteness?: TranscriptCompleteness | undefined;
      readonly allowInputUpdate?: boolean | undefined;
      readonly parentLinkOnly?: boolean | undefined;
      readonly omittedBytes?: number | undefined;
      readonly summary?: string | undefined;
      readonly inputPayload?: unknown;
      readonly outputPayload?: unknown;
      readonly outputText?: string | undefined;
      readonly nativePayload?: unknown;
    }
  | {
      readonly kind: "usage";
      readonly harnessVersion?: string | undefined;
      readonly observedAt: string;
      readonly provider?: string | undefined;
      readonly model?: string | undefined;
      readonly nativeStepId?: string | undefined;
      readonly tokens?: TokenUsage | undefined;
      readonly usageIncomplete?: boolean | undefined;
      readonly cost?: UsageCost | undefined;
      readonly nativeUsage?: unknown;
    }
  | {
      readonly kind: "quota_snapshot";
      readonly snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">;
    }
  | {
      readonly kind: "dispatch_uncertain";
      readonly reason: TurnUnknownReason;
      readonly detail: string;
      readonly observedAt?: string | undefined;
    }
  | {
      readonly kind: "trace";
      readonly phase: string;
      readonly detail?: string | undefined;
    };

export type HarnessTurnOutcome =
  | {
      readonly status: "completed" | "interrupted" | "failed" | "lost";
      readonly observedTarget?: ObservedTarget | undefined;
      readonly resultText?: string | undefined;
      readonly error?: TurnError | undefined;
      readonly nativeContextRecoverable: boolean;
      readonly hasTranscriptGap?: boolean | undefined;
    }
  | {
      readonly status: "unknown";
      readonly unknownReason: TurnUnknownReason;
      readonly unknownDetail: string;
      readonly observedTarget?: ObservedTarget | undefined;
      readonly resultText?: string | undefined;
      readonly error?: TurnError | undefined;
      readonly nativeContextRecoverable: boolean;
      readonly hasTranscriptGap?: boolean | undefined;
    };

export type ForceStopTurnWorkerResult =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "shared_refused";
      readonly blockingTurnIds: readonly string[];
    }
  | { readonly kind: "stopped"; readonly confirmed: boolean };

export type HarnessTurnRecoveryRequest = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly turnSeq: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId?: string | undefined;
  readonly promptText?: string | undefined;
  readonly cwd: string;
};

export type HarnessTurnDispatchInfo = {
  readonly nativeTurnId?: string | undefined;
};

export type HarnessAdapter = {
  readonly harness: string;
  probe(
    cwd: string,
    options?: {
      readonly refresh?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<HarnessProbeOutcome>;
  probeQuota?(options?: {
    readonly refresh?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined>;
  probeQuotaDetailed?(options?: {
    readonly refresh?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<HarnessQuotaProbeOutcome>;
  runTurn(
    request: HarnessTurnRequest,
    onEvent: (event: HarnessStreamEvent) => void,
    onWorkerAttached?: (worker: HarnessWorkerHandle) => void,
    onTurnDispatched?: (
      worker: HarnessWorkerHandle,
      dispatchInfo?: HarnessTurnDispatchInfo,
    ) => void,
    onPromptSubmitted?: (worker: HarnessWorkerHandle) => void,
  ): Promise<HarnessTurnOutcome>;
  recoverTurnOutcome?(
    request: HarnessTurnRecoveryRequest,
  ): Promise<HarnessTurnOutcome | undefined>;
  interruptTurn(turnId: string): Promise<void>;
  forceStopTurnWorker?(turnId: string): Promise<ForceStopTurnWorkerResult>;
  closeSession?(sessionId: string): Promise<void>;
  evictIdleWorkers?(maxIdleMs?: number): Promise<HarnessWorkerEvictionResult>;
  getWorkerPoolStats?(): HarnessWorkerPoolStats;
  getManagedProcessTargets?(): readonly {
    readonly pid: number;
    readonly pgid?: number | undefined;
  }[];
  getCatalogRevision?(): number;
  isCatalogMonitored?(): boolean;
  shutdown?(): Promise<void>;
};
