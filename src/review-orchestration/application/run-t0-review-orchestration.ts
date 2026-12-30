import { createHash } from 'crypto';
import {
  prDescriptionContract,
  type GeneratedPrDescription,
} from '../../control-plane/generated/review-action-v2/companion-contracts';
import {
  createReviewOrchestrationState,
  evolveReviewOrchestration,
  ReviewOrchestrationEventType,
  ReviewOrchestrationPhase,
  type ReviewOrchestrationState,
} from '../domain';
import {
  ReviewEvidenceLookupKind,
  ReviewInvocationFailureClass,
  ReviewInvocationLeaseAcquireOutcomeStatus,
  ReviewPublicationRequestOutcomeStatus,
  ReviewPublicationUnavailableFact,
  ReviewPublicationState,
  ReviewInvestigationRecordingMode,
  ReviewInvestigationDiagnosticOutcome,
  ReviewTaskKind,
  RestoredReviewExecutionState,
  RestoredReviewWorkSlotState,
  type AcceptedReviewObservation,
  type AcceptedReviewWorkSlotEvidence,
  type CurrentReviewProjectionBuilderPort,
  type ContextDependencyReplayPort,
  type PreparedReviewInvocationPort,
  type PrDescriptionGenerationPort,
  type PreparedReviewInvocation,
  type ProviderInvocationManifest,
  type PersistedUnattachedReviewManifest,
  type ProviderInvocationManifestAssemblerPort,
  type ReviewActionV2ControlPlanePort,
  type ReviewContextAttestationPort,
  type ReviewExecutionAdmission,
  type ReviewInvocationLease,
  type ReviewInvocationDiagnosticsPort,
  type ReviewInvocationFailureClassifierPort,
  type ReviewInvocationFailureContext,
  type ReviewInvocationFailureScope,
  type ReviewInvocationLeaseSupervisorPort,
  type ReviewInvestigationRecordingPort,
  type ReviewInvestigationDiagnosticsPort,
  type ReviewOidcTokenPort,
  type ReviewOrchestrationClockPort,
  type ReviewOrchestrationDelayPort,
  type ReviewOrchestrationIdentityPort,
  type ReviewProtocolLimits,
  type ReviewRevisionGuardPort,
  type ReviewRevisionFacts,
  type ReviewObservationPayload,
  type ReviewRunAuthorization,
  type ReviewMemoryAdmissionPort,
  type RestoredReviewExecution,
  type RestoredReviewWorkSlot,
  type ReviewWorkSlotPlan,
} from './review-orchestration-ports';
import type { ReviewPromptCoverageManifest } from '../domain';
import { RetryableReviewContextInspectionFailure } from './review-context-inspection-failure';
import {
  ReviewInvocationConfigurationMismatchError,
  ReviewInvocationConfigurationMismatchReason,
} from './review-invocation-failure';
import {
  ReviewInvestigationDeferredSignal,
  ReviewInvestigationLegacyFallbackSignal,
} from '../../review-investigation/application/run-investigation-work-slot';
import type { MergeGateConclusion } from '../../review-projection/domain';
import type { ExecutionDeadline } from '../../review-execution/domain/execution-deadline';
import {
  providerQuotaSkippedVotes,
  type ProviderQuota,
} from '../../review-execution/domain/provider-quota';

export enum ReviewOrchestrationResultStatus {
  Completed = 'completed',
  PartialCompleted = 'partial_completed',
  Superseded = 'superseded',
  Cancelled = 'cancelled',
  PublicationNotApplied = 'publication_not_applied',
  PublicationStale = 'publication_stale',
  PublicationUnavailable = 'publication_unavailable',
  Failed = 'failed',
}

const MAX_PRE_EXECUTION_AUTHORIZATION_TTL_MS = 6 * 60 * 60_000;
const MIN_PRE_EXECUTION_AUTHORIZATION_VALIDITY_MS =
  3 * 60 * 60_000 + 5 * 60_000;
const PUBLICATION_AUTHORIZATION_RESERVE_MS = 5 * 60_000;
const PUBLICATION_HORIZON_MULTIPLIER = 2;
const FINAL_PUBLICATION_STATUS_RESERVE_MS = 30_000;
const MIN_PUBLICATION_POLL_DELAY_MS = 1_000;

class ReviewMemoryAdmissionChangedSignal extends Error {}

export type RunT0ReviewOrchestrationCommand = {
  readonly executionId: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly reviewRevisionHash: string;
  readonly compatibilityKey: string;
  readonly planHash: string;
  readonly workSlotsCanonicalJson: string;
  readonly assignmentManifestCanonicalJson: string;
  readonly assignmentManifestHash: string;
  readonly workSlots: readonly ReviewWorkSlotPlan[];
  readonly sourceRunId: string;
  readonly sourceRunAttempt: string;
  readonly ownerIdHash: string;
  readonly allowPartial: boolean;
  readonly restoredExecution?: RestoredReviewExecution;
  /** Preserve persisted identities and one-shot/uncertain effects; never-started discovery may resume native admission. */
  readonly restoreOnly?: boolean;
};

export type ReviewOrchestrationResult = {
  readonly status: ReviewOrchestrationResultStatus;
  readonly state: ReviewOrchestrationState;
  readonly executionId?: string;
  readonly publicationAttemptId?: string;
  readonly canonicalReceiptSetHash?: string;
  readonly failureCode?: string;
  readonly unavailablePublicationFacts?: readonly ReviewPublicationUnavailableFact[];
  readonly mergeGateConclusion?: MergeGateConclusion;
};

export enum ReviewWorkSlotExhaustionReason {
  AttemptBudgetExhausted = 'attempt_budget_exhausted',
  /** An ordered fallback ended before this reviewer was needed. */
  FallbackUnused = 'fallback_unused',
  NotRunnable = 'not_runnable',
  ProviderLaneBusy = 'provider_lane_busy',
  InvestigationDeferred = 'investigation_deferred',
  RestoredTerminal = 'restored_terminal',
  DeadlineReached = 'deadline_reached',
  AdmissionLimited = 'admission_limited',
}

export type RunT0ReviewOrchestrationDependencies = {
  readonly controlPlane: ReviewActionV2ControlPlanePort;
  readonly revisionGuard: ReviewRevisionGuardPort;
  readonly oidc: ReviewOidcTokenPort;
  readonly invocationManifestAssembler: ProviderInvocationManifestAssemblerPort;
  readonly invocations: PreparedReviewInvocationPort;
  readonly memoryAdmission?: ReviewMemoryAdmissionPort;
  readonly prDescription?: PrDescriptionGenerationPort;
  readonly investigationInvocations?: PreparedReviewInvocationPort;
  readonly invocationFailureClassifier: ReviewInvocationFailureClassifierPort;
  readonly invocationDiagnostics?: ReviewInvocationDiagnosticsPort;
  readonly investigationRecording?: ReviewInvestigationRecordingPort;
  readonly resolveInvestigationRecording?: (
    workSlot: ReviewWorkSlotPlan
  ) => ReviewInvestigationRecordingPort | undefined;
  readonly investigationDiagnostics?: ReviewInvestigationDiagnosticsPort;
  readonly leaseSupervisor: ReviewInvocationLeaseSupervisorPort;
  readonly projectionBuilder: CurrentReviewProjectionBuilderPort;
  readonly contextReplay?: ContextDependencyReplayPort;
  readonly contextAttestations?: ReviewContextAttestationPort;
  readonly identities: ReviewOrchestrationIdentityPort;
  readonly clock: ReviewOrchestrationClockPort;
  readonly delay: ReviewOrchestrationDelayPort & {
    sleep(delayMs: number, signal?: AbortSignal): Promise<void>;
  };
  readonly executionDeadline?: ExecutionDeadline;
  readonly signal?: AbortSignal;
  /** One serial batch stream per exact reviewer and permits for its captured allowance. */
  readonly reviewerScheduling?: Readonly<{
    /** Ordered fallback: one reviewer at a time, the next only after a failure. */
    providerMode?: 'fallback';
    maxParallelReviewers: number;
    reviewers: readonly Readonly<{
      reviewerId: string;
      providerVoteIdentityHash: string;
      concurrencyGroupId: string;
    }>[];
    concurrencyGroups: readonly Readonly<{ id: string; maxParallel: number }>[];
  }>;
  readonly progress?: ReviewOrchestrationProgressPort;
};

export interface ReviewOrchestrationProgressPort {
  report(
    event: Readonly<
      | { type: 'initialized'; workSlots: readonly ReviewWorkSlotPlan[] }
      | { type: 'running'; workSlotId: string; attemptOrdinal: number }
      | { type: 'accepted'; workSlotId: string; attemptOrdinal: number }
      | { type: 'exhausted'; workSlotId: string }
      | { type: 'assembling' }
      | { type: 'publishing' }
    >
  ): void;
}

export class RunT0ReviewOrchestration {
  private parentCommandTail: Promise<unknown> = Promise.resolve();
  private coordinatedExecution?: ReviewExecutionAdmission;
  private runAbort?: AbortController;
  private readonly laneSignals = new Map<string, AbortSignal>();

  private failureContext(
    workSlot: ReviewWorkSlotPlan,
    invocation?: PreparedReviewInvocation
  ): ReviewInvocationFailureContext {
    const reviewer = this.dependencies.reviewerScheduling?.reviewers.find(
      (item) =>
        item.providerVoteIdentityHash === workSlot.providerVoteIdentityHash
    );
    return {
      workSlot,
      ...(invocation ? { invocation } : {}),
      ...(reviewer ?? {}),
    };
  }

  private parentLeaseCommand<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.dependencies.reviewerScheduling) return operation();
    const command = this.parentCommandTail.then(operation);
    this.parentCommandTail = command.catch(() => undefined);
    return command;
  }

  /** Only parent commands observe and advance the current stream version. */
  private async parentCommand<T>(
    input: {
      authorization: ReviewRunAuthorization;
      execution: ReviewExecutionAdmission;
      revision: ReviewRevisionFacts;
    },
    operation: (execution: ReviewExecutionAdmission) => Promise<T>
  ): Promise<T> {
    if (!this.dependencies.reviewerScheduling)
      return operation(input.execution);
    return this.parentLeaseCommand(async () => {
      const restored = await this.dependencies.controlPlane.restoreExecution({
        authorization: input.authorization,
        reviewRevisionHash: input.revision.reviewRevisionHash,
      });
      const latest = refreshExecutionAdmission(
        this.coordinatedExecution ?? input.execution,
        restored
      );
      this.coordinatedExecution = latest;
      const result = await operation(latest);
      if (
        result &&
        typeof result === 'object' &&
        'streamVersion' in result &&
        typeof result.streamVersion === 'string'
      ) {
        this.coordinatedExecution = {
          ...latest,
          streamVersion: maxVersion(latest.streamVersion, result.streamVersion),
        };
      }
      return result;
    });
  }

  constructor(
    private readonly dependencies: RunT0ReviewOrchestrationDependencies,
    private readonly maxPublicationPolls: number | null = null,
    private readonly maxBusyPollsPerProviderLane = 24,
    private readonly revisionPollIntervalMs = 5_000
  ) {
    if (
      maxPublicationPolls !== null &&
      (!Number.isSafeInteger(maxPublicationPolls) || maxPublicationPolls < 1)
    ) {
      throw new Error('review_orchestration_publication_poll_limit_invalid');
    }
    if (
      !Number.isSafeInteger(maxBusyPollsPerProviderLane) ||
      maxBusyPollsPerProviderLane < 1 ||
      maxBusyPollsPerProviderLane > 120
    ) {
      throw new Error('review_orchestration_busy_poll_limit_invalid');
    }
    if (
      !Number.isSafeInteger(revisionPollIntervalMs) ||
      revisionPollIntervalMs < 10 ||
      revisionPollIntervalMs > 60_000
    ) {
      throw new Error('review_orchestration_revision_poll_interval_invalid');
    }
  }

  async execute(
    command: RunT0ReviewOrchestrationCommand
  ): Promise<ReviewOrchestrationResult> {
    return this.executeInternal(command);
  }

  async executeAuthorized(
    command: RunT0ReviewOrchestrationCommand,
    authorization: ReviewRunAuthorization
  ): Promise<ReviewOrchestrationResult> {
    return this.executeInternal(command, authorization);
  }

  private async executeInternal(
    command: RunT0ReviewOrchestrationCommand,
    preauthorized?: ReviewRunAuthorization
  ): Promise<ReviewOrchestrationResult> {
    let state = createReviewOrchestrationState(
      command.workSlots
        .filter((slot) => slot.taskKind !== ReviewTaskKind.PrDescription)
        .map((slot) => slot.workSlotId)
    );
    let authorization: ReviewRunAuthorization | undefined;
    let execution: ReviewExecutionAdmission | undefined;
    let executionStartAttempted = false;
    let initialExecutionRestore:
      | Promise<RestoredReviewExecution | null>
      | undefined;
    const stoppedResult = async (
      status:
        | ReviewOrchestrationResultStatus.Cancelled
        | ReviewOrchestrationResultStatus.Superseded
    ): Promise<ReviewOrchestrationResult> => {
      this.dependencies.signal?.throwIfAborted();
      const currentAuthorization = authorization;
      let initialRestoredExecution: RestoredReviewExecution | null | undefined;
      let preStartRestoredExecution: RestoredReviewExecution | null = null;
      if (!execution && !command.restoredExecution && currentAuthorization) {
        // An omitted or failed restore does not prove this execution is absent.
        try {
          validateAuthorizationScope(command, currentAuthorization);
          initialExecutionRestore ??=
            this.dependencies.controlPlane.restoreExecution({
              authorization: currentAuthorization,
              reviewRevisionHash: command.reviewRevisionHash,
            });
          const restoredBeforeStart = await initialExecutionRestore;
          if (executionStartAttempted) {
            // A lost start ACK can hide work admitted after this earlier read.
            preStartRestoredExecution = restoredBeforeStart;
            initialRestoredExecution =
              await this.dependencies.controlPlane.restoreExecution({
                authorization: currentAuthorization,
                reviewRevisionHash: command.reviewRevisionHash,
              });
          } else {
            initialRestoredExecution = restoredBeforeStart;
          }
        } catch {
          this.dependencies.signal?.throwIfAborted();
        }
        this.dependencies.signal?.throwIfAborted();
      }
      let acknowledged =
        !execution &&
        !command.restoredExecution &&
        !executionStartAttempted &&
        initialRestoredExecution === null;
      let cancelledExecution = execution;
      if (!acknowledged && currentAuthorization) {
        try {
          validateAuthorizationScope(command, currentAuthorization);
          const restored =
            command.restoredExecution ?? initialRestoredExecution;
          const original =
            execution ??
            (restored
              ? {
                  executionId: restored.executionId,
                  generation: restored.generation,
                  streamVersion: restored.streamVersion,
                  executionVersion: restored.version,
                  restoredExecution: restored,
                }
              : undefined);
          if (
            !original ||
            (initialRestoredExecution &&
              initialRestoredExecution.executionId !== command.executionId) ||
            original.executionId !== original.restoredExecution.executionId ||
            original.generation !== original.restoredExecution.generation ||
            original.restoredExecution.authorizationId !==
              currentAuthorization.authorizationId ||
            original.restoredExecution.reviewRevisionHash !==
              currentAuthorization.facts.reviewRevisionHash ||
            original.restoredExecution.planHash !== command.planHash ||
            (restored &&
              (original.executionId !== restored.executionId ||
                original.generation !== restored.generation))
          )
            throw new Error('review_orchestration_cancellation_scope_mismatch');
          validateRestoredExecutionContinuity(
            preStartRestoredExecution,
            original
          );
          cancelledExecution = original;
          await confirmReviewExecutionCancellation({
            authorization: currentAuthorization,
            execution: original,
            controlPlane: this.dependencies.controlPlane,
            identities: this.dependencies.identities,
            ...(executionStartAttempted && initialRestoredExecution
              ? { restoredExecution: initialRestoredExecution }
              : {}),
            signal: this.dependencies.signal,
          });
          acknowledged = true;
        } catch {
          this.dependencies.signal?.throwIfAborted();
        }
      }
      if (!isTerminal(state.phase)) {
        state = evolveReviewOrchestration(state, {
          type: acknowledged
            ? ReviewOrchestrationEventType.Superseded
            : ReviewOrchestrationEventType.Failed,
        });
      }
      return {
        status: acknowledged ? status : ReviewOrchestrationResultStatus.Failed,
        state,
        ...(cancelledExecution
          ? { executionId: cancelledExecution.executionId }
          : {}),
        ...(acknowledged
          ? {}
          : { failureCode: 'review_orchestration_cancellation_unconfirmed' }),
      };
    };

    try {
      this.dependencies.signal?.throwIfAborted();
      validateCommand(command);
      authorization =
        preauthorized ??
        (await this.dependencies.controlPlane.authorize({
          oidcToken: await this.dependencies.oidc.getToken(),
        }));
      validateAuthorizationScope(command, authorization);
      validatePlanAgainstLimits(command.workSlots, authorization.limits);
      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.Authorized,
      });

      const admittedRevision =
        await this.dependencies.revisionGuard.loadCurrentRevision();
      if (admittedRevision.pullRequestState === 'closed') {
        return await stoppedResult(ReviewOrchestrationResultStatus.Cancelled);
      }
      if (!sameRevision(admittedRevision, command)) {
        return await stoppedResult(ReviewOrchestrationResultStatus.Superseded);
      }
      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.RevisionConfirmed,
      });

      const preExecutionRenewal = await this.renewAuthorization({
        authorization,
        command,
        phase: 'pre-execution',
        requestedTtlMs: MAX_PRE_EXECUTION_AUTHORIZATION_TTL_MS,
      });
      authorization = preExecutionRenewal.authorization;
      this.assertExecutionDeadlineAvailable();
      const preExecutionRemainingMs = this.executionDeadlineRemainingMs();
      const preExecutionRequiredValidityMs = Math.min(
        MIN_PRE_EXECUTION_AUTHORIZATION_VALIDITY_MS,
        preExecutionRemainingMs === Infinity
          ? Infinity
          : safeAddMilliseconds(
              preExecutionRemainingMs,
              PUBLICATION_AUTHORIZATION_RESERVE_MS
            )
      );
      if (
        preExecutionRenewal.validForMsAtResponse <
        preExecutionRequiredValidityMs
      ) {
        throw new Error(
          'review_orchestration_execution_authorization_window_insufficient'
        );
      }

      const comparisonBaselineRequest = {
        authorization,
        reviewRevisionHash: command.reviewRevisionHash,
      };
      initialExecutionRestore = this.dependencies.controlPlane.restoreExecution(
        {
          authorization,
          reviewRevisionHash: command.reviewRevisionHash,
        }
      );
      const [, restoredExecution, comparisonBaseline] = await Promise.all([
        this.dependencies.controlPlane.restoreSnapshot({
          authorization,
          reviewRevisionHash: command.reviewRevisionHash,
        }),
        initialExecutionRestore,
        Promise.resolve()
          .then(
            () =>
              this.dependencies.controlPlane.restoreComparisonBaseline?.(
                comparisonBaselineRequest
              ) ?? null
          )
          .catch(() => {
            this.dependencies.signal?.throwIfAborted();
            return null;
          }),
      ]);

      if (
        command.restoredExecution &&
        restoredExecution &&
        (restoredExecution.executionId !==
          command.restoredExecution.executionId ||
          restoredExecution.generation !==
            command.restoredExecution.generation ||
          restoredExecution.planHash !== command.planHash)
      )
        throw new Error('review_orchestration_restored_execution_drift');
      const continuingExecution = command.restoredExecution
        ? (restoredExecution ?? command.restoredExecution)
        : undefined;
      executionStartAttempted = continuingExecution === undefined;
      execution = continuingExecution
        ? {
            executionId: continuingExecution.executionId,
            generation: continuingExecution.generation,
            streamVersion: continuingExecution.streamVersion,
            executionVersion: continuingExecution.version,
            restoredExecution: continuingExecution,
          }
        : await this.dependencies.controlPlane.startExecution({
            authorization,
            idempotencyKey: this.idempotencyKey('start', [
              authorization.authorizationId,
              command.reviewRevisionHash,
              command.planHash,
            ]),
            executionId: command.executionId,
            reviewRevisionHash: command.reviewRevisionHash,
            compatibilityKey: command.compatibilityKey,
            planHash: command.planHash,
            workSlotsCanonicalJson: command.workSlotsCanonicalJson,
            assignmentManifestCanonicalJson:
              command.assignmentManifestCanonicalJson,
            assignmentManifestHash: command.assignmentManifestHash,
            workSlots: command.workSlots,
            sourceRunId: command.sourceRunId,
            sourceRunAttempt: command.sourceRunAttempt,
          });
      this.dependencies.progress?.report({
        type: 'initialized',
        workSlots: command.workSlots,
      });
      validateRestoredExecutionContinuity(restoredExecution, execution);
      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.ExecutionStarted,
      });

      const acceptedEvidence: AcceptedReviewWorkSlotEvidence[] = [];
      // Reviewer votes with a slot already exhausted by an earlier attempt.
      const restoredExhaustedVotes = new Set<string>();
      const exhaustedWorkSlotIds: string[] = [];
      const exhaustedWorkSlotReasons = new Map<
        string,
        ReviewWorkSlotExhaustionReason
      >();
      const busyPollsByProviderLane = new Map<string, number>();
      let admissionLimited = false;
      const restoredSlots = new Map(
        execution.restoredExecution.workSlots.map((slot) => [
          slot.workSlotId,
          slot,
        ])
      );
      const descriptionSlots = command.workSlots.filter(
        (slot) => slot.taskKind === ReviewTaskKind.PrDescription
      );
      if (
        descriptionSlots.length > 1 ||
        descriptionSlots.some(
          (slot) => slot.required || slot.attemptBudget !== 1
        )
      )
        throw new Error('review_orchestration_description_plan_invalid');
      this.coordinatedExecution = execution;
      const terminalizeSlot = async (
        workSlotId: string,
        terminal: Parameters<
          ReviewActionV2ControlPlanePort['terminalizeWorkSlot']
        >[0]['terminal']
      ): Promise<void> => {
        const terminalizedResult = await this.parentCommand(
          {
            authorization: authorization!,
            execution: execution!,
            revision: command,
          },
          async (parentExecution) => {
            let execution = parentExecution;
            const latestExecution =
              await this.dependencies.controlPlane.restoreExecution({
                authorization: authorization!,
                reviewRevisionHash: command.reviewRevisionHash,
              });
            execution = refreshExecutionAdmission(execution!, latestExecution);
            const latestSlot = execution!.restoredExecution.workSlots.find(
              (slot) => slot.workSlotId === workSlotId
            );
            // Releasing the final provider attempt already exhausts the server slot.
            const alreadyExhausted =
              execution!.restoredExecution.state ===
                RestoredReviewExecutionState.Running &&
              latestSlot?.state === RestoredReviewWorkSlotState.Exhausted &&
              latestSlot.activeLeaseId === null;
            if (!alreadyExhausted) {
              const terminalized =
                await this.dependencies.controlPlane.terminalizeWorkSlot({
                  authorization: authorization!,
                  idempotencyKey: this.idempotencyKey('slot-terminalize', [
                    execution.executionId,
                    execution.generation,
                    workSlotId,
                    terminal.terminalState,
                    terminal.reasonCode,
                  ]),
                  execution: execution!,
                  reviewRevisionHash: command.reviewRevisionHash,
                  workSlotId,
                  terminal,
                });
              execution = {
                ...execution,
                streamVersion: terminalized.streamVersion,
              };
            }
            return { streamVersion: execution.streamVersion };
          }
        );
        execution = {
          ...execution!,
          streamVersion: maxVersion(
            execution!.streamVersion,
            terminalizedResult.streamVersion
          ),
        };
      };
      const restoredAcceptedHintFor = (workSlotId: string) => {
        const retained =
          command.restoredExecution?.persistedPlan?.unattachedAcceptedManifests?.find(
            (hint) => hint.workSlotId === workSlotId
          );
        const refreshed =
          execution!.restoredExecution.persistedPlan?.unattachedAcceptedManifests?.find(
            (hint) => hint.workSlotId === workSlotId
          );
        if (
          retained &&
          refreshed &&
          !(
            [
              'manifestCanonicalJson',
              'manifestKey',
              'providerInvocationKey',
              'providerVoteIdentityHash',
              'observationId',
              'payloadHash',
              'sourceLeaseId',
              'sourceFencingToken',
              'sourceOwnerIdHash',
            ] as const
          ).every((key) => retained[key] === refreshed[key])
        )
          throw new Error('review_orchestration_unattached_source_changed');
        return retained ?? refreshed;
      };
      const runWorkSlot = async (
        workSlot: ReviewWorkSlotPlan
      ): Promise<void> => {
        if (
          acceptedEvidence.some(
            (item) => item.workSlotId === workSlot.workSlotId
          )
        )
          return;
        const restoredSlot = restoredSlots.get(workSlot.workSlotId);
        if (!restoredSlot) {
          throw new Error('review_orchestration_restored_work_slot_missing');
        }
        const persistedSlot =
          execution!.restoredExecution.persistedPlan?.workSlots.find(
            (slot) => slot.workSlotId === workSlot.workSlotId
          );
        const restoredSatisfied =
          restoredSlot.state === RestoredReviewWorkSlotState.Satisfied;
        // A known accepted source cannot become ordinary admission or fallback.
        const restoredAcceptedHint = restoredAcceptedHintFor(
          workSlot.workSlotId
        );
        if (restoredAcceptedHint) {
          const stillUnattached =
            restoredSlot.state === RestoredReviewWorkSlotState.Exhausted &&
            restoredSlot.acceptedObservationRefId === null;
          const alreadyAttached =
            restoredSatisfied &&
            restoredSlot.acceptedObservationRefId ===
              observationRefId(
                execution!.executionId,
                workSlot.workSlotId,
                restoredAcceptedHint.observationId
              );
          const acceptedManifest =
            execution!.restoredExecution.persistedPlan?.acceptedManifests?.find(
              (manifest) => manifest.workSlotId === workSlot.workSlotId
            );
          if (
            !command.restoreOnly ||
            workSlot.taskKind !== ReviewTaskKind.FindingDiscovery ||
            workSlot.attemptBudget !== 1 ||
            persistedSlot?.nextAttemptOrdinal !== 2 ||
            restoredSlot.activeLeaseId !== null ||
            (!stillUnattached && !alreadyAttached) ||
            (alreadyAttached &&
              acceptedManifest &&
              !(
                [
                  'manifestCanonicalJson',
                  'manifestKey',
                  'providerInvocationKey',
                  'providerVoteIdentityHash',
                ] as const
              ).every(
                (key) => acceptedManifest[key] === restoredAcceptedHint[key]
              ))
          )
            throw new Error('review_orchestration_unattached_source_changed');
        }
        const lifecycleEvidenceUnavailable =
          workSlot.taskKind === ReviewTaskKind.LifecycleRevalidation &&
          (!restoredSatisfied ||
            !command.restoredExecution?.persistedPlan?.acceptedManifests?.some(
              (manifest) => manifest.workSlotId === workSlot.workSlotId
            ));
        // Pending/ordinal 1 is before any lease acquisition. Older restore
        // responses omit the ordinal; retain their native admission behavior.
        const discoveryDispatchUncertain =
          workSlot.taskKind === ReviewTaskKind.FindingDiscovery &&
          !restoredSatisfied &&
          (restoredSlot.state === RestoredReviewWorkSlotState.Leased ||
            restoredSlot.activeLeaseId !== null ||
            (persistedSlot?.nextAttemptOrdinal ?? 1) > 1);
        if (
          !restoredAcceptedHint &&
          ((command.restoreOnly &&
            (lifecycleEvidenceUnavailable || discoveryDispatchUncertain)) ||
            restoredSlot.state === RestoredReviewWorkSlotState.Exhausted ||
            restoredSlot.state === RestoredReviewWorkSlotState.Cancelled)
        ) {
          exhaustedWorkSlotIds.push(workSlot.workSlotId);
          exhaustedWorkSlotReasons.set(
            workSlot.workSlotId,
            ReviewWorkSlotExhaustionReason.RestoredTerminal
          );
          // An earlier attempt of this execution used up the reviewer's
          // required work. The server keeps no failure class, so this hands
          // over even when that attempt stopped on an admission limit.
          if (
            workSlot.required &&
            restoredSlot.state === RestoredReviewWorkSlotState.Exhausted
          )
            restoredExhaustedVotes.add(workSlot.providerVoteIdentityHash);
          state = evolveReviewOrchestration(state, {
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: workSlot.workSlotId,
          });
          return;
        }
        if (
          !restoredAcceptedHint &&
          restoredSlot.state !== RestoredReviewWorkSlotState.Satisfied &&
          !this.canStartBatch()
        ) {
          exhaustedWorkSlotIds.push(workSlot.workSlotId);
          exhaustedWorkSlotReasons.set(
            workSlot.workSlotId,
            ReviewWorkSlotExhaustionReason.DeadlineReached
          );
          state = evolveReviewOrchestration(state, {
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: workSlot.workSlotId,
          });
          return;
        }
        if (
          !restoredAcceptedHint &&
          restoredSlot.state !== RestoredReviewWorkSlotState.Satisfied &&
          this.providerLaneBusyBudgetExhausted(
            busyPollsByProviderLane.get(workSlot.providerVoteIdentityHash) ?? 0
          )
        ) {
          exhaustedWorkSlotIds.push(workSlot.workSlotId);
          exhaustedWorkSlotReasons.set(
            workSlot.workSlotId,
            ReviewWorkSlotExhaustionReason.ProviderLaneBusy
          );
          state = evolveReviewOrchestration(state, {
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: workSlot.workSlotId,
          });
          return;
        }
        await this.assertRevisionCurrent(command);
        const outcome = await this.satisfyWorkSlot({
          authorization: authorization!,
          execution: execution!,
          workSlot,
          planHash: command.planHash,
          ownerIdHash: command.ownerIdHash,
          revision: command,
          restoredSlot,
          ...(restoredAcceptedHint ? { restoredAcceptedHint } : {}),
          restoreOnly: command.restoreOnly === true,
          busyPollsByProviderLane,
          admissionLimited: this.dependencies.reviewerScheduling
            ? false
            : admissionLimited,
          onEvent: (event) => {
            state = evolveReviewOrchestration(state, event);
          },
        }).catch((error: unknown) => {
          if (
            !restoredAcceptedHint ||
            error instanceof ReviewExecutionSupersededSignal ||
            error instanceof ReviewExecutionCancelledSignal ||
            error instanceof ReviewExecutionDeadlineReachedSignal
          )
            throw error;
          this.dependencies.signal?.throwIfAborted();
          // A recovery refusal is a run failure, never a reviewer-route fallback.
          throw new Error(
            'review_orchestration_unattached_observation_unavailable'
          );
        });
        if (restoredAcceptedHint && !outcome.observation)
          throw new Error(
            'review_orchestration_unattached_observation_unavailable'
          );
        execution = {
          ...execution!,
          streamVersion: maxVersion(
            execution!.streamVersion,
            outcome.streamVersion
          ),
        };
        if (outcome.observation) {
          if (!outcome.coverageManifest) {
            throw new Error('review_orchestration_coverage_manifest_missing');
          }
          acceptedEvidence.push({
            workSlotId: workSlot.workSlotId,
            observation: outcome.observation,
            coverageManifest: outcome.coverageManifest,
            ...(outcome.relatedTargetContextCanonicalJson !== undefined
              ? {
                  relatedTargetContextCanonicalJson:
                    outcome.relatedTargetContextCanonicalJson,
                }
              : {}),
          });
          this.dependencies.progress?.report({
            type: 'accepted',
            workSlotId: workSlot.workSlotId,
            attemptOrdinal: outcome.attemptOrdinal ?? 1,
          });
        } else {
          exhaustedWorkSlotIds.push(workSlot.workSlotId);
          if (outcome.exhaustionReason) {
            exhaustedWorkSlotReasons.set(
              workSlot.workSlotId,
              outcome.exhaustionReason
            );
          }
          if (
            outcome.exhaustionReason ===
            ReviewWorkSlotExhaustionReason.AdmissionLimited
          ) {
            admissionLimited = true;
          }
          this.dependencies.progress?.report({
            type: 'exhausted',
            workSlotId: workSlot.workSlotId,
          });
          const terminal = terminalizeCommand(outcome.exhaustionReason);
          if (terminal) await terminalizeSlot(workSlot.workSlotId, terminal);
          if (
            this.dependencies.reviewerScheduling &&
            [
              ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted,
              ReviewWorkSlotExhaustionReason.AdmissionLimited,
              ReviewWorkSlotExhaustionReason.InvestigationDeferred,
            ].includes(outcome.exhaustionReason!)
          )
            throw new ReviewScopedInvocationFailure(
              'reviewer',
              new Error('review_reviewer_work_exhausted'),
              undefined,
              outcome.exhaustionReason
            );
        }
      };
      // Reviewer vote -> confirmed quota that stopped it (parallel reviewers only).
      const providerQuotaVotes = new Map<string, ProviderQuota>();
      // Ordered fallback lanes in plan order -> how each one ended.
      const fallbackOutcomes = new Map<string, FallbackLaneOutcome>();
      if (!this.dependencies.reviewerScheduling) {
        for (const slot of command.workSlots.filter(
          (slot) => slot.taskKind !== ReviewTaskKind.PrDescription
        ))
          await runWorkSlot(slot);
      } else {
        const scheduling = this.dependencies.reviewerScheduling;
        const lanes = scheduling.reviewers.map((reviewer) => ({
          ...reviewer,
          slots: command.workSlots.filter(
            (slot) =>
              slot.taskKind !== ReviewTaskKind.PrDescription &&
              slot.providerVoteIdentityHash ===
                reviewer.providerVoteIdentityHash
          ),
          abort: new AbortController(),
        }));
        if (
          !Number.isSafeInteger(scheduling.maxParallelReviewers) ||
          scheduling.maxParallelReviewers < 1 ||
          scheduling.maxParallelReviewers > 16 ||
          lanes.length > 16 ||
          new Set(lanes.map((lane) => lane.providerVoteIdentityHash)).size !==
            lanes.length ||
          command.workSlots.some(
            (slot) =>
              !lanes.some(
                (lane) =>
                  lane.providerVoteIdentityHash ===
                  slot.providerVoteIdentityHash
              )
          )
        )
          throw new Error('review_reviewer_scheduling_invalid');
        const groups = new Map(
          scheduling.concurrencyGroups.map((group) => [
            group.id,
            group.maxParallel,
          ])
        );
        if (
          lanes.some(
            (lane) =>
              !Number.isSafeInteger(groups.get(lane.concurrencyGroupId)) ||
              groups.get(lane.concurrencyGroupId)! < 1
          )
        )
          throw new Error('review_reviewer_scheduling_group_invalid');
        const busyGroups = new Map<string, number>();
        const stoppedVotes = new Set<string>();
        // Ordered fallback: why each reviewer stopped, and how each lane ended.
        const fallback = scheduling.providerMode === 'fallback';
        const stopReasons = new Map<string, ReviewerStopReason | undefined>();
        const pending = [...lanes];
        const active = new Set<Promise<void>>();
        let parentFailure: unknown;
        this.runAbort = new AbortController();
        const stopRun = () =>
          this.runAbort!.abort(this.dependencies.signal?.reason);
        this.dependencies.signal?.addEventListener('abort', stopRun, {
          once: true,
        });
        if (this.dependencies.signal?.aborted) stopRun();
        const markExhausted = (
          slot: ReviewWorkSlotPlan,
          reason = stoppedReviewerExhaustion(
            stopReasons.get(slot.providerVoteIdentityHash)
          )
        ) => {
          if (
            acceptedEvidence.some(
              (item) => item.workSlotId === slot.workSlotId
            ) ||
            exhaustedWorkSlotIds.includes(slot.workSlotId)
          )
            return;
          exhaustedWorkSlotIds.push(slot.workSlotId);
          exhaustedWorkSlotReasons.set(slot.workSlotId, reason);
          state = evolveReviewOrchestration(state, {
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: slot.workSlotId,
          });
          this.dependencies.progress?.report({
            type: 'exhausted',
            workSlotId: slot.workSlotId,
          });
        };
        try {
          // Existing accepted work is read-only recovery. Resolve it before
          // provider stops or fallback selection can discard a later slot.
          for (const slot of command.workSlots) {
            if (!restoredAcceptedHintFor(slot.workSlotId)) continue;
            this.runAbort.signal.throwIfAborted();
            await runWorkSlot(slot);
          }
          while (pending.length || active.size) {
            while (
              !parentFailure &&
              !this.runAbort.signal.aborted &&
              active.size < (fallback ? 1 : scheduling.maxParallelReviewers)
            ) {
              // The next fallback reviewer starts only after the previous one
              // stopped on a failure another reviewer can recover from.
              if (fallback && fallbackChainSettled(fallbackOutcomes)) {
                for (const lane of pending.splice(0)) {
                  for (const slot of lane.slots)
                    markExhausted(
                      slot,
                      ReviewWorkSlotExhaustionReason.FallbackUnused
                    );
                  fallbackOutcomes.set(
                    lane.providerVoteIdentityHash,
                    FallbackLaneOutcome.Unused
                  );
                }
                break;
              }
              // Choose a ready allocation before taking global capacity.
              const index = fallback
                ? pending.length > 0
                  ? 0
                  : -1
                : pending.findIndex(
                    (lane) =>
                      stoppedVotes.has(lane.providerVoteIdentityHash) ||
                      (busyGroups.get(lane.concurrencyGroupId) ?? 0) <
                        groups.get(lane.concurrencyGroupId)!
                  );
              if (index < 0) break;
              const lane = pending.splice(index, 1)[0];
              if (stoppedVotes.has(lane.providerVoteIdentityHash)) {
                for (const slot of lane.slots) markExhausted(slot);
                if (fallback)
                  fallbackOutcomes.set(
                    lane.providerVoteIdentityHash,
                    fallbackLaneOutcome(
                      reviewerCompletedRequiredWork(
                        lane.slots,
                        acceptedEvidence
                      ),
                      stopReasons.get(lane.providerVoteIdentityHash)
                    )
                  );
                continue;
              }
              busyGroups.set(
                lane.concurrencyGroupId,
                (busyGroups.get(lane.concurrencyGroupId) ?? 0) + 1
              );
              this.laneSignals.set(
                lane.providerVoteIdentityHash,
                AbortSignal.any([this.runAbort.signal, lane.abort.signal])
              );
              const worker: Promise<void> = (async () => {
                for (const slot of lane.slots) {
                  if (stoppedVotes.has(lane.providerVoteIdentityHash)) {
                    markExhausted(slot);
                    continue;
                  }
                  this.runAbort!.signal.throwIfAborted();
                  try {
                    await runWorkSlot(slot);
                  } catch (error) {
                    const scopedFailure =
                      error instanceof ReviewScopedInvocationFailure
                        ? error
                        : error instanceof
                            ReviewInvocationConfigurationMismatchError
                          ? new ReviewScopedInvocationFailure(
                              'reviewer',
                              error,
                              undefined,
                              ReviewInvocationFailureClass.ConfigurationMismatch
                            )
                          : undefined;
                    if (
                      !scopedFailure &&
                      !stoppedVotes.has(lane.providerVoteIdentityHash)
                    )
                      throw error;
                    const scope = scopedFailure?.scope ?? 'reviewer';
                    if (scope === 'run') throw error;
                    const affected =
                      scope === 'allocation'
                        ? lanes.filter(
                            (candidate) =>
                              candidate.concurrencyGroupId ===
                              lane.concurrencyGroupId
                          )
                        : [lane];
                    for (const sibling of affected) {
                      // Quota belongs to the account, so it stops the whole
                      // allocation. A reviewer stopped earlier, or with required
                      // work already lost for another reason, keeps that cause.
                      if (
                        scopedFailure?.providerQuota &&
                        !stoppedVotes.has(sibling.providerVoteIdentityHash) &&
                        !sibling.slots.some(
                          (candidate) =>
                            candidate.required &&
                            exhaustedWorkSlotIds.includes(candidate.workSlotId)
                        )
                      )
                        providerQuotaVotes.set(
                          sibling.providerVoteIdentityHash,
                          scopedFailure.providerQuota
                        );
                      if (!stoppedVotes.has(sibling.providerVoteIdentityHash))
                        stopReasons.set(
                          sibling.providerVoteIdentityHash,
                          scopedFailure?.stopReason
                        );
                      stoppedVotes.add(sibling.providerVoteIdentityHash);
                      sibling.abort.abort(error);
                    }
                    markExhausted(slot);
                  }
                }
                if (fallback)
                  fallbackOutcomes.set(
                    lane.providerVoteIdentityHash,
                    fallbackLaneOutcome(
                      reviewerCompletedRequiredWork(
                        lane.slots,
                        acceptedEvidence
                      ),
                      stopReasons.get(lane.providerVoteIdentityHash) ??
                        (restoredExhaustedVotes.has(
                          lane.providerVoteIdentityHash
                        )
                          ? ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted
                          : undefined)
                    )
                  );
              })()
                .catch((error) => {
                  parentFailure ??= error;
                  this.runAbort!.abort(error);
                })
                .finally(() => {
                  busyGroups.set(
                    lane.concurrencyGroupId,
                    busyGroups.get(lane.concurrencyGroupId)! - 1
                  );
                  active.delete(worker);
                  this.laneSignals.delete(lane.providerVoteIdentityHash);
                });
              active.add(worker);
            }
            if (!active.size) break;
            await Promise.race(active);
          }
          await Promise.allSettled(active);
          await this.parentCommandTail;
          this.dependencies.signal?.throwIfAborted();
          execution = refreshExecutionAdmission(
            this.coordinatedExecution ?? execution!,
            await this.dependencies.controlPlane.restoreExecution({
              authorization: authorization!,
              reviewRevisionHash: command.reviewRevisionHash,
            })
          );
          this.coordinatedExecution = execution;
          if (parentFailure) throw parentFailure;
        } finally {
          this.dependencies.signal?.removeEventListener('abort', stopRun);
          this.laneSignals.clear();
        }
      }

      const acceptedWorkSlotIds = new Set(
        acceptedEvidence.map((item) => item.workSlotId)
      );
      const fallbackCoverage = orderedFallbackCoverage(fallbackOutcomes);
      const quotaSkippedVotes = new Set(
        this.dependencies.reviewerScheduling?.providerMode === 'fallback'
          ? []
          : providerQuotaSkippedVotes({
              requiredWorkSlots: command.workSlots.filter(
                (slot) => slot.required
              ),
              acceptedWorkSlotIds,
              quotaVotes: new Set(providerQuotaVotes.keys()),
            })
      );
      // The server excuses only terminal slots, so close the skipped
      // reviewer's open required work first; any failure keeps it partial.
      for (const vote of quotaSkippedVotes) {
        try {
          for (const slot of command.workSlots)
            if (
              slot.required &&
              slot.providerVoteIdentityHash === vote &&
              !acceptedWorkSlotIds.has(slot.workSlotId)
            )
              await terminalizeSlot(slot.workSlotId, {
                terminalState: 'exhausted',
                reasonCode: 'attempt_budget_exhausted',
              });
        } catch {
          this.dependencies.signal?.throwIfAborted();
          quotaSkippedVotes.delete(vote);
        }
      }
      const requiredWorkSlotIds = new Set(
        command.workSlots
          .filter(
            (workSlot) =>
              workSlot.required &&
              !quotaSkippedVotes.has(workSlot.providerVoteIdentityHash) &&
              !fallbackCoverage?.excusedVotes.has(
                workSlot.providerVoteIdentityHash
              )
          )
          .map((workSlot) => workSlot.workSlotId)
      );
      const requiredExhaustedWorkSlotIds = exhaustedWorkSlotIds.filter(
        (workSlotId) => requiredWorkSlotIds.has(workSlotId)
      );
      if (requiredExhaustedWorkSlotIds.length > 0 && !command.allowPartial) {
        state = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.Failed,
        });
        return {
          status: ReviewOrchestrationResultStatus.Failed,
          state,
          executionId: execution.executionId,
          failureCode: 'required_work_exhausted',
        };
      }

      const publicationRevision =
        await this.dependencies.revisionGuard.loadCurrentRevision();
      if (publicationRevision.pullRequestState === 'closed') {
        throw new ReviewExecutionCancelledSignal();
      }
      if (!sameRevision(publicationRevision, command)) {
        await this.dependencies.controlPlane.supersedeExecution({
          authorization,
          idempotencyKey: this.idempotencyKey('supersede', [
            execution.executionId,
            execution.streamVersion,
            command.reviewRevisionHash,
          ]),
          execution,
          targetRevisionHash: publicationRevision.reviewRevisionHash,
        });
        state = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.Superseded,
        });
        return {
          status: ReviewOrchestrationResultStatus.Superseded,
          state,
          executionId: execution.executionId,
        };
      }

      const prDescription =
        !command.restoreOnly && descriptionSlots[0]
          ? await this.generatePrDescription({
              command,
              authorization,
              execution,
              workSlot: descriptionSlots[0],
              restored: restoredExecution !== null,
            })
          : undefined;
      const projection = await this.dependencies.projectionBuilder.build({
        comparisonBaseline,
        acceptedEvidence,
        exhaustedWorkSlotIds,
        exhaustedWorkSlotReasons,
        reviewRevisionHash: command.reviewRevisionHash,
        ...(prDescription ? { prDescription } : {}),
        ...(quotaSkippedVotes.size
          ? {
              providerQuotaSkippedVotes: new Map(
                [...quotaSkippedVotes].map((vote) => [
                  vote,
                  providerQuotaVotes.get(vote)!,
                ])
              ),
            }
          : {}),
        ...(fallbackCoverage
          ? {
              fallbackReviewers: {
                failedVotes: fallbackCoverage.failedVotes,
                unusedVotes: fallbackCoverage.unusedVotes,
              },
            }
          : {}),
      });
      this.dependencies.progress?.report({ type: 'assembling' });
      let partial =
        requiredExhaustedWorkSlotIds.length > 0 || !projection.coverageComplete;
      const serverExcusedCoverage =
        quotaSkippedVotes.size > 0 ||
        (fallbackCoverage?.excusedVotes.size ?? 0) > 0;
      let partialFailureCode = derivePartialFailureCode({
        requiredExhaustedWorkSlotIds,
        exhaustedWorkSlotReasons,
        projectionCoverageComplete: projection.coverageComplete,
      });
      if (partial && !command.allowPartial) {
        state = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.Failed,
        });
        return {
          status: ReviewOrchestrationResultStatus.Failed,
          state,
          executionId: execution.executionId,
          failureCode: 'required_review_coverage_incomplete',
        };
      }
      await this.assertRevisionCurrent(command);
      this.assertExecutionDeadlineAvailable(
        FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      const publicationRemainingMs = this.executionDeadlineRemainingMs();
      const publicationHorizonMs = Math.min(
        safeMultiplyMilliseconds(
          authorization.limits.maxReconciliationDurationMs,
          PUBLICATION_HORIZON_MULTIPLIER
        ),
        publicationRemainingMs === Infinity
          ? Infinity
          : safeAddMilliseconds(publicationRemainingMs, 0) -
              FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      const publicationRequiredValidityMs = safeAddMilliseconds(
        publicationHorizonMs,
        FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      const publicationRenewal = await this.renewAuthorization({
        authorization,
        command,
        phase: 'pre-publication',
        discriminator: projection.projectionHash,
        requestedTtlMs: safeAddMilliseconds(
          publicationHorizonMs,
          PUBLICATION_AUTHORIZATION_RESERVE_MS
        ),
      });
      authorization = publicationRenewal.authorization;
      const publicationRenewalReceivedAtMs = readMonotonicClockMs(
        this.dependencies.clock
      );
      if (
        publicationRenewal.validForMsAtResponse < publicationRequiredValidityMs
      ) {
        throw new Error(
          'review_orchestration_publication_authorization_window_insufficient'
        );
      }
      const latestExecution =
        await this.dependencies.controlPlane.restoreExecution({
          authorization,
          reviewRevisionHash: command.reviewRevisionHash,
        });
      execution = refreshExecutionAdmission(execution, latestExecution);
      validateProjectionAgainstLimits(projection, authorization.limits);
      this.assertExecutionDeadlineAvailable(
        FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.FinalizationStarted,
      });
      const finalized = await this.dependencies.controlPlane.finalizeExecution({
        authorization,
        idempotencyKey: this.idempotencyKey('finalize', [
          execution.executionId,
          projection.projectionHash,
        ]),
        execution,
        projection,
        // A quota skip or a fallback leaves required slots open on the
        // server, which decides from its own facts. Permit partial so a
        // disagreement still publishes, then report what it finalized.
        allowPartial: partial || serverExcusedCoverage,
      });
      if (!partial && serverExcusedCoverage) {
        const finalizedExecution =
          await this.dependencies.controlPlane.restoreExecution({
            authorization,
            reviewRevisionHash: command.reviewRevisionHash,
          });
        if (
          finalizedExecution?.state !== RestoredReviewExecutionState.Completed
        ) {
          partial = true;
          partialFailureCode = 'required_review_coverage_incomplete';
        }
      }
      await this.assertRevisionCurrent(command);
      this.assertExecutionDeadlineAvailable(
        FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      assertPublicationAuthorizationWindow({
        validForMsAtResponse: publicationRenewal.validForMsAtResponse,
        elapsedMs: elapsedMonotonicMs(
          publicationRenewalReceivedAtMs,
          readMonotonicClockMs(this.dependencies.clock)
        ),
        requiredMs: publicationRequiredValidityMs,
      });
      const publication =
        await this.dependencies.controlPlane.requestPublication({
          authorization,
          idempotencyKey: this.idempotencyKey('publication', [
            finalized.publicationPermit,
            projection.projectionHash,
          ]),
          publicationPermit: finalized.publicationPermit,
          projection,
        });
      this.dependencies.progress?.report({ type: 'publishing' });
      if (
        publication.status ===
        ReviewPublicationRequestOutcomeStatus.FactsUnavailable
      ) {
        state = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.Failed,
        });
        return {
          status: ReviewOrchestrationResultStatus.PublicationUnavailable,
          state,
          executionId: execution.executionId,
          failureCode: 'publication_facts_unavailable',
          unavailablePublicationFacts: publication.unavailableFacts,
        };
      }
      if (
        publication.status === ReviewPublicationRequestOutcomeStatus.Conflict
      ) {
        const publicationRequestedState = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.PublicationRequested,
          partial,
        });
        const conflictState = evolveReviewOrchestration(
          publicationRequestedState,
          {
            type: ReviewOrchestrationEventType.PublicationCompleted,
            partial,
          }
        );
        return {
          status: ReviewOrchestrationResultStatus.PublicationNotApplied,
          state: conflictState,
          executionId: execution.executionId,
          failureCode: 'publication_request_conflict',
        };
      }
      if (publication.status === ReviewPublicationRequestOutcomeStatus.Stale) {
        const publicationRequestedState = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.PublicationRequested,
          partial,
        });
        const staleState = evolveReviewOrchestration(
          publicationRequestedState,
          {
            type: ReviewOrchestrationEventType.PublicationCompleted,
            partial,
          }
        );
        return {
          status: ReviewOrchestrationResultStatus.PublicationStale,
          state: staleState,
          executionId: execution.executionId,
          failureCode: `publication_request_${publication.reason}`,
        };
      }
      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.PublicationRequested,
        partial,
      });

      let pollAfterMs = publication.pollAfterMs;
      const elapsedSinceRenewalMs = elapsedMonotonicMs(
        publicationRenewalReceivedAtMs,
        readMonotonicClockMs(this.dependencies.clock)
      );
      const reconciliationBudgetMs = Math.min(
        publicationHorizonMs,
        publicationRenewal.validForMsAtResponse -
          elapsedSinceRenewalMs -
          FINAL_PUBLICATION_STATUS_RESERVE_MS
      );
      if (reconciliationBudgetMs <= 0) {
        throw new Error(
          'review_orchestration_publication_authorization_window_exhausted'
        );
      }
      const publicationWindowMs = Math.min(
        safeAddMilliseconds(
          reconciliationBudgetMs,
          FINAL_PUBLICATION_STATUS_RESERVE_MS
        ),
        this.executionDeadlineRemainingMs()
      );
      if (publicationWindowMs <= 0) {
        throw new ReviewExecutionDeadlineReachedSignal();
      }
      const publicationDeadlineMs = safeAddMilliseconds(
        readMonotonicClockMs(this.dependencies.clock),
        publicationWindowMs
      );
      const publicationPollLimit = calculatePublicationPollLimit({
        hardLimit: this.maxPublicationPolls,
        reconciliationDurationMs: reconciliationBudgetMs,
      });
      for (let poll = 0; poll < publicationPollLimit; poll += 1) {
        const remainingMs =
          publicationDeadlineMs - readMonotonicClockMs(this.dependencies.clock);
        if (remainingMs <= 0) break;
        const delayMs = Math.min(
          clampPollDelay(pollAfterMs),
          Math.max(0, remainingMs - FINAL_PUBLICATION_STATUS_RESERVE_MS)
        );
        if (delayMs > 0)
          await this.dependencies.delay.sleep(
            delayMs,
            this.dependencies.signal
          );
        this.dependencies.signal?.throwIfAborted();
        const requestBudgetMs = Math.floor(
          publicationDeadlineMs - readMonotonicClockMs(this.dependencies.clock)
        );
        if (requestBudgetMs <= 0) break;
        const status =
          await this.dependencies.controlPlane.readPublicationStatus({
            authorization,
            publicationAttemptId: publication.publicationAttemptId,
            timeoutMs: requestBudgetMs,
          });
        this.dependencies.signal?.throwIfAborted();
        if (!status.terminal) {
          if (
            publicationDeadlineMs -
              readMonotonicClockMs(this.dependencies.clock) <=
            FINAL_PUBLICATION_STATUS_RESERVE_MS
          ) {
            break;
          }
          pollAfterMs = clampPollDelay(status.pollAfterMs);
          continue;
        }
        return finishPublication({
          state,
          executionId: execution.executionId,
          publicationAttemptId: publication.publicationAttemptId,
          partial,
          failureCode: partialFailureCode,
          mergeGateConclusion: projection.mergeGateConclusion,
          outcome: status.outcome,
        });
      }

      state = evolveReviewOrchestration(state, {
        type: ReviewOrchestrationEventType.Failed,
      });
      return {
        status: ReviewOrchestrationResultStatus.Failed,
        state,
        executionId: execution.executionId,
        publicationAttemptId: publication.publicationAttemptId,
        failureCode: 'publication_poll_exhausted',
      };
    } catch (error) {
      this.dependencies.signal?.throwIfAborted();
      if (error instanceof ReviewExecutionSupersededSignal) {
        if (authorization && execution) {
          await this.dependencies.controlPlane.supersedeExecution({
            authorization,
            idempotencyKey: this.idempotencyKey('supersede', [
              execution.executionId,
              execution.streamVersion,
              command.reviewRevisionHash,
              error.currentRevisionHash,
            ]),
            execution,
            targetRevisionHash: error.currentRevisionHash,
          });
        }
        if (!isTerminal(state.phase)) {
          state = evolveReviewOrchestration(state, {
            type: ReviewOrchestrationEventType.Superseded,
          });
        }
        return {
          status: ReviewOrchestrationResultStatus.Superseded,
          state,
          ...(execution ? { executionId: execution.executionId } : {}),
        };
      }
      if (
        error instanceof ReviewExecutionCancelledSignal ||
        (await this.pullRequestClosedAfterFailure())
      ) {
        return await stoppedResult(ReviewOrchestrationResultStatus.Cancelled);
      }
      if (!isTerminal(state.phase)) {
        state = evolveReviewOrchestration(state, {
          type: ReviewOrchestrationEventType.Failed,
        });
      }
      return {
        status: ReviewOrchestrationResultStatus.Failed,
        state,
        ...(execution ? { executionId: execution.executionId } : {}),
        failureCode: safeFailureCode(error),
      };
    }
  }

  private async renewAuthorization(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly command: RunT0ReviewOrchestrationCommand;
    readonly phase: string;
    readonly discriminator?: string;
    readonly requestedTtlMs: number;
  }) {
    this.dependencies.signal?.throwIfAborted();
    // T0 renewal is part of the digest-pinned v2 protocol. Downgrading after a
    // capability error would mix release contracts and can outlive authority.
    const identityParts = [
      input.authorization.authorizationId,
      input.authorization.mutationEpoch,
      input.command.executionId,
      input.command.sourceRunId,
      input.command.sourceRunAttempt,
      input.command.reviewRevisionHash,
      input.phase,
      ...(input.discriminator ? [input.discriminator] : []),
    ];
    const renewal = await this.dependencies.controlPlane.renewAuthorization({
      authorization: input.authorization,
      idempotencyKey: this.idempotencyKey('authorization-renew', identityParts),
      renewalRequestId: this.dependencies.identities.deterministicId(
        'authorization-renewal-request',
        identityParts
      ),
      oidcToken: await this.dependencies.oidc.getToken(),
      requestedTtlMs: input.requestedTtlMs,
    });
    validateAuthorizationScope(input.command, renewal.authorization);
    return renewal;
  }

  private async satisfyWorkSlot(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly planHash: string;
    readonly ownerIdHash: string;
    readonly revision: ReviewRevisionFacts;
    readonly restoredSlot: RestoredReviewWorkSlot;
    readonly restoredAcceptedHint?: PersistedUnattachedReviewManifest;
    readonly restoreOnly: boolean;
    readonly busyPollsByProviderLane: Map<string, number>;
    readonly admissionLimited: boolean;
    readonly onEvent: (event: {
      readonly type:
        | ReviewOrchestrationEventType.SlotLookupStarted
        | ReviewOrchestrationEventType.SlotLeaseAcquired
        | ReviewOrchestrationEventType.SlotSatisfied
        | ReviewOrchestrationEventType.SlotExhausted;
      readonly workSlotId: string;
    }) => void;
  }): Promise<{
    readonly observation?: AcceptedReviewObservation;
    readonly coverageManifest?: ReviewPromptCoverageManifest;
    readonly relatedTargetContextCanonicalJson?: string;
    readonly exhaustionReason?: ReviewWorkSlotExhaustionReason;
    readonly streamVersion: string;
    readonly attemptOrdinal?: number;
  }> {
    const reviewerSignal = this.laneSignals.get(
      input.workSlot.providerVoteIdentityHash
    );
    const waitSignal = reviewerSignal ?? this.dependencies.signal;
    const originalManifest =
      input.restoredAcceptedHint ??
      (input.restoredSlot.state === RestoredReviewWorkSlotState.Satisfied
        ? input.execution.restoredExecution.persistedPlan?.acceptedManifests?.find(
            (manifest) => manifest.workSlotId === input.workSlot.workSlotId
          )
        : undefined);
    let streamVersion = input.execution.streamVersion;
    let exhaustionManifest: ProviderInvocationManifest | null = null;
    let exhaustionRelatedTargetAdmission: PreparedReviewInvocation['relatedTargetAdmission'];
    let handledInvestigationOrdinal: number | null = null;
    for (
      let attemptOrdinal = 1;
      attemptOrdinal <= input.workSlot.attemptBudget;
      attemptOrdinal += 1
    ) {
      try {
        reviewerSignal?.throwIfAborted();
        this.dependencies.progress?.report({
          type: 'running',
          workSlotId: input.workSlot.workSlotId,
          attemptOrdinal,
        });
        await this.assertRevisionCurrent(input.revision);
        input.onEvent({
          type: ReviewOrchestrationEventType.SlotLookupStarted,
          workSlotId: input.workSlot.workSlotId,
        });
        const authoritativeInvocation =
          await this.dependencies.invocations.prepare({
            workSlot: input.workSlot,
            attemptOrdinal,
            executionId: input.execution.executionId,
            ...(reviewerSignal ? { signal: reviewerSignal } : {}),
            ...(originalManifest ? { originalManifest } : {}),
          });
        reviewerSignal?.throwIfAborted();
        const authoritativeManifest = originalManifest
          ? await this.dependencies.invocationManifestAssembler.assemble(
              authoritativeInvocation,
              originalManifest
            )
          : await this.dependencies.invocationManifestAssembler.assemble(
              authoritativeInvocation
            );
        validateManifest(authoritativeManifest);
        if (!isOriginalAcceptedManifest(input, authoritativeManifest))
          await this.assertMemoryEligible(authoritativeInvocation);
        if (
          authoritativeManifest.providerVoteIdentityHash !==
            input.workSlot.providerVoteIdentityHash ||
          authoritativeInvocation.workSlotId !== input.workSlot.workSlotId ||
          authoritativeInvocation.attemptOrdinal !== attemptOrdinal
        ) {
          throw new Error('review_orchestration_manifest_scope_mismatch');
        }
        const reused = await this.trySatisfyFromLookup({
          ...input,
          execution: { ...input.execution, streamVersion },
          manifest: authoritativeManifest,
          invocation: authoritativeInvocation,
        });
        if (reused) {
          return {
            observation: reused.observation,
            coverageManifest: authoritativeInvocation.coverageManifest,
            ...(authoritativeInvocation.manifestFacts
              .relatedTargetContextCanonicalJson !== undefined
              ? {
                  relatedTargetContextCanonicalJson:
                    authoritativeInvocation.manifestFacts
                      .relatedTargetContextCanonicalJson,
                }
              : {}),
            streamVersion: reused.streamVersion,
            attemptOrdinal,
          };
        }
        if (
          input.restoredSlot.state === RestoredReviewWorkSlotState.Satisfied
        ) {
          throw new Error(
            'review_orchestration_restored_observation_unavailable'
          );
        }
        if (input.admissionLimited) {
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: input.workSlot.workSlotId,
          });
          return {
            streamVersion,
            exhaustionReason: ReviewWorkSlotExhaustionReason.AdmissionLimited,
          };
        }
        if (!this.canStartInvocation(attemptOrdinal)) {
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: input.workSlot.workSlotId,
          });
          return {
            streamVersion,
            exhaustionReason: ReviewWorkSlotExhaustionReason.DeadlineReached,
          };
        }

        let investigationCandidate = null;
        // Historical snapshots lack investigation authority. A qualified server
        // context policy permits the same frozen input at its separate grant.
        const investigationMemoryAllowed =
          authoritativeInvocation.manifestFacts.memoryBundleHash == null ||
          this.dependencies.memoryAdmission?.allowsInvestigation?.() === true;
        if (!investigationMemoryAllowed)
          handledInvestigationOrdinal = attemptOrdinal;
        if (
          // A restored pending authoritative slot cannot prove that its
          // separate investigation did not already execute before the crash.
          !input.restoreOnly &&
          investigationMemoryAllowed &&
          handledInvestigationOrdinal !== attemptOrdinal &&
          !authoritativeInvocation.manifestFacts.taskKindSet.includes(
            ReviewTaskKind.LifecycleRevalidation
          )
        ) {
          try {
            investigationCandidate = await this.prepareInvestigationCandidate({
              authorization: input.authorization,
              execution: input.execution,
              workSlot: input.workSlot,
              attemptOrdinal,
              ownerIdHash: input.ownerIdHash,
              revision: input.revision,
            });
            // Memory can change before the authoritative lease is granted.
            // A retry must not repeat completed investigation provider work or
            // reuse its observation under a different memory-free manifest.
            handledInvestigationOrdinal = attemptOrdinal;
          } catch (error) {
            if (error instanceof ReviewExecutionDeadlineReachedSignal) {
              input.onEvent({
                type: ReviewOrchestrationEventType.SlotExhausted,
                workSlotId: input.workSlot.workSlotId,
              });
              return {
                streamVersion,
                exhaustionReason:
                  ReviewWorkSlotExhaustionReason.DeadlineReached,
              };
            }
            if (!(error instanceof ReviewInvestigationDeferredSignal)) {
              const scope = this.dependencies.reviewerScheduling
                ? this.dependencies.invocationFailureClassifier.scope?.(
                    error,
                    this.failureContext(input.workSlot)
                  )
                : undefined;
              if (scope) {
                // Only a confirmed provider class here lets a fallback reviewer
                // take over; any other investigation failure ends the chain.
                const failureClass =
                  this.dependencies.invocationFailureClassifier.classify(
                    error,
                    this.failureContext(input.workSlot)
                  );
                throw new ReviewScopedInvocationFailure(
                  scope,
                  error,
                  undefined,
                  failureClass === ReviewInvocationFailureClass.Retryable
                    ? undefined
                    : failureClass
                );
              }
              throw error;
            }
            this.recordInvestigationDiagnostic({
              outcome:
                ReviewInvestigationDiagnosticOutcome.AuthoritativeDeferred,
              workSlot: input.workSlot,
              attemptOrdinal,
              error,
            });
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason:
                ReviewWorkSlotExhaustionReason.InvestigationDeferred,
            };
          }
        }
        const recording = this.dependencies.resolveInvestigationRecording
          ? this.dependencies.resolveInvestigationRecording(input.workSlot)
          : this.dependencies.investigationRecording;
        const selectedInvestigationCandidate =
          investigationCandidate !== null &&
          recording?.mode === ReviewInvestigationRecordingMode.Authoritative &&
          !authoritativeInvocation.manifestFacts.taskKindSet.includes(
            ReviewTaskKind.LifecycleRevalidation
          ) &&
          (investigationCandidate.observation.findingCount > 0 ||
            (investigationCandidate.observation.qualityFlags.includes(
              'investigation_verified_clean'
            ) &&
              recording.verifiedCleanEffectsEnabled === true))
            ? investigationCandidate
            : null;
        const invocation = selectedInvestigationCandidate
          ? selectedInvestigationCandidate.invocation
          : authoritativeInvocation;
        const manifest = selectedInvestigationCandidate
          ? selectedInvestigationCandidate.manifest
          : authoritativeManifest;
        const precomputedObservation = selectedInvestigationCandidate
          ? selectedInvestigationCandidate.observation
          : null;
        exhaustionManifest = manifest;
        exhaustionRelatedTargetAdmission = invocation.relatedTargetAdmission;

        if (selectedInvestigationCandidate) {
          const reusedInvestigation = await this.trySatisfyFromLookup({
            ...input,
            execution: { ...input.execution, streamVersion },
            manifest,
            invocation,
          });
          if (reusedInvestigation) {
            return {
              observation: reusedInvestigation.observation,
              coverageManifest: invocation.coverageManifest,
              ...(invocation.manifestFacts.relatedTargetContextCanonicalJson !==
              undefined
                ? {
                    relatedTargetContextCanonicalJson:
                      invocation.manifestFacts
                        .relatedTargetContextCanonicalJson,
                  }
                : {}),
              streamVersion: reusedInvestigation.streamVersion,
            };
          }
        }

        if (!this.canStartInvocation(attemptOrdinal)) {
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: input.workSlot.workSlotId,
          });
          return {
            streamVersion,
            exhaustionReason: ReviewWorkSlotExhaustionReason.DeadlineReached,
          };
        }

        const acquireRequestId = this.identity('acquire-request', [
          input.execution.executionId,
          input.workSlot.workSlotId,
          String(attemptOrdinal),
          manifest.providerInvocationKey,
        ]);
        let lease: ReviewInvocationLease | null = null;
        let localBusyPollCount = 0;
        while (lease === null) {
          reviewerSignal?.throwIfAborted();
          await this.assertMemoryEligible(invocation);
          reviewerSignal?.throwIfAborted();
          if (!this.canStartInvocation(attemptOrdinal)) {
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason: ReviewWorkSlotExhaustionReason.DeadlineReached,
            };
          }
          const providerLaneBusyPollCount =
            input.busyPollsByProviderLane.get(
              input.workSlot.providerVoteIdentityHash
            ) ?? 0;
          if (this.providerLaneBusyBudgetExhausted(providerLaneBusyPollCount)) {
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason: ReviewWorkSlotExhaustionReason.ProviderLaneBusy,
            };
          }
          if (localBusyPollCount > 0) {
            const delayMs = this.clampProviderDelay(
              Math.min(5_000, 500 * 2 ** Math.min(localBusyPollCount - 1, 4))
            );
            if (delayMs <= 0) {
              input.onEvent({
                type: ReviewOrchestrationEventType.SlotExhausted,
                workSlotId: input.workSlot.workSlotId,
              });
              return {
                streamVersion,
                exhaustionReason:
                  ReviewWorkSlotExhaustionReason.DeadlineReached,
              };
            }
            if (waitSignal) {
              await this.dependencies.delay.sleep(delayMs, waitSignal);
            } else {
              await this.dependencies.delay.sleep(delayMs);
            }
            reviewerSignal?.throwIfAborted();
            await this.assertRevisionCurrent(input.revision);
            const joined = await this.trySatisfyFromLookup({
              ...input,
              execution: { ...input.execution, streamVersion },
              manifest,
              invocation,
            });
            if (joined) {
              return {
                observation: joined.observation,
                coverageManifest: invocation.coverageManifest,
                ...(invocation.manifestFacts
                  .relatedTargetContextCanonicalJson !== undefined
                  ? {
                      relatedTargetContextCanonicalJson:
                        invocation.manifestFacts
                          .relatedTargetContextCanonicalJson,
                    }
                  : {}),
                streamVersion: joined.streamVersion,
              };
            }
          }
          const acquire = await this.parentLeaseCommand(() => {
            // A sibling may stop this lane while its admission is queued.
            reviewerSignal?.throwIfAborted();
            return this.dependencies.controlPlane.acquireInvocationLease({
              authorization: input.authorization,
              idempotencyKey: this.idempotencyKey('lease-acquire', [
                input.execution.executionId,
                input.workSlot.workSlotId,
                acquireRequestId,
              ]),
              execution: { ...input.execution, streamVersion },
              workSlot: input.workSlot,
              manifest,
              ...(invocation.relatedTargetAdmission
                ? { relatedTargetAdmission: invocation.relatedTargetAdmission }
                : {}),
              acquireRequestId,
              ownerIdHash: input.ownerIdHash,
            });
          });
          if (
            acquire.status ===
            ReviewInvocationLeaseAcquireOutcomeStatus.Acquired
          ) {
            input.busyPollsByProviderLane.delete(
              input.workSlot.providerVoteIdentityHash
            );
            lease = acquire.lease;
            continue;
          }
          if (
            acquire.status ===
            ReviewInvocationLeaseAcquireOutcomeStatus.InputStale
          ) {
            // The server checked current memory before charging a durable
            // attempt. No lease/capability was issued for this stale manifest.
            if (
              invocation.manifestFacts.memoryBundleHash == null ||
              !this.dependencies.memoryAdmission
            ) {
              throw new Error('review_memory_stale_without_snapshot');
            }
            this.dependencies.memoryAdmission.discard();
            throw new ReviewMemoryAdmissionChangedSignal();
          }
          if (
            acquire.status === ReviewInvocationLeaseAcquireOutcomeStatus.Busy
          ) {
            input.busyPollsByProviderLane.set(
              input.workSlot.providerVoteIdentityHash,
              providerLaneBusyPollCount + 1
            );
            localBusyPollCount += 1;
            continue;
          }
          if (
            acquire.status ===
            ReviewInvocationLeaseAcquireOutcomeStatus.AttemptBudgetExhausted
          ) {
            streamVersion = await this.restoreExhaustedWorkSlot({
              authorization: input.authorization,
              execution: { ...input.execution, streamVersion },
              revision: input.revision,
              workSlot: input.workSlot,
            });
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason:
                ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted,
            };
          }
          if (
            acquire.status ===
            ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable
          ) {
            await this.assertRevisionCurrent(input.revision);
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason: ReviewWorkSlotExhaustionReason.NotRunnable,
            };
          }
        }
        try {
          reviewerSignal?.throwIfAborted();
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotLeaseAcquired,
            workSlotId: input.workSlot.workSlotId,
          });
          await this.assertRevisionCurrent(input.revision);
          reviewerSignal?.throwIfAborted();
        } catch (error) {
          await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
          throw error;
        }
        if (!this.canStartInvocation(attemptOrdinal)) {
          await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotExhausted,
            workSlotId: input.workSlot.workSlotId,
          });
          return {
            streamVersion,
            exhaustionReason: ReviewWorkSlotExhaustionReason.DeadlineReached,
          };
        }

        let observationPayload;
        let activeInvocation: Promise<ReviewObservationPayload> | undefined;
        try {
          observationPayload = await this.dependencies.leaseSupervisor.run({
            lease,
            renew: async () => {
              lease = await this.renewLease(lease!, input.ownerIdHash);
              return lease;
            },
            operation: (signal, currentLease) => {
              this.dependencies.signal?.throwIfAborted();
              activeInvocation =
                precomputedObservation === null
                  ? this.executeInvocationWithRevisionWatch({
                      invocation,
                      manifest,
                      currentLease,
                      sourceExecutionId: input.execution.executionId,
                      signal: this.laneSignals.has(
                        input.workSlot.providerVoteIdentityHash
                      )
                        ? AbortSignal.any([
                            signal,
                            this.laneSignals.get(
                              input.workSlot.providerVoteIdentityHash
                            )!,
                          ])
                        : signal,
                      revision: input.revision,
                    })
                  : Promise.resolve(precomputedObservation);
              return activeInvocation;
            },
          });
          // Preserve the completed result before a GitHub read can fail.
          // Attachment below still requires the current revision.
          this.dependencies.signal?.throwIfAborted();
          if (this.providerOperationRemainingMs() <= 0) {
            throw new ReviewExecutionDeadlineReachedSignal();
          }
        } catch (error) {
          if (this.dependencies.signal) {
            await activeInvocation?.catch(() => undefined);
            if (this.dependencies.signal.aborted) {
              await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
              this.dependencies.signal.throwIfAborted();
            }
          }
          if (
            error instanceof ReviewExecutionSupersededSignal ||
            error instanceof ReviewExecutionCancelledSignal
          ) {
            await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
            throw error;
          }
          if (error instanceof ReviewExecutionDeadlineReachedSignal) {
            await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
            input.onEvent({
              type: ReviewOrchestrationEventType.SlotExhausted,
              workSlotId: input.workSlot.workSlotId,
            });
            return {
              streamVersion,
              exhaustionReason: ReviewWorkSlotExhaustionReason.DeadlineReached,
            };
          }
          if (
            error instanceof RetryableReviewContextInspectionFailure &&
            attemptOrdinal === input.workSlot.attemptBudget &&
            invocation.manifestFacts.executionProfile !== 'context_gateway_v1'
          ) {
            observationPayload = error.currentRevisionObservation;
          } else {
            await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
            // Provider abort errors need not preserve the lane's stop reason.
            reviewerSignal?.throwIfAborted();
            const failureClass =
              this.dependencies.invocationFailureClassifier.classify(
                error,
                this.failureContext(input.workSlot, invocation)
              );
            try {
              this.dependencies.invocationDiagnostics?.recordFailure({
                invocation,
                attemptBudget: input.workSlot.attemptBudget,
                failureClass,
                error,
              });
            } catch {
              // Diagnostics must never change review retry or safety decisions.
            }
            if (this.dependencies.reviewerScheduling) {
              const context = this.failureContext(input.workSlot, invocation);
              const scope =
                this.dependencies.invocationFailureClassifier.scope?.(
                  error,
                  context
                ) ?? 'reviewer';
              if (
                scope !== 'reviewer' ||
                failureClass !== ReviewInvocationFailureClass.Retryable
              )
                throw new ReviewScopedInvocationFailure(
                  scope,
                  error,
                  failureClass ===
                    ReviewInvocationFailureClass.CapacityUnavailable
                    ? this.dependencies.invocationFailureClassifier.providerQuota?.(
                        context
                      )
                    : undefined,
                  failureClass
                );
            }
            if (
              failureClass === ReviewInvocationFailureClass.CapacityUnavailable
            ) {
              throw new ReviewProviderUnavailableSignal(
                'provider_capacity_unavailable'
              );
            }
            if (
              failureClass ===
              ReviewInvocationFailureClass.AuthenticationUnavailable
            ) {
              throw new ReviewProviderUnavailableSignal(
                'provider_authentication_unavailable'
              );
            }
            if (
              failureClass ===
              ReviewInvocationFailureClass.ConfigurationMismatch
            ) {
              throw error instanceof ReviewInvocationConfigurationMismatchError
                ? error
                : new Error('review_invocation_configuration_mismatch');
            }
            if (
              failureClass === ReviewInvocationFailureClass.AdmissionLimited
            ) {
              input.onEvent({
                type: ReviewOrchestrationEventType.SlotExhausted,
                workSlotId: input.workSlot.workSlotId,
              });
              return {
                streamVersion,
                exhaustionReason:
                  ReviewWorkSlotExhaustionReason.AdmissionLimited,
              };
            }
            // Transient provider outages span minutes; a bounded pause keeps the
            // fresh-attempt retry from burning the budget inside one blip. The
            // last attempt exhausts at once: no retry follows to pause for.
            const retryDelayMs =
              attemptOrdinal < input.workSlot.attemptBudget
                ? this.clampProviderDelay(30_000)
                : 0;
            if (retryDelayMs > 0) {
              if (waitSignal) {
                await this.dependencies.delay.sleep(retryDelayMs, waitSignal);
              } else {
                await this.dependencies.delay.sleep(retryDelayMs);
              }
            }
            continue;
          }
        }
        try {
          validateObservationAgainstLimits(
            observationPayload,
            input.authorization.limits
          );
          assertRequiredContextAttestation(
            invocation.manifestFacts.executionProfile,
            observationPayload
          );
          const completedLease = lease;
          const committed = await this.parentLeaseCommand(() =>
            this.dependencies.controlPlane.commitEvidence({
              authorization: input.authorization,
              idempotencyKey: this.idempotencyKey('evidence-commit', [
                completedLease.attemptId,
                observationPayload.payloadHash,
              ]),
              lease: completedLease,
              ownerIdHash: input.ownerIdHash,
              observation: observationPayload,
            })
          );
          await this.assertRevisionCurrent(input.revision);
          // historicalOnly only disables future cross-revision reuse. The current
          // revision can still safely publish the fresh observation after the
          // revision guard above.
          const observation: AcceptedReviewObservation = {
            ...observationPayload,
            observationId: committed.observationId,
            eligibilityPolicyVersion: committed.eligibilityPolicyVersion,
            providerKind: input.workSlot.providerKind,
            providerInvocationKey: manifest.providerInvocationKey,
            providerVoteIdentityHash: manifest.providerVoteIdentityHash,
          };
          const attached = await this.parentCommand(input, (execution) =>
            this.dependencies.controlPlane.attachObservation({
              authorization: input.authorization,
              idempotencyKey: this.idempotencyKey('attach', [
                input.execution.executionId,
                input.workSlot.workSlotId,
                observation.observationId,
              ]),
              execution,
              workSlot: input.workSlot,
              observation,
              attachmentCapability: lease!.leaseCapability,
            })
          );
          streamVersion = attached.streamVersion;
          input.onEvent({
            type: ReviewOrchestrationEventType.SlotSatisfied,
            workSlotId: input.workSlot.workSlotId,
          });
          return {
            observation,
            coverageManifest: invocation.coverageManifest,
            ...(invocation.manifestFacts.relatedTargetContextCanonicalJson !==
            undefined
              ? {
                  relatedTargetContextCanonicalJson:
                    invocation.manifestFacts.relatedTargetContextCanonicalJson,
                }
              : {}),
            streamVersion,
            attemptOrdinal,
          };
        } finally {
          await this.releaseLease(lease, input.ownerIdHash, attemptOrdinal);
        }
      } catch (error) {
        if (
          input.restoredAcceptedHint ||
          !(error instanceof ReviewMemoryAdmissionChangedSignal)
        )
          throw error;
        // No authoritative lease was granted for this stale input. Prepare a
        // memory-free prompt/manifest at the same attempt ordinal; completed
        // investigation work is not repeated or reused under the new manifest.
        attemptOrdinal -= 1;
      }
    }

    if (exhaustionManifest === null) {
      throw new Error('review_orchestration_exhaustion_manifest_missing');
    }
    streamVersion = await this.reconcileProviderAttemptExhaustion({
      authorization: input.authorization,
      execution: { ...input.execution, streamVersion },
      manifest: exhaustionManifest,
      ...(exhaustionRelatedTargetAdmission
        ? { relatedTargetAdmission: exhaustionRelatedTargetAdmission }
        : {}),
      ownerIdHash: input.ownerIdHash,
      revision: input.revision,
      workSlot: input.workSlot,
    });
    input.onEvent({
      type: ReviewOrchestrationEventType.SlotExhausted,
      workSlotId: input.workSlot.workSlotId,
    });
    return {
      streamVersion,
      exhaustionReason: ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted,
    };
  }

  private async reconcileProviderAttemptExhaustion(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly manifest: ProviderInvocationManifest;
    readonly relatedTargetAdmission?: PreparedReviewInvocation['relatedTargetAdmission'];
    readonly ownerIdHash: string;
    readonly revision: ReviewRevisionFacts;
    readonly workSlot: ReviewWorkSlotPlan;
  }): Promise<string> {
    const reviewerSignal = this.laneSignals.get(
      input.workSlot.providerVoteIdentityHash
    );
    const waitSignal = reviewerSignal ?? this.dependencies.signal;
    let manifest = input.manifest;
    let relatedTargetAdmission = input.relatedTargetAdmission;
    const busyPollBudget = this.providerLaneBusyPollBudget();
    for (
      let busyPollCount = 0;
      busyPollCount < busyPollBudget;
      busyPollCount += 1
    ) {
      reviewerSignal?.throwIfAborted();
      await this.assertRevisionCurrent(input.revision);
      const acquireRequestId = this.identity('acquire-request-exhaustion', [
        input.execution.executionId,
        input.workSlot.workSlotId,
        manifest.providerInvocationKey,
      ]);
      const acquire = await this.parentLeaseCommand(() => {
        reviewerSignal?.throwIfAborted();
        return this.dependencies.controlPlane.acquireInvocationLease({
          authorization: input.authorization,
          idempotencyKey: this.idempotencyKey('lease-acquire-exhaustion', [
            input.execution.executionId,
            input.workSlot.workSlotId,
            acquireRequestId,
          ]),
          execution: input.execution,
          workSlot: input.workSlot,
          manifest,
          ...(relatedTargetAdmission ? { relatedTargetAdmission } : {}),
          acquireRequestId,
          ownerIdHash: input.ownerIdHash,
        });
      });
      if (
        acquire.status === ReviewInvocationLeaseAcquireOutcomeStatus.InputStale
      ) {
        reviewerSignal?.throwIfAborted();
        const staleManifest = JSON.parse(manifest.manifestCanonicalJson) as {
          readonly memoryBundleHash?: unknown;
        };
        if (
          typeof staleManifest.memoryBundleHash !== 'string' ||
          !this.dependencies.memoryAdmission
        ) {
          throw new Error('review_memory_stale_without_snapshot');
        }
        this.dependencies.memoryAdmission.discard();
        // This ordinal is used only to reconcile the exhausted server slot.
        // Preparation builds a fresh identity; it never executes inference.
        const invocation = await this.dependencies.invocations.prepare({
          workSlot: input.workSlot,
          attemptOrdinal: input.workSlot.attemptBudget + 1,
          executionId: input.execution.executionId,
          ...(reviewerSignal ? { signal: reviewerSignal } : {}),
        });
        manifest =
          await this.dependencies.invocationManifestAssembler.assemble(
            invocation
          );
        validateManifest(manifest);
        relatedTargetAdmission = invocation.relatedTargetAdmission;
        const preparedManifest = JSON.parse(manifest.manifestCanonicalJson) as {
          readonly memoryBundleHash?: unknown;
        };
        if (
          invocation.manifestFacts.memoryBundleHash != null ||
          preparedManifest.memoryBundleHash != null ||
          manifest.providerVoteIdentityHash !==
            input.workSlot.providerVoteIdentityHash ||
          invocation.workSlotId !== input.workSlot.workSlotId ||
          invocation.attemptOrdinal !== input.workSlot.attemptBudget + 1
        ) {
          throw new Error('review_orchestration_manifest_scope_mismatch');
        }
        busyPollCount -= 1;
        continue;
      }
      if (
        acquire.status ===
        ReviewInvocationLeaseAcquireOutcomeStatus.AttemptBudgetExhausted
      ) {
        return this.restoreExhaustedWorkSlot(input);
      }
      if (
        acquire.status === ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable
      ) {
        throw new Error(
          'review_orchestration_attempt_budget_reconciliation_not_runnable'
        );
      }
      if (acquire.status === ReviewInvocationLeaseAcquireOutcomeStatus.Busy) {
        const delayMs = this.clampProviderDelay(
          Math.min(5_000, 500 * 2 ** Math.min(busyPollCount, 4))
        );
        if (delayMs <= 0) break;
        if (waitSignal) {
          await this.dependencies.delay.sleep(delayMs, waitSignal);
        } else {
          await this.dependencies.delay.sleep(delayMs);
        }
        continue;
      }
      if (
        acquire.status !== ReviewInvocationLeaseAcquireOutcomeStatus.Acquired
      ) {
        throw new Error(
          'review_orchestration_attempt_budget_reconciliation_status_unknown'
        );
      }
      await this.releaseLease(
        acquire.lease,
        input.ownerIdHash,
        input.workSlot.attemptBudget + 1
      );
      throw new Error(
        'review_orchestration_attempt_budget_reconciliation_drift'
      );
    }
    throw new ReviewExecutionDeadlineReachedSignal();
  }

  private async restoreExhaustedWorkSlot(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly revision: ReviewRevisionFacts;
    readonly workSlot: ReviewWorkSlotPlan;
  }): Promise<string> {
    const restored = await this.dependencies.controlPlane.restoreExecution({
      authorization: input.authorization,
      reviewRevisionHash: input.revision.reviewRevisionHash,
    });
    const refreshed = refreshExecutionAdmission(input.execution, restored);
    const restoredSlot = refreshed.restoredExecution.workSlots.find(
      (candidate) => candidate.workSlotId === input.workSlot.workSlotId
    );
    if (restoredSlot?.state !== RestoredReviewWorkSlotState.Exhausted) {
      throw new Error(
        'review_orchestration_attempt_budget_reconciliation_invalid'
      );
    }
    return refreshed.streamVersion;
  }

  private async trySatisfyFromLookup(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly planHash: string;
    readonly manifest: ProviderInvocationManifest;
    readonly invocation: PreparedReviewInvocation;
    readonly revision: ReviewRevisionFacts;
    readonly restoredSlot: RestoredReviewWorkSlot;
    readonly restoredAcceptedHint?: PersistedUnattachedReviewManifest;
    readonly onEvent: (event: {
      readonly type: ReviewOrchestrationEventType.SlotSatisfied;
      readonly workSlotId: string;
    }) => void;
  }): Promise<{
    readonly observation: AcceptedReviewObservation;
    readonly streamVersion: string;
  } | null> {
    const hint = input.restoredAcceptedHint;
    if (hint) this.assertExecutionDeadlineAvailable();
    if (hint && !isOriginalAcceptedManifest(input, input.manifest))
      throw new Error('review_orchestration_unattached_manifest_mismatch');
    if (!isOriginalAcceptedManifest(input, input.manifest))
      await this.assertMemoryEligible(input.invocation);
    if (
      input.invocation.manifestFacts.relatedTargetContextCanonicalJson !==
        undefined &&
      input.restoredSlot.state === RestoredReviewWorkSlotState.Satisfied
    ) {
      const readback =
        this.dependencies.controlPlane.readRelatedTargetAttachedObservation;
      const expectedObservationRefId =
        input.restoredSlot.acceptedObservationRefId;
      if (!readback || !expectedObservationRefId || hint)
        throw new Error('review_related_target_restore_unavailable');
      const observation = await readback.call(this.dependencies.controlPlane, {
        authorization: input.authorization,
        execution: input.execution,
        workSlot: input.workSlot,
        planHash: input.planHash,
        manifest: input.manifest,
        expectedObservationRefId,
      });
      await this.assertRevisionCurrent(input.revision);
      validateObservationAgainstLimits(observation, input.authorization.limits);
      input.onEvent({
        type: ReviewOrchestrationEventType.SlotSatisfied,
        workSlotId: input.workSlot.workSlotId,
      });
      return { observation, streamVersion: input.execution.streamVersion };
    }
    const lookup = await this.dependencies.controlPlane.lookupEvidence({
      authorization: input.authorization,
      execution: input.execution,
      workSlot: input.workSlot,
      planHash: input.planHash,
      manifest: input.manifest,
    });
    if (
      hint &&
      (lookup.kind !== ReviewEvidenceLookupKind.Hit ||
        lookup.attachment.kind !== 'same_execution' ||
        lookup.observation.observationId !== hint.observationId ||
        lookup.observation.payloadHash !== hint.payloadHash ||
        lookup.observation.providerInvocationKey !==
          hint.providerInvocationKey ||
        lookup.observation.providerVoteIdentityHash !==
          hint.providerVoteIdentityHash ||
        lookup.attachment.sourceLeaseId !== hint.sourceLeaseId ||
        lookup.attachment.sourceFencingToken !== hint.sourceFencingToken ||
        lookup.attachment.sourceOwnerIdHash !== hint.sourceOwnerIdHash)
    )
      throw new Error('review_orchestration_unattached_observation_mismatch');
    if (lookup.kind === ReviewEvidenceLookupKind.Miss) return null;

    await this.assertRevisionCurrent(input.revision);
    if (!isOriginalAcceptedManifest(input, input.manifest))
      await this.assertMemoryEligible(input.invocation);
    validateObservationAgainstLimits(
      lookup.observation,
      input.authorization.limits
    );

    let streamVersion = input.execution.streamVersion;
    if (input.restoredSlot.state === RestoredReviewWorkSlotState.Satisfied) {
      if (
        lookup.kind !== ReviewEvidenceLookupKind.Hit ||
        input.restoredSlot.acceptedObservationRefId !==
          observationRefId(
            input.execution.executionId,
            input.workSlot.workSlotId,
            lookup.observation.observationId
          )
      )
        throw new Error(
          'review_orchestration_restored_observation_identity_mismatch'
        );
    }
    if (lookup.kind === ReviewEvidenceLookupKind.ReplayRequired) {
      const replayed = await this.replayCandidate({
        authorization: input.authorization,
        execution: input.execution,
        workSlot: input.workSlot,
        revision: input.revision,
        candidate: lookup,
      });
      if (!replayed) return null;
      await this.assertRevisionCurrent(input.revision);
      if (!isOriginalAcceptedManifest(input, input.manifest))
        await this.assertMemoryEligible(input.invocation);
      const attached = await this.parentCommand(input, (execution) =>
        this.dependencies.controlPlane.attachObservation({
          authorization: input.authorization,
          idempotencyKey: this.idempotencyKey('attach-replayed', [
            input.execution.executionId,
            input.workSlot.workSlotId,
            lookup.observation.observationId,
            lookup.attestationId,
            input.revision.reviewRevisionHash,
          ]),
          execution,
          workSlot: input.workSlot,
          observation: lookup.observation,
          attachmentCapability: replayed.attachmentCapability,
        })
      );
      streamVersion = attached.streamVersion;
    } else if (
      input.restoredSlot.state === RestoredReviewWorkSlotState.Satisfied
    ) {
      if (
        input.restoredSlot.acceptedObservationRefId !==
        observationRefId(
          input.execution.executionId,
          input.workSlot.workSlotId,
          lookup.observation.observationId
        )
      ) {
        throw new Error(
          'review_orchestration_restored_observation_identity_mismatch'
        );
      }
    } else if (lookup.attachment.kind === 'exact_revision_reuse') {
      const attachment = lookup.attachment;
      const attached = await this.parentCommand(input, (execution) =>
        this.dependencies.controlPlane.attachObservation({
          authorization: input.authorization,
          idempotencyKey: this.idempotencyKey('attach', [
            input.execution.executionId,
            input.workSlot.workSlotId,
            lookup.observation.observationId,
          ]),
          execution,
          workSlot: input.workSlot,
          observation: lookup.observation,
          attachmentCapability: attachment.capability,
        })
      );
      streamVersion = attached.streamVersion;
    } else {
      const attachment = lookup.attachment;
      const adoptionExecution = this.dependencies.reviewerScheduling
        ? input.execution
        : refreshExecutionAdmission(
            input.execution,
            await this.dependencies.controlPlane.restoreExecution({
              authorization: input.authorization,
              reviewRevisionHash: input.revision.reviewRevisionHash,
            })
          );
      const adopted = await this.parentCommand(
        { ...input, execution: adoptionExecution },
        (execution) => {
          if (hint) this.assertExecutionDeadlineAvailable();
          return this.dependencies.controlPlane.adoptObservation({
            authorization: input.authorization,
            idempotencyKey: this.idempotencyKey('adopt', [
              input.execution.executionId,
              input.workSlot.workSlotId,
              lookup.observation.observationId,
              attachment.sourceLeaseId,
              attachment.sourceFencingToken,
            ]),
            execution,
            workSlot: input.workSlot,
            planHash: input.planHash,
            manifest: input.manifest,
            observation: lookup.observation,
            source: attachment,
          });
        }
      );
      streamVersion = adopted.streamVersion;
    }

    input.onEvent({
      type: ReviewOrchestrationEventType.SlotSatisfied,
      workSlotId: input.workSlot.workSlotId,
    });
    return { observation: lookup.observation, streamVersion };
  }

  private async replayCandidate(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly revision: ReviewRevisionFacts;
    readonly candidate: Extract<
      Awaited<ReturnType<ReviewActionV2ControlPlanePort['lookupEvidence']>>,
      { readonly kind: ReviewEvidenceLookupKind.ReplayRequired }
    >;
  }): Promise<{ readonly attachmentCapability: string } | null> {
    if (
      !this.dependencies.contextReplay ||
      !this.dependencies.contextAttestations
    ) {
      return null;
    }
    try {
      const replay = await this.dependencies.contextReplay.replay({
        candidate: input.candidate,
        targetRevision: input.revision,
      });
      if (!replay) return null;
      await this.assertRevisionCurrent(input.revision);
      return this.parentCommand(input, (execution) =>
        this.dependencies.contextAttestations!.commitContextReplay({
          authorization: input.authorization,
          execution,
          workSlot: input.workSlot,
          candidate: input.candidate,
          result: replay,
        })
      );
    } catch {
      return null;
    }
  }

  private async assertMemoryEligible(
    invocation: PreparedReviewInvocation
  ): Promise<void> {
    const hash = invocation.manifestFacts.memoryBundleHash;
    if (hash == null || !this.dependencies.memoryAdmission) return;
    this.dependencies.signal?.throwIfAborted();
    if (!(await this.dependencies.memoryAdmission.isEligible(hash))) {
      throw new ReviewMemoryAdmissionChangedSignal();
    }
    this.dependencies.signal?.throwIfAborted();
  }

  private async renewLease(
    lease: ReviewInvocationLease,
    ownerIdHash: string
  ): Promise<ReviewInvocationLease> {
    this.dependencies.signal?.throwIfAborted();
    const renewRequestId = this.identity('lease-renew-request', [
      lease.leaseId,
      lease.fencingToken,
      lease.expiresAt,
    ]);
    const renewed = await this.parentLeaseCommand(() =>
      this.dependencies.controlPlane.renewInvocationLease({
        idempotencyKey: this.idempotencyKey('lease-renew', [
          lease.leaseId,
          lease.fencingToken,
          renewRequestId,
        ]),
        lease,
        ownerIdHash,
        renewRequestId,
      })
    );
    if (
      renewed.leaseId !== lease.leaseId ||
      renewed.attemptId !== lease.attemptId ||
      renewed.resultReportUntil !== lease.resultReportUntil ||
      renewed.fencingToken !== lease.fencingToken ||
      (renewed.renewalCeilingReached
        ? renewed.expiresAt !== lease.expiresAt
        : Date.parse(renewed.expiresAt) <= Date.parse(lease.expiresAt))
    ) {
      throw new Error('review_orchestration_lease_renewal_drift');
    }
    return renewed;
  }

  private async assertRevisionCurrent(
    expectedRevision: ReviewRevisionFacts
  ): Promise<void> {
    this.dependencies.signal?.throwIfAborted();
    const currentRevision =
      await this.dependencies.revisionGuard.loadCurrentRevision();
    this.dependencies.signal?.throwIfAborted();
    if (currentRevision.pullRequestState === 'closed') {
      throw new ReviewExecutionCancelledSignal();
    }
    if (!sameRevisionFacts(currentRevision, expectedRevision)) {
      throw new ReviewExecutionSupersededSignal(
        currentRevision.reviewRevisionHash
      );
    }
  }

  private async pullRequestClosedAfterFailure(): Promise<boolean> {
    try {
      const currentRevision =
        await this.dependencies.revisionGuard.loadCurrentRevision();
      this.dependencies.signal?.throwIfAborted();
      return currentRevision.pullRequestState === 'closed';
    } catch {
      this.dependencies.signal?.throwIfAborted();
      return false;
    }
  }

  private async executeInvocationWithRevisionWatch(input: {
    readonly signal: AbortSignal;
    readonly invocation: PreparedReviewInvocation;
    readonly manifest: ProviderInvocationManifest;
    readonly currentLease: () => ReviewInvocationLease;
    readonly sourceExecutionId: string;
    readonly revision: ReviewRevisionFacts;
  }): Promise<ReviewObservationPayload> {
    // A granted lease admits this immutable snapshot. Revocation affects the
    // next admission, rather than changing an already-counted invocation.
    return this.withInvocationRevisionWatch(input, (signal) =>
      this.executeLegacyInvocation(input, signal)
    );
  }

  private async withInvocationRevisionWatch<T>(
    input: {
      readonly signal: AbortSignal;
      readonly invocation: PreparedReviewInvocation;
      readonly revision: ReviewRevisionFacts;
    },
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const abort = new AbortController();
    // Joining a stopped monitor must not cancel a completed provider invocation.
    const monitorStop = new AbortController();
    const monitorSignal = AbortSignal.any([abort.signal, monitorStop.signal]);
    let stopped = false;
    const invocationSignal = this.dependencies.signal
      ? AbortSignal.any([input.signal, this.dependencies.signal])
      : input.signal;
    const relayLeaseAbort = () => abort.abort(invocationSignal.reason);
    if (invocationSignal.aborted) relayLeaseAbort();
    else
      invocationSignal.addEventListener('abort', relayLeaseAbort, {
        once: true,
      });
    const drainOnSupersession =
      input.invocation.manifestFacts.executionProfile === 'context_gateway_v1';
    const monitor = async () => {
      while (!stopped && !abort.signal.aborted) {
        const delayMs = this.clampProviderDelay(this.revisionPollIntervalMs);
        if (delayMs <= 0) {
          abort.abort(new ReviewExecutionDeadlineReachedSignal());
          return;
        }
        await this.dependencies.delay.sleep(delayMs, monitorSignal);
        if (stopped || abort.signal.aborted) return;
        if (this.providerOperationRemainingMs() <= 0) {
          abort.abort(new ReviewExecutionDeadlineReachedSignal());
          return;
        }
        try {
          await this.assertRevisionCurrent(input.revision);
        } catch (error) {
          if (
            error instanceof ReviewExecutionCancelledSignal ||
            (!drainOnSupersession &&
              error instanceof ReviewExecutionSupersededSignal)
          ) {
            abort.abort(error);
            return;
          }
        }
      }
    };
    const monitorPromise = monitor().catch((error) => {
      if (!stopped) abort.abort(error);
    });
    try {
      const observation = await operation(abort.signal);
      this.dependencies.signal?.throwIfAborted();
      if (
        abort.signal.reason instanceof ReviewExecutionCancelledSignal ||
        abort.signal.reason instanceof ReviewExecutionDeadlineReachedSignal
      ) {
        throw abort.signal.reason;
      }
      return observation;
    } catch (error) {
      if (
        abort.signal.reason instanceof ReviewExecutionSupersededSignal ||
        abort.signal.reason instanceof ReviewExecutionCancelledSignal ||
        abort.signal.reason instanceof ReviewExecutionDeadlineReachedSignal
      ) {
        throw abort.signal.reason;
      }
      throw error;
    } finally {
      stopped = true;
      monitorStop.abort();
      await monitorPromise;
      invocationSignal.removeEventListener('abort', relayLeaseAbort);
    }
  }

  private async prepareInvestigationCandidate(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly execution: ReviewExecutionAdmission;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly attemptOrdinal: number;
    readonly ownerIdHash: string;
    readonly revision: ReviewRevisionFacts;
  }): Promise<{
    readonly invocation: PreparedReviewInvocation;
    readonly manifest: ProviderInvocationManifest;
    readonly observation: ReviewObservationPayload;
  } | null> {
    const laneSignal = this.laneSignals.get(
      input.workSlot.providerVoteIdentityHash
    );
    const scopedSignal =
      laneSignal && this.dependencies.signal
        ? AbortSignal.any([laneSignal, this.dependencies.signal])
        : (laneSignal ?? this.dependencies.signal);
    const recording = this.dependencies.resolveInvestigationRecording
      ? this.dependencies.resolveInvestigationRecording(input.workSlot)
      : this.dependencies.investigationRecording;
    const invocations = this.dependencies.investigationInvocations;
    if (!recording || !invocations) return null;
    try {
      laneSignal?.throwIfAborted();
      const invocation = await invocations.prepare({
        workSlot: input.workSlot,
        attemptOrdinal: input.attemptOrdinal,
        ...(laneSignal ? { signal: laneSignal } : {}),
      });
      const manifest =
        await this.dependencies.invocationManifestAssembler.assemble(
          invocation
        );
      validateManifest(manifest);
      await this.assertMemoryEligible(invocation);
      if (
        manifest.providerVoteIdentityHash !==
          input.workSlot.providerVoteIdentityHash ||
        invocation.workSlotId !== input.workSlot.workSlotId ||
        invocation.attemptOrdinal !== input.attemptOrdinal
      ) {
        throw new Error('review_investigation_manifest_scope_mismatch');
      }
      if (!recording.supports({ workSlot: input.workSlot, invocation })) {
        return null;
      }

      scopedSignal?.throwIfAborted();
      const abort = new AbortController();
      const monitorStop = new AbortController();
      const monitorSignal = AbortSignal.any([abort.signal, monitorStop.signal]);
      const cancel = () => abort.abort(scopedSignal?.reason);
      scopedSignal?.addEventListener('abort', cancel, {
        once: true,
      });
      if (scopedSignal?.aborted) cancel();
      let stopped = false;
      const monitor = async () => {
        while (!stopped && !abort.signal.aborted) {
          const delayMs = this.clampProviderDelay(this.revisionPollIntervalMs);
          if (delayMs <= 0) {
            abort.abort(new ReviewExecutionDeadlineReachedSignal());
            return;
          }
          await this.dependencies.delay.sleep(delayMs, monitorSignal);
          if (stopped || abort.signal.aborted) return;
          if (this.providerOperationRemainingMs() <= 0) {
            abort.abort(new ReviewExecutionDeadlineReachedSignal());
            return;
          }
          try {
            await this.assertRevisionCurrent(input.revision);
          } catch (error) {
            if (
              error instanceof ReviewExecutionSupersededSignal ||
              error instanceof ReviewExecutionCancelledSignal
            ) {
              abort.abort(error);
              return;
            }
          }
        }
      };
      const monitorPromise = monitor().catch((error) => {
        if (!stopped) abort.abort(error);
      });
      try {
        await this.assertMemoryEligible(invocation);
        const observation = await recording.execute({
          authorization: input.authorization,
          execution: input.execution,
          workSlot: input.workSlot,
          invocation,
          manifest,
          ownerIdHash: input.ownerIdHash,
          sourceReviewRevisionHash: input.revision.reviewRevisionHash,
          signal: abort.signal,
        });
        scopedSignal?.throwIfAborted();
        if (
          abort.signal.reason instanceof ReviewExecutionDeadlineReachedSignal
        ) {
          throw abort.signal.reason;
        }
        return { invocation, manifest, observation };
      } catch (error) {
        if (
          abort.signal.reason instanceof ReviewExecutionSupersededSignal ||
          abort.signal.reason instanceof ReviewExecutionCancelledSignal ||
          abort.signal.reason instanceof ReviewExecutionDeadlineReachedSignal
        ) {
          throw abort.signal.reason;
        }
        throw error;
      } finally {
        stopped = true;
        monitorStop.abort();
        await monitorPromise;
        scopedSignal?.removeEventListener('abort', cancel);
      }
    } catch (error) {
      scopedSignal?.throwIfAborted();
      if (
        error instanceof ReviewExecutionSupersededSignal ||
        error instanceof ReviewExecutionCancelledSignal ||
        error instanceof ReviewExecutionDeadlineReachedSignal
      ) {
        throw error;
      }
      if (
        error instanceof ReviewInvestigationLegacyFallbackSignal ||
        recording.mode === ReviewInvestigationRecordingMode.RecordOnly
      ) {
        this.recordInvestigationDiagnostic({
          outcome: ReviewInvestigationDiagnosticOutcome.LegacyFallback,
          workSlot: input.workSlot,
          attemptOrdinal: input.attemptOrdinal,
          error,
        });
        return null;
      }
      throw error;
    }
  }

  private recordInvestigationDiagnostic(input: {
    readonly outcome: ReviewInvestigationDiagnosticOutcome;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly attemptOrdinal: number;
    readonly error: unknown;
  }): void {
    try {
      this.dependencies.investigationDiagnostics?.record({
        outcome: input.outcome,
        workSlotId: input.workSlot.workSlotId,
        attemptOrdinal: input.attemptOrdinal,
        providerKind: input.workSlot.providerKind,
        error: input.error,
      });
    } catch {
      // Diagnostics must never change investigation fallback or safety decisions.
    }
  }

  private executeLegacyInvocation(
    input: {
      readonly invocation: PreparedReviewInvocation;
      readonly manifest: ProviderInvocationManifest;
      readonly currentLease: () => ReviewInvocationLease;
      readonly sourceExecutionId: string;
      readonly revision: ReviewRevisionFacts;
    },
    signal: AbortSignal
  ): Promise<ReviewObservationPayload> {
    if (
      input.invocation.manifestFacts.executionProfile ===
      'investigation_gateway_v1'
    ) {
      throw new ReviewInvocationConfigurationMismatchError(
        ReviewInvocationConfigurationMismatchReason.InvestigationLegacyFallbackManifestMismatch
      );
    }
    return this.dependencies.invocations.execute({
      invocation: input.invocation,
      manifest: input.manifest,
      lease: input.currentLease(),
      currentLease: input.currentLease,
      sourceExecutionId: input.sourceExecutionId,
      sourceReviewRevisionHash: input.revision.reviewRevisionHash,
      signal,
    });
  }

  private async generatePrDescription(input: {
    command: RunT0ReviewOrchestrationCommand;
    authorization: ReviewRunAuthorization;
    execution: ReviewExecutionAdmission;
    workSlot: ReviewWorkSlotPlan;
    restored: boolean;
  }): Promise<GeneratedPrDescription | undefined> {
    const generator = this.dependencies.prDescription;
    if (!generator) return undefined;
    // An optional narrative is never replayed after recovery with uncertain effects.
    if (input.restored || !this.canStartInvocation(2)) {
      generator.unavailable();
      return undefined;
    }
    let lease: ReviewInvocationLease | undefined;
    let description: GeneratedPrDescription | undefined;
    let released = false;
    try {
      await this.assertRevisionCurrent(input.command);
      const invocation = await generator.prepare({
        workSlot: input.workSlot,
        attemptOrdinal: 1,
      });
      await this.assertMemoryEligible(invocation);
      const manifest =
        await this.dependencies.invocationManifestAssembler.assemble(
          invocation
        );
      validateManifest(manifest);
      if (
        invocation.workSlotId !== input.workSlot.workSlotId ||
        invocation.attemptOrdinal !== 1 ||
        invocation.manifestFacts.taskKindSet.length !== 1 ||
        invocation.manifestFacts.taskKindSet[0] !==
          ReviewTaskKind.PrDescription ||
        manifest.providerVoteIdentityHash !==
          input.workSlot.providerVoteIdentityHash
      )
        throw new Error('pr_description_manifest_scope_mismatch');
      const acquireRequestId = this.identity('description-lease-acquire', [
        input.execution.executionId,
        input.workSlot.workSlotId,
        manifest.providerInvocationKey,
      ]);
      const waitStartedAt = this.dependencies.clock.monotonicNowMs();
      let busyPollCount = 0;
      let waitedMs = 0;
      while (!lease) {
        this.dependencies.signal?.throwIfAborted();
        if (!this.canStartInvocation(2)) {
          generator.unavailable();
          return undefined;
        }
        if (busyPollCount > 0) {
          const waitRemainingMs = Math.min(
            5_000 - waitedMs,
            5_000 - (this.dependencies.clock.monotonicNowMs() - waitStartedAt)
          );
          const delayMs = this.clampProviderDelay(
            Math.min(500 * 2 ** Math.min(busyPollCount - 1, 4), waitRemainingMs)
          );
          if (delayMs <= 0) {
            generator.unavailable();
            return undefined;
          }
          await this.dependencies.delay.sleep(
            delayMs,
            this.dependencies.signal
          );
          waitedMs += delayMs;
          this.dependencies.signal?.throwIfAborted();
          await this.assertRevisionCurrent(input.command);
          if (
            waitedMs >= 5_000 ||
            this.dependencies.clock.monotonicNowMs() - waitStartedAt >= 5_000 ||
            !this.canStartInvocation(2)
          ) {
            generator.unavailable();
            return undefined;
          }
        }
        const acquired = await this.parentLeaseCommand(() =>
          this.dependencies.controlPlane.acquireInvocationLease({
            authorization: input.authorization,
            idempotencyKey: this.idempotencyKey('description-lease-acquire', [
              acquireRequestId,
            ]),
            execution: input.execution,
            workSlot: input.workSlot,
            manifest,
            acquireRequestId,
            ownerIdHash: input.command.ownerIdHash,
          })
        );
        if (
          acquired.status === ReviewInvocationLeaseAcquireOutcomeStatus.Busy
        ) {
          busyPollCount += 1;
          continue;
        }
        if (
          acquired.status !== ReviewInvocationLeaseAcquireOutcomeStatus.Acquired
        ) {
          generator.unavailable();
          return undefined;
        }
        lease = acquired.lease;
      }
      description = await this.dependencies.leaseSupervisor.run({
        lease,
        renew: async () => {
          lease = await this.renewLease(lease!, input.command.ownerIdHash);
          return lease;
        },
        operation: (signal, currentLease) =>
          this.withInvocationRevisionWatch(
            {
              signal,
              invocation,
              revision: input.command,
            },
            (watchedSignal) =>
              generator.execute({
                sourceExecutionId: input.execution.executionId,
                invocation,
                manifest,
                lease: currentLease(),
                signal: AbortSignal.any([
                  watchedSignal,
                  AbortSignal.timeout(
                    Math.max(
                      1,
                      Math.floor(
                        Math.min(
                          prDescriptionContract.deadlineMs,
                          this.providerOperationRemainingMs()
                        )
                      )
                    )
                  ),
                ]),
              })
          ),
      });
      const provenance = description.generationProvenance;
      if (
        provenance.leaseId !== lease.leaseId ||
        provenance.providerIndex !== 0 ||
        provenance.requestedModel !== invocation.requestedModel ||
        provenance.providerRequestEnvelopeHash !==
          invocation.manifestFacts.providerRequestEnvelopeHash ||
        !provenance.actualModel ||
        provenance.actualModel !== invocation.requestedModel
      )
        throw new Error('pr_description_receipt_scope_mismatch');
      await this.assertRevisionCurrent(input.command);
    } catch (error) {
      this.dependencies.signal?.throwIfAborted();
      if (
        error instanceof ReviewExecutionSupersededSignal ||
        error instanceof ReviewExecutionCancelledSignal
      )
        throw error;
      generator.unavailable();
      description = undefined;
    } finally {
      if (lease)
        released = await this.releaseLease(lease, input.command.ownerIdHash, 1);
    }
    if (description && !released) {
      generator.unavailable();
      return undefined;
    }
    return description;
  }

  private providerLaneBusyPollBudget(): number {
    // A finite execution deadline bounds the wait itself; the poll cap is
    // only the fallback bound for runs configured without a deadline.
    return Number.isFinite(this.executionDeadlineRemainingMs())
      ? Number.POSITIVE_INFINITY
      : this.maxBusyPollsPerProviderLane;
  }

  private providerLaneBusyBudgetExhausted(busyPollCount: number): boolean {
    return busyPollCount >= this.providerLaneBusyPollBudget();
  }

  private canStartBatch(): boolean {
    return this.dependencies.executionDeadline?.canStartBatch() ?? true;
  }

  private canStartInvocation(attemptOrdinal: number): boolean {
    const deadline = this.dependencies.executionDeadline;
    if (!deadline) return true;
    return attemptOrdinal === 1
      ? deadline.canStartInitialInvocation()
      : deadline.canStartOptionalRetry();
  }

  private executionDeadlineRemainingMs(): number {
    return this.dependencies.executionDeadline?.remainingMs() ?? Infinity;
  }

  private assertExecutionDeadlineAvailable(reserveMs = 0): void {
    this.dependencies.signal?.throwIfAborted();
    if (this.executionDeadlineRemainingMs() <= reserveMs) {
      throw new ReviewExecutionDeadlineReachedSignal();
    }
  }

  private providerOperationRemainingMs(): number {
    return (
      this.dependencies.executionDeadline?.clampProviderTimeout(
        Number.MAX_SAFE_INTEGER
      ) ?? Infinity
    );
  }

  private clampProviderDelay(requestedDelayMs: number): number {
    return Math.floor(
      Math.min(requestedDelayMs, this.providerOperationRemainingMs())
    );
  }

  private async releaseLease(
    lease: ReviewInvocationLease,
    ownerIdHash: string,
    attemptOrdinal: number
  ): Promise<boolean> {
    const releaseRequestId = this.identity('lease-release-request', [
      lease.leaseId,
      lease.fencingToken,
      String(attemptOrdinal),
    ]);
    try {
      await this.parentLeaseCommand(() =>
        this.dependencies.controlPlane.releaseInvocationLease({
          idempotencyKey: this.idempotencyKey('lease-release', [
            lease.leaseId,
            lease.fencingToken,
            releaseRequestId,
          ]),
          lease,
          ownerIdHash,
          releaseRequestId,
        })
      );
      return true;
    } catch {
      // Expiry is the safety fallback; release is cleanup after durable reporting.
      return false;
    }
  }

  private idempotencyKey(namespace: string, parts: readonly string[]): string {
    return this.identity(`idempotency-${namespace}`, parts);
  }

  private identity(namespace: string, parts: readonly string[]): string {
    return this.dependencies.identities.deterministicId(namespace, parts);
  }
}

/**
 * Confirm termination of the original admitted execution without new authority.
 * Callers retain their command-plan checks and admission history.
 */
export async function confirmReviewExecutionCancellation(input: {
  readonly authorization: ReviewRunAuthorization;
  readonly execution: ReviewExecutionAdmission;
  readonly controlPlane: ReviewActionV2ControlPlanePort;
  readonly identities: ReviewOrchestrationIdentityPort;
  /** An authenticated readback just loaded by this caller. */
  readonly restoredExecution?: RestoredReviewExecution;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { authorization, execution, controlPlane, signal } = input;
  signal?.throwIfAborted();
  if (
    execution.executionId !== execution.restoredExecution.executionId ||
    execution.generation !== execution.restoredExecution.generation ||
    execution.restoredExecution.authorizationId !==
      authorization.authorizationId ||
    execution.restoredExecution.reviewRevisionHash !==
      authorization.facts.reviewRevisionHash
  )
    throw new Error('review_orchestration_cancellation_scope_mismatch');
  const latest =
    input.restoredExecution ??
    (await controlPlane.restoreExecution({
      authorization,
      reviewRevisionHash: authorization.facts.reviewRevisionHash,
    }));
  signal?.throwIfAborted();
  const current = latest
    ? refreshExecutionAdmission(execution, latest)
    : execution;
  const alreadyTerminal =
    latest !== null &&
    [
      RestoredReviewExecutionState.Superseded,
      RestoredReviewExecutionState.Completed,
      RestoredReviewExecutionState.Partial,
      RestoredReviewExecutionState.Failed,
    ].includes(latest.state);
  if (!alreadyTerminal) {
    // A missing restore is not terminal proof. The exact original
    // execution may still acknowledge an idempotent supersession.
    signal?.throwIfAborted();
    await controlPlane.supersedeExecution({
      authorization,
      idempotencyKey: input.identities.deterministicId(
        'idempotency-cancel-closed-pr',
        [
          current.executionId,
          current.generation,
          current.streamVersion,
          authorization.facts.reviewRevisionHash,
        ]
      ),
      execution: current,
      targetRevisionHash: authorization.facts.reviewRevisionHash,
    });
    signal?.throwIfAborted();
  }
}

function terminalizeCommand(
  reason: ReviewWorkSlotExhaustionReason | undefined
): {
  readonly terminalState: 'cancelled';
  readonly reasonCode: 'deadline_reached';
} | null {
  if (reason === ReviewWorkSlotExhaustionReason.DeadlineReached) {
    return { terminalState: 'cancelled', reasonCode: 'deadline_reached' };
  }
  return null;
}

function finishPublication(input: {
  readonly state: ReviewOrchestrationState;
  readonly executionId: string;
  readonly publicationAttemptId: string;
  readonly partial: boolean;
  readonly failureCode?: string;
  readonly mergeGateConclusion: MergeGateConclusion;
  readonly outcome: {
    readonly state: ReviewPublicationState;
    readonly canonicalReceiptSetHash?: string;
  };
}): ReviewOrchestrationResult {
  if (input.outcome.state === ReviewPublicationState.TerminalUnknown) {
    const state = evolveReviewOrchestration(input.state, {
      type: ReviewOrchestrationEventType.Failed,
    });
    return {
      status: ReviewOrchestrationResultStatus.Failed,
      state,
      executionId: input.executionId,
      publicationAttemptId: input.publicationAttemptId,
      failureCode: 'publication_terminal_unknown',
    };
  }
  const state = evolveReviewOrchestration(input.state, {
    type: ReviewOrchestrationEventType.PublicationCompleted,
    partial: input.partial,
  });
  if (input.outcome.state === ReviewPublicationState.NotApplied) {
    return {
      status: ReviewOrchestrationResultStatus.PublicationNotApplied,
      state,
      executionId: input.executionId,
      publicationAttemptId: input.publicationAttemptId,
    };
  }
  if (
    input.outcome.state === ReviewPublicationState.StaleCompensated ||
    input.outcome.state === ReviewPublicationState.StaleVisible
  ) {
    return {
      status: ReviewOrchestrationResultStatus.PublicationStale,
      state,
      executionId: input.executionId,
      publicationAttemptId: input.publicationAttemptId,
    };
  }
  if (input.outcome.state !== ReviewPublicationState.Succeeded) {
    throw new Error('review_orchestration_publication_terminal_invalid');
  }
  return {
    status: input.partial
      ? ReviewOrchestrationResultStatus.PartialCompleted
      : ReviewOrchestrationResultStatus.Completed,
    state,
    executionId: input.executionId,
    publicationAttemptId: input.publicationAttemptId,
    ...(input.partial && input.failureCode
      ? { failureCode: input.failureCode }
      : {}),
    ...(input.outcome.canonicalReceiptSetHash
      ? { canonicalReceiptSetHash: input.outcome.canonicalReceiptSetHash }
      : {}),
    mergeGateConclusion: input.mergeGateConclusion,
  };
}

function derivePartialFailureCode(input: {
  readonly requiredExhaustedWorkSlotIds: readonly string[];
  readonly exhaustedWorkSlotReasons: ReadonlyMap<
    string,
    ReviewWorkSlotExhaustionReason
  >;
  readonly projectionCoverageComplete: boolean;
}): string | undefined {
  const firstRequiredExhausted = input.requiredExhaustedWorkSlotIds[0];
  if (firstRequiredExhausted) {
    const reason = input.exhaustedWorkSlotReasons.get(firstRequiredExhausted);
    if (reason === ReviewWorkSlotExhaustionReason.ProviderLaneBusy) {
      return 'required_provider_lane_busy';
    }
    if (reason === ReviewWorkSlotExhaustionReason.InvestigationDeferred) {
      return 'required_investigation_deferred';
    }
    if (reason === ReviewWorkSlotExhaustionReason.DeadlineReached) {
      return 'required_execution_deadline_reached';
    }
    if (reason === ReviewWorkSlotExhaustionReason.AdmissionLimited) {
      return 'required_admission_limited';
    }
    return 'required_work_exhausted';
  }
  return input.projectionCoverageComplete
    ? undefined
    : 'required_review_coverage_incomplete';
}

function validateCommand(command: RunT0ReviewOrchestrationCommand): void {
  for (const commitSha of [
    command.baseSha,
    command.mergeBaseSha,
    command.headSha,
  ]) {
    if (!/^[a-f0-9]{40}$/.test(commitSha)) {
      throw new Error('review_orchestration_commit_sha_invalid');
    }
  }
  for (const digest of [
    command.reviewRevisionHash,
    command.compatibilityKey,
    command.planHash,
    command.assignmentManifestHash,
    command.ownerIdHash,
  ]) {
    if (!/^[a-f0-9]{64}$/.test(digest)) {
      throw new Error('review_orchestration_digest_invalid');
    }
  }
  if (
    !isCanonicalJson(command.workSlotsCanonicalJson) ||
    command.workSlotsCanonicalJson !==
      canonicalizeReviewWorkSlots(command.workSlots)
  ) {
    throw new Error('review_orchestration_work_slots_not_canonical');
  }
  if (command.workSlots.length === 0) {
    throw new Error('review_orchestration_work_slots_empty');
  }
}

function validateAuthorizationScope(
  command: RunT0ReviewOrchestrationCommand,
  authorization: ReviewRunAuthorization
): void {
  if (
    !sameRevisionFacts(authorization.facts, command) ||
    authorization.producerReleaseId !== authorization.facts.producerReleaseId ||
    command.sourceRunId !== authorization.facts.sourceRunId ||
    command.sourceRunAttempt !== authorization.facts.sourceRunAttempt
  ) {
    throw new Error('review_orchestration_authorization_scope_mismatch');
  }
}

function sameRevision(
  current: ReviewRevisionFacts,
  expected: RunT0ReviewOrchestrationCommand
): boolean {
  return sameRevisionFacts(current, expected);
}

function sameRevisionFacts(
  left: ReviewRevisionFacts,
  right: ReviewRevisionFacts
): boolean {
  return (
    left.baseSha === right.baseSha &&
    left.mergeBaseSha === right.mergeBaseSha &&
    left.headSha === right.headSha &&
    left.reviewRevisionHash === right.reviewRevisionHash
  );
}

function validateRestoredExecutionContinuity(
  restored: RestoredReviewExecution | null,
  admitted: ReviewExecutionAdmission
): void {
  if (!restored || restored.executionId !== admitted.executionId) return;
  if (
    restored.generation !== admitted.generation ||
    restored.authorizationId !== admitted.restoredExecution.authorizationId ||
    restored.reviewRevisionHash !==
      admitted.restoredExecution.reviewRevisionHash ||
    restored.planHash !== admitted.restoredExecution.planHash ||
    !sameRestoredWorkSlotPlan(
      restored.workSlots,
      admitted.restoredExecution.workSlots
    ) ||
    BigInt(admitted.executionVersion) < BigInt(restored.version) ||
    BigInt(admitted.streamVersion) < BigInt(restored.streamVersion) ||
    (admitted.executionVersion === restored.version &&
      admitted.streamVersion === restored.streamVersion &&
      !sameRestoredExecutionSnapshot(restored, admitted.restoredExecution))
  ) {
    throw new Error('review_orchestration_restored_execution_drift');
  }
}

function sameRestoredExecutionSnapshot(
  left: RestoredReviewExecution,
  right: RestoredReviewExecution
): boolean {
  return (
    left.state === right.state &&
    JSON.stringify(canonicalize(left.workSlots)) ===
      JSON.stringify(canonicalize(right.workSlots))
  );
}

function refreshExecutionAdmission(
  admitted: ReviewExecutionAdmission,
  restored: RestoredReviewExecution | null
): ReviewExecutionAdmission {
  if (
    !restored ||
    restored.executionId !== admitted.executionId ||
    restored.generation !== admitted.generation ||
    restored.authorizationId !== admitted.restoredExecution.authorizationId ||
    restored.reviewRevisionHash !==
      admitted.restoredExecution.reviewRevisionHash ||
    restored.planHash !== admitted.restoredExecution.planHash ||
    !sameRestoredWorkSlotPlan(
      restored.workSlots,
      admitted.restoredExecution.workSlots
    ) ||
    BigInt(restored.version) < BigInt(admitted.executionVersion) ||
    BigInt(restored.streamVersion) < BigInt(admitted.streamVersion)
  ) {
    throw new Error('review_orchestration_execution_refresh_invalid');
  }
  return Object.freeze({
    ...admitted,
    generation: restored.generation,
    streamVersion: restored.streamVersion,
    executionVersion: restored.version,
    restoredExecution: restored,
  });
}

function sameRestoredWorkSlotPlan(
  current: readonly RestoredReviewWorkSlot[],
  admitted: readonly RestoredReviewWorkSlot[]
): boolean {
  const currentById = new Map(current.map((slot) => [slot.workSlotId, slot]));
  return (
    currentById.size === admitted.length &&
    admitted.every((slot) => {
      const latest = currentById.get(slot.workSlotId);
      return (
        latest?.required === slot.required &&
        latest.providerVoteIdentityHash === slot.providerVoteIdentityHash
      );
    })
  );
}

function observationRefId(
  executionId: string,
  workSlotId: string,
  observationId: string
): string {
  return `obsref:${sha256(
    JSON.stringify(canonicalize({ executionId, observationId, workSlotId }))
  )}`;
}

export function canonicalizeReviewWorkSlots(
  workSlots: readonly ReviewWorkSlotPlan[]
): string {
  return JSON.stringify(
    [...workSlots]
      .sort((left, right) =>
        compareCodePoints(left.workSlotId, right.workSlotId)
      )
      .map((slot) => ({
        attemptBudget: slot.attemptBudget,
        providerKind: slot.providerKind,
        providerVoteIdentityHash: slot.providerVoteIdentityHash,
        required: slot.required,
        retryPolicyVersion: slot.retryPolicyVersion,
        shardKey: slot.shardKey,
        taskKind: slot.taskKind,
        workSlotId: slot.workSlotId,
      }))
  );
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function validatePlanAgainstLimits(
  workSlots: readonly ReviewWorkSlotPlan[],
  limits: ReviewProtocolLimits
): void {
  if (workSlots.length > limits.maxWorkSlots) {
    throw new Error('review_orchestration_work_slot_limit_exceeded');
  }
  for (const slot of workSlots) {
    if (
      !Number.isSafeInteger(slot.attemptBudget) ||
      slot.attemptBudget < 1 ||
      slot.attemptBudget > limits.maxAttemptsPerSlot
    ) {
      throw new Error('review_orchestration_attempt_limit_exceeded');
    }
  }
}

function assertRequiredContextAttestation(
  executionProfile: PreparedReviewInvocation['manifestFacts']['executionProfile'],
  observation: ReviewObservationPayload
): void {
  if (executionProfile !== 'context_gateway_v1') return;
  if (
    !observation.contextDependencyAttestationId ||
    !observation.contextDependencyAttestationHash
  ) {
    throw new Error('review_context_gateway_attestation_required');
  }
}

function validateObservationAgainstLimits(
  observation: {
    readonly payloadCanonicalJson: string;
    readonly payloadHash: string;
    readonly byteCount: number;
    readonly findingCount: number;
  },
  limits: ReviewProtocolLimits
): void {
  if (!observation || typeof observation !== 'object') {
    throw new Error('review_orchestration_terminal_provider_result_missing');
  }
  if (
    !isCanonicalJson(observation.payloadCanonicalJson) ||
    sha256(observation.payloadCanonicalJson) !== observation.payloadHash ||
    Buffer.byteLength(observation.payloadCanonicalJson, 'utf8') !==
      observation.byteCount ||
    observation.byteCount < 0 ||
    observation.byteCount > limits.maxObservationBytes ||
    observation.findingCount < 0 ||
    observation.findingCount > limits.maxObservationFindings
  ) {
    throw new Error('review_orchestration_observation_limit_exceeded');
  }
}

function validateProjectionAgainstLimits(
  projection: {
    readonly projectionEnvelopeCanonicalJson: string;
    readonly operationsCanonicalJson: string;
    readonly findingCount: number;
    readonly publicationOperationCount: number;
    readonly publicationChunkCount: number;
  },
  limits: ReviewProtocolLimits
): void {
  if (
    Buffer.byteLength(projection.projectionEnvelopeCanonicalJson, 'utf8') >
      limits.maxProjectionBytes ||
    projection.findingCount > limits.maxProjectionFindings ||
    Buffer.byteLength(projection.operationsCanonicalJson, 'utf8') >
      limits.maxPublicationBodyBytes ||
    projection.publicationOperationCount > limits.maxPublicationOperations ||
    projection.publicationChunkCount > limits.maxPublicationChunks ||
    !isCanonicalJson(projection.projectionEnvelopeCanonicalJson) ||
    !isCanonicalJson(projection.operationsCanonicalJson)
  ) {
    throw new Error('review_orchestration_projection_limit_exceeded');
  }
}

function validateManifest(manifest: {
  readonly manifestCanonicalJson: string;
  readonly manifestKey: string;
  readonly providerInvocationKey: string;
  readonly providerVoteIdentityHash: string;
}): void {
  if (
    !isCanonicalJson(manifest.manifestCanonicalJson) ||
    ![
      manifest.manifestKey,
      manifest.providerInvocationKey,
      manifest.providerVoteIdentityHash,
    ].every((digest) => /^[a-f0-9]{64}$/.test(digest))
  ) {
    throw new Error('review_orchestration_manifest_invalid');
  }
}

function clampPollDelay(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return MIN_PUBLICATION_POLL_DELAY_MS;
  }
  return Math.min(
    Math.max(Math.floor(value), MIN_PUBLICATION_POLL_DELAY_MS),
    30_000
  );
}

function calculatePublicationPollLimit(input: {
  readonly hardLimit: number | null;
  readonly reconciliationDurationMs: number;
}): number {
  const durationBound = Math.ceil(
    input.reconciliationDurationMs / MIN_PUBLICATION_POLL_DELAY_MS
  );
  const deadlineBound = Math.max(1, durationBound);
  return input.hardLimit === null
    ? deadlineBound
    : Math.min(input.hardLimit, deadlineBound);
}

function readMonotonicClockMs(clock: ReviewOrchestrationClockPort): number {
  const nowMs = clock.monotonicNowMs();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error('review_orchestration_monotonic_clock_invalid');
  }
  return nowMs;
}

function safeAddMilliseconds(left: number, right: number): number {
  if (
    !Number.isSafeInteger(left) ||
    left < 0 ||
    !Number.isSafeInteger(right) ||
    right < 0 ||
    left > Number.MAX_SAFE_INTEGER - right
  ) {
    throw new Error('review_orchestration_duration_overflow');
  }
  return left + right;
}

function safeMultiplyMilliseconds(value: number, multiplier: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    !Number.isSafeInteger(multiplier) ||
    multiplier < 1 ||
    value > Math.floor(Number.MAX_SAFE_INTEGER / multiplier)
  ) {
    throw new Error('review_orchestration_duration_overflow');
  }
  return value * multiplier;
}

function elapsedMonotonicMs(startMs: number, endMs: number): number {
  if (endMs < startMs) {
    throw new Error('review_orchestration_monotonic_clock_regressed');
  }
  return endMs - startMs;
}

function assertPublicationAuthorizationWindow(input: {
  readonly validForMsAtResponse: number;
  readonly elapsedMs: number;
  readonly requiredMs: number;
}): void {
  if (input.validForMsAtResponse - input.elapsedMs < input.requiredMs) {
    throw new Error(
      'review_orchestration_publication_authorization_window_insufficient'
    );
  }
}

function isCanonicalJson(value: string): boolean {
  try {
    return JSON.stringify(canonicalize(JSON.parse(value))) === value;
  } catch {
    return false;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [
          key,
          canonicalize((value as Record<string, unknown>)[key]),
        ])
    );
  }
  return value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown_failure';
  return /^[a-z0-9_:-]{1,120}$/.test(error.message)
    ? error.message
    : 'review_orchestration_failed';
}

function isTerminal(phase: ReviewOrchestrationPhase): boolean {
  return (
    phase === ReviewOrchestrationPhase.Completed ||
    phase === ReviewOrchestrationPhase.PartialCompleted ||
    phase === ReviewOrchestrationPhase.Superseded ||
    phase === ReviewOrchestrationPhase.Failed
  );
}

class ReviewExecutionSupersededSignal extends Error {
  constructor(readonly currentRevisionHash: string) {
    super('review_orchestration_superseded');
  }
}

class ReviewExecutionCancelledSignal extends Error {
  constructor() {
    super('review_orchestration_cancelled');
  }
}

class ReviewExecutionDeadlineReachedSignal extends Error {
  constructor() {
    super('review_orchestration_execution_deadline_reached');
  }
}

class ReviewProviderUnavailableSignal extends Error {
  constructor(failureCode: string) {
    super(failureCode);
  }
}

/** Exact same-execution accepted evidence is read-only continuation, never a new memory admission. */
function isOriginalAcceptedManifest(
  input: {
    readonly execution: ReviewExecutionAdmission;
    readonly restoredSlot: RestoredReviewWorkSlot;
    readonly workSlot: ReviewWorkSlotPlan;
    readonly restoredAcceptedHint?: PersistedUnattachedReviewManifest;
  },
  manifest: ProviderInvocationManifest
): boolean {
  if (
    (!input.restoredAcceptedHint &&
      input.restoredSlot.state !== RestoredReviewWorkSlotState.Satisfied) ||
    input.execution.restoredExecution.executionId !==
      input.execution.executionId
  )
    return false;
  const original =
    input.restoredAcceptedHint ??
    input.execution.restoredExecution.persistedPlan?.acceptedManifests?.find(
      (value) => value.workSlotId === input.workSlot.workSlotId
    );
  return (
    original !== undefined &&
    original.manifestCanonicalJson === manifest.manifestCanonicalJson &&
    original.manifestKey === manifest.manifestKey &&
    original.providerInvocationKey === manifest.providerInvocationKey &&
    original.providerVoteIdentityHash === manifest.providerVoteIdentityHash
  );
}

function maxVersion(left: string, right: string): string {
  return BigInt(left) >= BigInt(right) ? left : right;
}

class ReviewScopedInvocationFailure extends Error {
  constructor(
    readonly scope: ReviewInvocationFailureScope,
    cause: unknown,
    /** Gateway-confirmed quota that stopped this reviewer, if any. */
    readonly providerQuota?: ProviderQuota,
    /** The failure class or exhaustion that stopped the reviewer. */
    readonly stopReason?: ReviewerStopReason
  ) {
    super('review_invocation_scoped_failure', { cause });
  }
}

/** Why a reviewer stopped: its last failure class or work exhaustion. */
export type ReviewerStopReason =
  | ReviewInvocationFailureClass
  | ReviewWorkSlotExhaustionReason;

export enum FallbackLaneOutcome {
  /** Every work slot of the reviewer was accepted: it reviewed the change. */
  Accepted = 'accepted',
  /** The reviewer could not finish for a reason the next one may not share. */
  Failed = 'failed',
  /** The reviewer stopped for a reason that ends the whole chain. */
  Stopped = 'stopped',
  /** The chain ended before this reviewer was needed. */
  Unused = 'unused',
}

/**
 * Why the work a stopped reviewer never ran is exhausted; the summary names it
 * as the cause. Admission limits, a deferred investigation and the deadline
 * keep their own cause. Any provider failure (quota, capacity, sign-in, an
 * unavailable reviewer, used-up attempts) means no accepted evidence, the same
 * reason a quota-skipped slot gets, so it never reads as an admission limit.
 */
export function stoppedReviewerExhaustion(
  reason: ReviewerStopReason | undefined
): ReviewWorkSlotExhaustionReason {
  switch (reason) {
    case ReviewInvocationFailureClass.AdmissionLimited:
    case ReviewWorkSlotExhaustionReason.AdmissionLimited:
      return ReviewWorkSlotExhaustionReason.AdmissionLimited;
    case ReviewWorkSlotExhaustionReason.InvestigationDeferred:
      return ReviewWorkSlotExhaustionReason.InvestigationDeferred;
    case ReviewWorkSlotExhaustionReason.DeadlineReached:
      return ReviewWorkSlotExhaustionReason.DeadlineReached;
    default:
      return ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted;
  }
}

/**
 * Failures that belong to one reviewer's provider or engine: quota and
 * capacity, sign-in, an unavailable reviewer (model, allocation or engine),
 * and attempts used up on timeouts or invalid output. Admission limits,
 * deferred investigations and the run deadline end the chain instead.
 */
export function fallbackEligibleStop(
  reason: ReviewerStopReason | undefined
): boolean {
  switch (reason) {
    case ReviewInvocationFailureClass.CapacityUnavailable:
    case ReviewInvocationFailureClass.AuthenticationUnavailable:
    case ReviewInvocationFailureClass.ConfigurationMismatch:
    case ReviewInvocationFailureClass.Retryable:
    case ReviewWorkSlotExhaustionReason.AttemptBudgetExhausted:
      return true;
    default:
      return false;
  }
}

export function fallbackLaneOutcome(
  accepted: boolean,
  stopReason: ReviewerStopReason | undefined
): FallbackLaneOutcome {
  if (accepted) return FallbackLaneOutcome.Accepted;
  return fallbackEligibleStop(stopReason)
    ? FallbackLaneOutcome.Failed
    : FallbackLaneOutcome.Stopped;
}

/**
 * A reviewer reviewed the change when it has required work and all of it was
 * accepted; optional lifecycle work never decides the fallback chain.
 */
export function reviewerCompletedRequiredWork(
  slots: readonly Pick<ReviewWorkSlotPlan, 'workSlotId' | 'required'>[],
  accepted: readonly Pick<AcceptedReviewWorkSlotEvidence, 'workSlotId'>[]
): boolean {
  const required = slots.filter((slot) => slot.required);
  return (
    required.length > 0 &&
    required.every((slot) =>
      accepted.some((item) => item.workSlotId === slot.workSlotId)
    )
  );
}

/** The chain is settled once a reviewer was accepted or one stopped it. */
export function fallbackChainSettled(
  outcomes: ReadonlyMap<string, FallbackLaneOutcome>
): boolean {
  const last = [...outcomes.values()].at(-1);
  return last !== undefined && last !== FallbackLaneOutcome.Failed;
}

/**
 * With an accepted reviewer, the other reviewers of the chain no longer
 * decide coverage: earlier ones failed and later ones were not needed.
 * Without one, every reviewer stays required and the review is incomplete.
 */
export function orderedFallbackCoverage(
  outcomes: ReadonlyMap<string, FallbackLaneOutcome>
):
  | Readonly<{
      excusedVotes: ReadonlySet<string>;
      failedVotes: ReadonlySet<string>;
      unusedVotes: ReadonlySet<string>;
    }>
  | undefined {
  const entries = [...outcomes];
  if (!entries.some(([, outcome]) => outcome === FallbackLaneOutcome.Accepted))
    return undefined;
  const votes = (wanted: (outcome: FallbackLaneOutcome) => boolean) =>
    new Set(entries.filter(([, outcome]) => wanted(outcome)).map(([v]) => v));
  return Object.freeze({
    excusedVotes: votes((outcome) => outcome !== FallbackLaneOutcome.Accepted),
    failedVotes: votes(
      (outcome) =>
        outcome === FallbackLaneOutcome.Failed ||
        outcome === FallbackLaneOutcome.Stopped
    ),
    unusedVotes: votes((outcome) => outcome === FallbackLaneOutcome.Unused),
  });
}
