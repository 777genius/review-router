import { validateRelatedTargetReadback } from './related-target-readback';
import { createHash } from 'crypto';
import {
  ReviewActionV2Client,
  ReviewActionV2ClientError,
} from '../../control-plane/review-action-v2-client';
import {
  reviewInvestigationExtensionV1,
  reviewInvestigationRolloutAuthorizationV3Contract,
  reviewActionV2PublishedProtocolVersion,
  reviewActionV2PublishedSchemaDigest,
  ReviewActionV2OperationId,
  ReviewContextGatewayOpenResultStatus,
  ReviewContextGatewaySealResultStatus,
  ReviewContextReplayCommitResultStatus,
  ReviewEvidenceCommitResultStatus,
  ReviewEvidenceLookupResultStatus,
  ReviewExecutionMutationResultStatus,
  ReviewExecutionRestoreResultStatus,
  ReviewExecutionStartResultStatus,
  ReviewWorkSlotTerminalReason,
  ReviewWorkSlotTerminalState,
  ReviewInvocationLeaseResultStatus,
  ReviewPublicationRequestResultStatus,
  ReviewPublicationStatusResultStatus,
  ReviewRunAuthorizationResultStatus,
  ReviewSnapshotRestorePurpose,
  ReviewSnapshotRestoreResultStatus,
  ReviewActionV2ProtocolErrorCode,
  type ReviewEvidenceLookupResult,
  type ReviewExecutionStartResult,
  type ReviewPublicationRequestResult,
  type ReviewRunAuthorizeResult,
  type ReviewRunRenewResult,
} from '../../control-plane/generated/review-action-v2/review-action-v2';
import {
  ReviewEvidenceLookupKind,
  ReviewCapabilityKind,
  ReviewExecutionProviderKind,
  ReviewEvidenceCommitRejectedError,
  ReviewEvidenceCommitRejectionReason,
  ReviewInvestigationAuthorizationDescriptorVersion,
  ReviewInvestigationRolloutCapability,
  ReviewInvocationConfigurationMismatchError,
  ReviewInvocationConfigurationMismatchReason,
  ReviewInvocationLeaseAcquireOutcomeStatus,
  ReviewPublicationRequestOutcomeStatus,
  ReviewPublicationUnavailableFact,
  ReviewPublicationState,
  ReviewTaskKind,
  RestoredReviewExecutionState,
  RestoredReviewWorkSlotState,
  type AcceptedReviewObservation,
  type ReviewActionV2ControlPlanePort,
  type ReviewContextAttestationPort,
  type ReviewExecutionAdmission,
  type ReviewInvocationLease,
  type ReviewProtocolLimits,
  type ReviewInvestigationCapabilityDescriptor,
  type ReviewRunAuthorization,
  type RestoredReviewExecution,
  type RestoredReviewWorkSlot,
  type PersistedUnattachedReviewManifest,
  type ReviewWorkSlotPlan,
} from '../application';
import { ReviewActionV2RetryClass } from '../../control-plane/generated/review-action-v2/review-action-v2-negotiation';
import { logger } from '../../utils/logger';
import { emitReviewInvestigationTelemetry } from './review-investigation-telemetry';
import { createFailedContextGatewaySealPayload } from './context-gateway-failed-seal';
import { parseReviewComparisonBaseline } from '../../review-projection/domain';

/** Projects an actual native receipt without issuing a second authorize call. */
export function projectReviewRunAuthorization(
  result: ReviewRunAuthorizeResult
): ReviewRunAuthorization {
  if (
    result.status !== ReviewRunAuthorizationResultStatus.Authorized &&
    result.status !== ReviewRunAuthorizationResultStatus.Restored
  ) {
    throw new Error('review_action_v2_authorization_denied');
  }
  return {
    authorizationId: requireString(result.authorizationId, 'authorization_id'),
    authorizationToken: requireString(
      result.authorizationToken,
      'authorization_token'
    ),
    producerReleaseId: requireString(
      result.producerReleaseId,
      'producer_release_id'
    ),
    protocolLimitsProfileId: requireString(
      result.protocolLimitsProfileId,
      'protocol_limits_profile_id'
    ),
    operationalSloProfileId: requireString(
      result.operationalSloProfileId,
      'operational_slo_profile_id'
    ),
    mutationEpoch: requireDecimal(result.mutationEpoch, 'mutation_epoch'),
    expiresAt: requireTimestamp(result.expiresAt, 'expires_at'),
    limits: parseProtocolLimits(result.protocolLimitsCanonicalJson),
    facts: parseAuthorizationFacts(result.authorizationFactsCanonicalJson),
  };
}

export class ReviewActionV2ControlPlaneAdapter
  implements ReviewActionV2ControlPlanePort, ReviewContextAttestationPort
{
  private activeAuthorization: ReviewRunAuthorization | null = null;
  private renewalOverride?: (
    input: Parameters<ReviewActionV2ControlPlanePort['renewAuthorization']>[0]
  ) => Promise<{
    readonly result: ReviewRunRenewResult;
    readonly serverTime: string;
  }>;

  constructor(private readonly client: ReviewActionV2Client) {}

  /** Model relay/SCM/terminal close read this at call time, including after renewal. */
  currentAuthorization(): ReviewRunAuthorization {
    return this.requireActiveAuthorization();
  }

  /** Trusted continuation of an actual fresh native receipt. This does not
   * authorize, renew, restore or perform any remote operation. The server still
   * validates the receipt's capability on every subsequent mutation. */
  static fromFreshAuthorizationReceipt(
    client: ReviewActionV2Client,
    receipt: ReviewRunAuthorizeResult
  ): ReviewActionV2ControlPlaneAdapter {
    const snapshot = structuredClone(receipt);
    if (snapshot.status !== ReviewRunAuthorizationResultStatus.Authorized) {
      throw new Error('review_action_v2_fresh_authorization_required');
    }
    return ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
      client,
      snapshot
    );
  }

  /** Continue a verified provider-specific admission, including a durable retry.
   * The caller must obtain the receipt from the trusted admission endpoint. */
  static fromExistingAuthorizationReceipt(
    client: ReviewActionV2Client,
    receipt: ReviewRunAuthorizeResult,
    renewalOverride?: (
      input: Parameters<ReviewActionV2ControlPlanePort['renewAuthorization']>[0]
    ) => Promise<{
      readonly result: ReviewRunRenewResult;
      readonly serverTime: string;
    }>
  ): ReviewActionV2ControlPlaneAdapter {
    const snapshot = structuredClone(receipt);
    const authorization = projectReviewRunAuthorization(snapshot);
    const adapter = new ReviewActionV2ControlPlaneAdapter(client);
    adapter.activeAuthorization = authorization;
    if (renewalOverride) adapter.renewalOverride = renewalOverride;
    return adapter;
  }

  async authorize(input: {
    readonly oidcToken: string;
  }): Promise<ReviewRunAuthorization> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewRunAuthorize,
      {
        oidcToken: input.oidcToken,
        supportedProtocols: [
          {
            protocolVersion: reviewActionV2PublishedProtocolVersion,
            schemaDigest: reviewActionV2PublishedSchemaDigest,
          },
        ],
      }
    );
    const authorization = projectReviewRunAuthorization(result);
    this.activeAuthorization = authorization;
    return authorization;
  }

  async renewAuthorization(
    input: Parameters<ReviewActionV2ControlPlanePort['renewAuthorization']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['renewAuthorization']> {
    const requestStartedAt = performance.now();
    let response;
    try {
      response = this.renewalOverride
        ? await this.renewalOverride(input)
        : await this.client.executeWithMetadata(
            ReviewActionV2OperationId.ReviewRunRenew,
            {
              authorizationToken: input.authorization.authorizationToken,
              idempotencyKey: input.idempotencyKey,
              authorizationId: input.authorization.authorizationId,
              renewalRequestId: input.renewalRequestId,
              oidcToken: input.oidcToken,
              requestedTtlMs: input.requestedTtlMs,
            },
            { maxAttempts: 5, retryBaseDelayMs: 5_000 }
          );
    } catch (error) {
      throw controlPlaneFailure(error);
    }
    const result = response.result;
    if (
      result.status !== ReviewRunAuthorizationResultStatus.Renewed &&
      result.status !== ReviewRunAuthorizationResultStatus.Restored
    ) {
      throw new Error(`review_action_v2_authorization_renew_${result.status}`);
    }
    const authorizationId = requireString(
      result.authorizationId,
      'renewed_authorization_id'
    );
    if (authorizationId !== input.authorization.authorizationId) {
      throw new Error('review_action_v2_authorization_renew_scope_mismatch');
    }
    const mutationEpoch = requireDecimal(
      result.mutationEpoch,
      'renewed_mutation_epoch'
    );
    if (mutationEpoch !== input.authorization.mutationEpoch) {
      throw new Error('review_action_v2_authorization_renew_epoch_mismatch');
    }
    const expiresAt = requireTimestamp(result.expiresAt, 'renewed_expires_at');
    const serverTime = requireTimestamp(
      response.serverTime,
      'renewed_server_time'
    );
    // Conservatively include request, relay and retry time: serverTime is not
    // necessarily the instant at which this process received the response.
    const validForMsAtResponse =
      Date.parse(expiresAt) -
      Date.parse(serverTime) -
      Math.ceil(performance.now() - requestStartedAt);
    if (
      !Number.isSafeInteger(validForMsAtResponse) ||
      validForMsAtResponse < 1
    ) {
      throw new Error('review_action_v2_authorization_renew_expiry_invalid');
    }
    const authorization = Object.freeze({
      ...input.authorization,
      authorizationId,
      authorizationToken: requireString(
        result.authorizationToken,
        'renewed_authorization_token'
      ),
      mutationEpoch,
      expiresAt,
    });
    this.activeAuthorization = authorization;
    return Object.freeze({ authorization, validForMsAtResponse });
  }

  async openGatewaySession(
    input: Parameters<ReviewContextAttestationPort['openGatewaySession']>[0]
  ): ReturnType<ReviewContextAttestationPort['openGatewaySession']> {
    const authorization = this.requireActiveAuthorization();
    let result;
    try {
      result = await this.client.execute(
        ReviewActionV2OperationId.ReviewContextGatewayOpen,
        {
          authorizationToken: authorization.authorizationToken,
          leaseCapability: input.invocationLease.leaseCapability,
          idempotencyKey: deterministicIdempotencyKey('context-gateway-open', [
            input.invocationLease.attemptId,
            input.invocationLease.leaseId,
            input.invocationLease.fencingToken,
            input.sourceExecutionId,
            input.sourceWorkSlotId,
            input.sourceReviewRevisionHash,
            input.checkoutTreeOid,
            input.gatewayPolicyVersion,
            input.gatewayBinaryHash,
            input.confinementEvidenceHash,
            ...(input.openingIntentDiscriminator === undefined
              ? []
              : [input.openingIntentDiscriminator]),
          ]),
          attemptId: input.invocationLease.attemptId,
          sourceLeaseId: input.invocationLease.leaseId,
          fencingToken: input.invocationLease.fencingToken,
          sourceExecutionId: input.sourceExecutionId,
          sourceWorkSlotId: input.sourceWorkSlotId,
          sourceReviewRevisionHash: input.sourceReviewRevisionHash,
          checkoutTreeOid: input.checkoutTreeOid,
          gatewayPolicyVersion: input.gatewayPolicyVersion,
          gatewayBinaryHash: input.gatewayBinaryHash,
          confinementEvidenceHash: input.confinementEvidenceHash,
        }
      );
    } catch (error) {
      throw (
        gatewayOpenConfigurationMismatch(error) ?? controlPlaneFailure(error)
      );
    }
    if (
      result.status !== ReviewContextGatewayOpenResultStatus.Opened &&
      result.status !== ReviewContextGatewayOpenResultStatus.Idempotent
    ) {
      throw new Error(`review_action_v2_context_gateway_open_${result.status}`);
    }
    return Object.freeze({
      sessionId: requireString(result.sessionId, 'context_gateway_session_id'),
      eventChainSeedHash: requireDigest(
        result.eventChainSeedHash,
        'context_gateway_event_chain_seed_hash'
      ),
      sealCapability: requireString(
        result.sealCapability,
        'context_gateway_seal_capability'
      ),
      gatewaySessionSecret: requireString(
        result.gatewaySessionSecret,
        'context_gateway_session_secret'
      ),
      expiresAt: requireTimestamp(
        result.expiresAt,
        'context_gateway_expires_at'
      ),
    });
  }

  async sealGatewaySession(
    input: Parameters<ReviewContextAttestationPort['sealGatewaySession']>[0]
  ): ReturnType<ReviewContextAttestationPort['sealGatewaySession']> {
    const authorization = this.requireActiveAuthorization();
    let result;
    try {
      result = await this.client.execute(
        ReviewActionV2OperationId.ReviewContextGatewaySeal,
        {
          authorizationToken: authorization.authorizationToken,
          leaseCapability: input.invocationLease.leaseCapability,
          idempotencyKey: deterministicIdempotencyKey('context-gateway-seal', [
            input.session.sessionId,
            input.transcriptHash,
            input.replayMaterialHash,
            input.terminalOutcomeHash,
          ]),
          sessionId: input.session.sessionId,
          sealCapability: input.session.sealCapability,
          attemptId: input.invocationLease.attemptId,
          sourceLeaseId: input.invocationLease.leaseId,
          fencingToken: input.invocationLease.fencingToken,
          providerSucceeded: input.providerSucceeded,
          schemaValidated: input.schemaValidated,
          fullyConsumed: input.fullyConsumed,
          actualModel: input.actualModel,
          terminalOutcomeHash: input.terminalOutcomeHash,
          transcriptCanonicalJson: input.transcriptCanonicalJson,
          transcriptHash: input.transcriptHash,
          replayMaterialCanonicalJson: input.replayMaterialCanonicalJson,
          replayMaterialHash: input.replayMaterialHash,
        },
        { maxAttempts: 5, retryBaseDelayMs: 1_000 }
      );
    } catch (error) {
      throw controlPlaneFailure(error);
    }
    if (
      result.status === ReviewContextGatewaySealResultStatus.Denied ||
      result.status === ReviewContextGatewaySealResultStatus.Conflict
    ) {
      return null;
    }
    if (
      result.status !== ReviewContextGatewaySealResultStatus.Accepted &&
      result.status !== ReviewContextGatewaySealResultStatus.Idempotent
    ) {
      throw new Error(`review_action_v2_context_gateway_seal_${result.status}`);
    }
    return Object.freeze({
      attestationId: requireString(
        result.attestationId,
        'context_dependency_attestation_id'
      ),
      attestationHash: requireDigest(
        result.attestationHash,
        'context_dependency_attestation_hash'
      ),
    });
  }

  async abandonGatewaySession(
    input: Parameters<ReviewContextAttestationPort['abandonGatewaySession']>[0]
  ): ReturnType<ReviewContextAttestationPort['abandonGatewaySession']> {
    let result;
    try {
      const authorization = this.requireActiveAuthorization();
      result = await this.client.execute(
        ReviewActionV2OperationId.ReviewContextGatewaySeal,
        {
          authorizationToken: authorization.authorizationToken,
          leaseCapability: input.invocationLease.leaseCapability,
          idempotencyKey: deterministicIdempotencyKey(
            'context-gateway-failed-seal',
            [
              input.session.sessionId,
              input.invocationLease.attemptId,
              input.invocationLease.leaseId,
              input.invocationLease.fencingToken,
            ]
          ),
          ...createFailedContextGatewaySealPayload(input),
        }
      );
    } catch (error) {
      throw controlPlaneFailure(error);
    }
    if (
      result.status !== ReviewContextGatewaySealResultStatus.Accepted &&
      result.status !== ReviewContextGatewaySealResultStatus.Idempotent
    ) {
      throw new Error(
        `review_action_v2_context_gateway_failed_seal_${result.status}`
      );
    }
  }

  async commitContextReplay(
    input: Parameters<ReviewContextAttestationPort['commitContextReplay']>[0]
  ): ReturnType<ReviewContextAttestationPort['commitContextReplay']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewContextReplayCommit,
      {
        authorizationToken: input.authorization.authorizationToken,
        idempotencyKey: deterministicIdempotencyKey('context-replay-commit', [
          input.execution.executionId,
          input.workSlot.workSlotId,
          input.candidate.attestationId,
          input.candidate.attestationHash,
          input.result.targetCheckoutTreeOid,
          input.result.replayResultHash,
        ]),
        executionId: input.execution.executionId,
        workSlotId: input.workSlot.workSlotId,
        attestationId: input.candidate.attestationId,
        attestationHash: input.candidate.attestationHash,
        targetReviewRevisionHash: input.authorization.facts.reviewRevisionHash,
        targetCheckoutTreeOid: input.result.targetCheckoutTreeOid,
        replayCapability: input.candidate.replayCapability,
        replayResultCanonicalJson: input.result.replayResultCanonicalJson,
        replayResultHash: input.result.replayResultHash,
      }
    );
    if (
      result.status === ReviewContextReplayCommitResultStatus.Denied ||
      result.status === ReviewContextReplayCommitResultStatus.Conflict
    ) {
      return null;
    }
    if (
      result.status !== ReviewContextReplayCommitResultStatus.Accepted &&
      result.status !== ReviewContextReplayCommitResultStatus.Idempotent
    ) {
      throw new Error(`review_action_v2_context_replay_${result.status}`);
    }
    return Object.freeze({
      attachmentCapability: requireString(
        result.attachmentCapability,
        'context_replay_attachment_capability'
      ),
    });
  }

  private requireActiveAuthorization(): ReviewRunAuthorization {
    if (!this.activeAuthorization) {
      throw new Error('review_action_v2_context_gateway_unauthorized');
    }
    return this.activeAuthorization;
  }

  async restoreSnapshot(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly reviewRevisionHash: string;
  }): Promise<void> {
    await this.client
      .execute(ReviewActionV2OperationId.ReviewSnapshotRestore, {
        authorizationToken: input.authorization.authorizationToken,
        reviewRevisionHash: input.reviewRevisionHash,
      })
      .catch((error: unknown) => {
        throw controlPlaneFailure(error);
      });
  }

  private capturedResolutionHistory: readonly unknown[] | null = null;
  readCapturedResolutionHistory(): readonly unknown[] | null {
    return this.capturedResolutionHistory;
  }

  async restoreComparisonBaseline(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly reviewRevisionHash: string;
  }) {
    this.capturedResolutionHistory = null;
    const request = {
      authorizationToken: input.authorization.authorizationToken,
      reviewRevisionHash: input.reviewRevisionHash,
      purpose: ReviewSnapshotRestorePurpose.ComparisonBaselineV1,
    };
    const result = await this.client
      .execute(ReviewActionV2OperationId.ReviewSnapshotRestore, request)
      .catch((error: unknown) => {
        throw controlPlaneFailure(error);
      });
    if (
      result.status !== ReviewSnapshotRestoreResultStatus.Found ||
      result.restoreMode !== 'comparison_baseline.v1'
    )
      return null;
    this.capturedResolutionHistory = null;
    let baselineJson = result.payloadCanonicalJson;
    try {
      const payload: unknown = JSON.parse(baselineJson ?? 'null');
      if (isRecord(payload) && payload.comparisonVersion === 2) {
        this.capturedResolutionHistory = Array.isArray(
          payload.resolutionHistory
        )
          ? Object.freeze(payload.resolutionHistory)
          : null;
        baselineJson = payload.baseline
          ? JSON.stringify(payload.baseline)
          : null;
      }
    } catch {
      return null;
    }
    const baseline = parseReviewComparisonBaseline(baselineJson);
    if (
      !baseline ||
      baseline.snapshotVersion !== result.snapshotVersion ||
      baseline.sourceExecutionGeneration !== result.sourceExecutionGeneration
    )
      return null;
    return baseline;
  }

  async restoreExecution(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly reviewRevisionHash: string;
  }): Promise<RestoredReviewExecution | null> {
    const result = await this.client
      .execute(ReviewActionV2OperationId.ReviewExecutionRestore, {
        authorizationToken: input.authorization.authorizationToken,
        authorizationId: input.authorization.authorizationId,
        reviewRevisionHash: input.reviewRevisionHash,
      })
      .catch((error: unknown) => {
        throw controlPlaneFailure(error);
      });
    if (
      result.status === ReviewExecutionRestoreResultStatus.Missing ||
      result.status === ReviewExecutionRestoreResultStatus.NotRestorable
    ) {
      return null;
    }
    if (result.status !== ReviewExecutionRestoreResultStatus.Found) {
      throw new Error('review_action_v2_restore_status_unknown');
    }
    const streamVersion = requireDecimal(
      result.streamVersion,
      'restore_stream_version'
    );
    const restored = parseRestoredExecution(result.executionCanonicalJson, {
      authorizationId: input.authorization.authorizationId,
      reviewRevisionHash: input.reviewRevisionHash,
      maxWorkSlots: input.authorization.limits.maxWorkSlots,
      streamVersion,
    });
    if (
      requireString(result.executionId, 'restore_execution_id') !==
        restored.executionId ||
      requireDecimal(result.generation, 'restore_generation') !==
        restored.generation ||
      requireString(result.executionState, 'restore_execution_state') !==
        restored.state
    ) {
      throw new Error('review_action_v2_restore_envelope_mismatch');
    }
    return restored;
  }

  async startExecution(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly idempotencyKey: string;
    readonly executionId: string;
    readonly reviewRevisionHash: string;
    readonly compatibilityKey: string;
    readonly planHash: string;
    readonly workSlotsCanonicalJson: string;
    readonly assignmentManifestCanonicalJson: string;
    readonly assignmentManifestHash: string;
    readonly workSlots: readonly ReviewWorkSlotPlan[];
    readonly sourceRunId: string;
    readonly sourceRunAttempt: string;
  }): Promise<ReviewExecutionAdmission> {
    const result = await this.client
      .execute(ReviewActionV2OperationId.ReviewExecutionStart, {
        authorizationToken: input.authorization.authorizationToken,
        idempotencyKey: input.idempotencyKey,
        authorizationId: input.authorization.authorizationId,
        executionId: input.executionId,
        reviewRevisionHash: input.reviewRevisionHash,
        compatibilityKey: input.compatibilityKey,
        planHash: input.planHash,
        assignmentManifestCanonicalJson: input.assignmentManifestCanonicalJson,
        assignmentManifestHash: input.assignmentManifestHash,
        workSlotsCanonicalJson: input.workSlotsCanonicalJson,
        sourceRunId: input.sourceRunId,
        sourceRunAttempt: input.sourceRunAttempt,
      })
      .catch((error: unknown) => {
        throw controlPlaneFailure(error);
      });
    if (
      result.status !== ReviewExecutionStartResultStatus.Admitted &&
      result.status !== ReviewExecutionStartResultStatus.Restored
    ) {
      throw new Error(`review_action_v2_execution_${result.status}`);
    }
    return parseExecutionAdmission(result, input);
  }

  async terminalizeWorkSlot(
    input: Parameters<ReviewActionV2ControlPlanePort['terminalizeWorkSlot']>[0]
  ): Promise<{ readonly streamVersion: string }> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewExecutionWorkSlotTerminalize,
      {
        authorizationToken: input.authorization.authorizationToken,
        idempotencyKey: input.idempotencyKey,
        executionId: input.execution.executionId,
        generation: input.execution.generation,
        reviewRevisionHash: input.reviewRevisionHash,
        workSlotId: input.workSlotId,
        terminalState:
          input.terminal.terminalState === 'exhausted'
            ? ReviewWorkSlotTerminalState.Exhausted
            : ReviewWorkSlotTerminalState.Cancelled,
        reasonCode:
          input.terminal.reasonCode === 'attempt_budget_exhausted'
            ? ReviewWorkSlotTerminalReason.AttemptBudgetExhausted
            : ReviewWorkSlotTerminalReason.DeadlineReached,
      }
    );
    requireMutationApplied(result.status, 'execution_work_slot_terminalize');
    if (
      requireString(result.executionId, 'terminalize_execution_id') !==
        input.execution.executionId ||
      requireString(result.workSlotId, 'terminalize_work_slot_id') !==
        input.workSlotId
    ) {
      throw new Error('review_action_v2_terminalize_envelope_mismatch');
    }
    return {
      streamVersion: requireDecimal(
        result.streamVersion,
        'terminalize_stream_version'
      ),
    };
  }

  async supersedeExecution(input: {
    readonly authorization: ReviewRunAuthorization;
    readonly idempotencyKey: string;
    readonly execution: ReviewExecutionAdmission;
    readonly targetRevisionHash: string;
  }): Promise<void> {
    const operationId = ReviewActionV2OperationId.ReviewExecutionSupersede;
    const request = {
      authorizationToken: input.authorization.authorizationToken,
      idempotencyKey: input.idempotencyKey,
      executionId: input.execution.executionId,
      expectedStreamVersion: input.execution.streamVersion,
      targetRevisionHash: input.targetRevisionHash,
    } as const;
    const result = await this.client
      .execute(operationId, request)
      .catch((error) => {
        if (
          input.targetRevisionHash !==
            input.authorization.facts.reviewRevisionHash &&
          isBenignSupersedeTargetRevisionMismatch(error)
        ) {
          return {
            status: ReviewExecutionMutationResultStatus.Restored,
            executionId: input.execution.executionId,
            streamVersion: input.execution.streamVersion,
          };
        }
        throw error;
      });
    requireMutationApplied(result.status, 'execution_supersede');
    if (
      requireString(result.executionId, 'execution_supersede_execution_id') !==
      input.execution.executionId
    ) {
      throw new Error(
        'review_action_v2_execution_supersede_execution_mismatch'
      );
    }
  }

  async readRelatedTargetAttachedObservation(
    input: Parameters<
      NonNullable<
        ReviewActionV2ControlPlanePort['readRelatedTargetAttachedObservation']
      >
    >[0]
  ): Promise<AcceptedReviewObservation> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewRelatedTargetEvidenceReadbackV1,
      {
        authorizationToken: input.authorization.authorizationToken,
        executionId: input.execution.executionId,
        workSlotId: input.workSlot.workSlotId,
        planHash: input.planHash,
        manifestCanonicalJson: input.manifest.manifestCanonicalJson,
        manifestKey: input.manifest.manifestKey,
        providerInvocationKey: input.manifest.providerInvocationKey,
        providerVoteIdentityHash: input.manifest.providerVoteIdentityHash,
      },
      { maxAttempts: 1 }
    );
    const verified = validateRelatedTargetReadback({
      value: result,
      manifestCanonicalJson: input.manifest.manifestCanonicalJson,
      executionId: input.execution.executionId,
      workSlotId: input.workSlot.workSlotId,
      expectedObservationRefId: input.expectedObservationRefId,
      maxObservationBytes: input.authorization.limits.maxObservationBytes,
      maxObservationFindings: input.authorization.limits.maxObservationFindings,
    });
    const { relatedTargetContextCanonicalJson: _context, ...observation } =
      verified;
    return {
      ...observation,
      providerKind: input.workSlot.providerKind,
      providerInvocationKey: input.manifest.providerInvocationKey,
      providerVoteIdentityHash: input.manifest.providerVoteIdentityHash,
      schemaValidated: true,
      fullyConsumed: true,
    };
  }

  async lookupEvidence(
    input: Parameters<ReviewActionV2ControlPlanePort['lookupEvidence']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['lookupEvidence']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewEvidenceLookup,
      {
        authorizationToken: input.authorization.authorizationToken,
        executionId: input.execution.executionId,
        workSlotId: input.workSlot.workSlotId,
        planHash: input.planHash,
        manifestCanonicalJson: input.manifest.manifestCanonicalJson,
        manifestKey: input.manifest.manifestKey,
        providerInvocationKey: input.manifest.providerInvocationKey,
        providerVoteIdentityHash: input.manifest.providerVoteIdentityHash,
      }
    );
    logger.info(
      `Review evidence lookup: status=${result.status}, manifest=${digestPrefix(
        input.manifest.manifestKey
      )}, invocation=${digestPrefix(
        input.manifest.providerInvocationKey
      )}, reasons=${formatLookupDenialReasons(result.denialReasons)}`
    );
    if (result.status === ReviewEvidenceLookupResultStatus.Miss) {
      return { kind: ReviewEvidenceLookupKind.Miss };
    }
    if (result.status === ReviewEvidenceLookupResultStatus.ReplayRequired) {
      const observation = parseLookupObservation(result, input);
      const attestationId = requireString(
        result.contextDependencyAttestationId,
        'context_dependency_attestation_id'
      );
      const attestationHash = requireDigest(
        result.contextDependencyAttestationHash,
        'context_dependency_attestation_hash'
      );
      const replayPlanCanonicalJson = requireCanonicalJson(
        result.contextReplayPlanCanonicalJson,
        'context_replay_plan'
      );
      const replayPlanHash = requireDigest(
        result.contextReplayPlanHash,
        'context_replay_plan_hash'
      );
      if (
        digest(replayPlanCanonicalJson) !== replayPlanHash ||
        observation.contextDependencyAttestationId !== attestationId ||
        observation.contextDependencyAttestationHash !== attestationHash
      ) {
        throw new Error('review_action_v2_context_replay_identity_mismatch');
      }
      return {
        kind: ReviewEvidenceLookupKind.ReplayRequired,
        observation,
        attestationId,
        attestationHash,
        replayCapability: requireString(
          result.contextReplayCapability,
          'context_replay_capability'
        ),
        replayPlanCanonicalJson,
        replayPlanHash,
      };
    }
    if (
      result.status === ReviewEvidenceLookupResultStatus.Hit ||
      result.status === ReviewEvidenceLookupResultStatus.Shadow
    ) {
      const sourceFacts = parseAdoptionSourceFacts(result);
      if (
        result.status === ReviewEvidenceLookupResultStatus.Shadow &&
        sourceFacts === null
      ) {
        return { kind: ReviewEvidenceLookupKind.Miss };
      }
      const observation = parseLookupObservation(result, input);
      const attachmentCapability = result.attachmentCapability ?? null;
      const attachmentKind = result.attachmentKind ?? null;
      const attachment = attachmentCapability
        ? parseExactRevisionAttachment(
            attachmentCapability,
            attachmentKind,
            result.reuseSafetyDecisionHash,
            sourceFacts
          )
        : parseSameExecutionAttachment(
            attachmentKind,
            result.reuseSafetyDecisionHash,
            sourceFacts
          );
      return {
        kind: ReviewEvidenceLookupKind.Hit,
        attachment,
        observation,
      };
    }
    throw new Error('review_action_v2_lookup_status_unknown');
  }

  async acquireInvocationLease(
    input: Parameters<
      ReviewActionV2ControlPlanePort['acquireInvocationLease']
    >[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['acquireInvocationLease']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewInvocationLeaseAcquire,
      {
        authorizationToken: input.authorization.authorizationToken,
        idempotencyKey: input.idempotencyKey,
        executionId: input.execution.executionId,
        workSlotId: input.workSlot.workSlotId,
        purpose: 'provider_execution',
        manifestCanonicalJson: input.manifest.manifestCanonicalJson,
        ...(input.relatedTargetAdmission
          ? {
              relatedTargetSemanticPreimage:
                input.relatedTargetAdmission.semanticPreimage,
              relatedTargetRuleText: input.relatedTargetAdmission.ruleText,
            }
          : {}),
        manifestKey: input.manifest.manifestKey,
        providerInvocationKey: input.manifest.providerInvocationKey,
        providerVoteIdentityHash: input.manifest.providerVoteIdentityHash,
        acquireRequestId: input.acquireRequestId,
        ownerIdHash: input.ownerIdHash,
      }
    );
    if (result.status === ReviewInvocationLeaseResultStatus.Busy) {
      return { status: ReviewInvocationLeaseAcquireOutcomeStatus.Busy };
    }
    if (
      input.workSlot.taskKind === ReviewTaskKind.PrDescription &&
      result.status === ReviewInvocationLeaseResultStatus.Restored
    ) {
      // Joining an active optional lease never authorizes another model POST.
      return { status: ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable };
    }
    if (result.status === ReviewInvocationLeaseResultStatus.Rejected) {
      return leaseAcquireRejectedOutcome(result.rejectionReason);
    }
    if (
      result.status !== ReviewInvocationLeaseResultStatus.Acquired &&
      result.status !== ReviewInvocationLeaseResultStatus.Restored
    ) {
      throw new Error(`review_action_v2_lease_${result.status}`);
    }
    return {
      status: ReviewInvocationLeaseAcquireOutcomeStatus.Acquired,
      lease: parseLease(result),
    };
  }

  async renewInvocationLease(
    input: Parameters<ReviewActionV2ControlPlanePort['renewInvocationLease']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['renewInvocationLease']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewInvocationLeaseRenew,
      {
        leaseCapability: input.lease.leaseCapability,
        idempotencyKey: input.idempotencyKey,
        leaseId: input.lease.leaseId,
        ownerIdHash: input.ownerIdHash,
        fencingToken: input.lease.fencingToken,
        renewRequestId: input.renewRequestId,
      }
    );
    if (
      result.status !== ReviewInvocationLeaseResultStatus.Applied &&
      result.status !== ReviewInvocationLeaseResultStatus.Restored
    ) {
      throw new Error(`review_action_v2_lease_renew_${result.status}`);
    }
    const leaseId = requireString(result.leaseId, 'lease_renew_lease_id');
    const fencingToken = requireDecimal(
      result.fencingToken,
      'lease_renew_fencing_token'
    );
    const expiresAt = requireTimestamp(
      result.expiresAt,
      'lease_renew_expires_at'
    );
    const leaseCapability = requireString(
      result.leaseCapability,
      'lease_renew_capability'
    );
    const previousExpiry = Date.parse(input.lease.expiresAt);
    const renewedExpiry = Date.parse(expiresAt);
    const expiryAdvanced = renewedExpiry > previousExpiry;
    // Restored can recover a lost acknowledgement after the renewal was applied.
    const renewalCeilingReached =
      result.status === ReviewInvocationLeaseResultStatus.Restored &&
      !expiryAdvanced;
    if (
      leaseId !== input.lease.leaseId ||
      fencingToken !== input.lease.fencingToken ||
      renewedExpiry < previousExpiry ||
      (expiryAdvanced && leaseCapability === input.lease.leaseCapability) ||
      (result.status === ReviewInvocationLeaseResultStatus.Applied &&
        !expiryAdvanced)
    ) {
      throw new Error('review_action_v2_lease_renewal_drift');
    }
    return {
      ...input.lease,
      leaseCapability,
      expiresAt,
      renewalCeilingReached,
    };
  }

  async releaseInvocationLease(
    input: Parameters<
      ReviewActionV2ControlPlanePort['releaseInvocationLease']
    >[0]
  ): Promise<void> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewInvocationLeaseRelease,
      {
        leaseCapability: input.lease.leaseCapability,
        idempotencyKey: input.idempotencyKey,
        leaseId: input.lease.leaseId,
        ownerIdHash: input.ownerIdHash,
        fencingToken: input.lease.fencingToken,
        releaseRequestId: input.releaseRequestId,
      }
    );
    if (
      result.status !== ReviewInvocationLeaseResultStatus.Applied &&
      result.status !== ReviewInvocationLeaseResultStatus.Restored &&
      result.status !== ReviewInvocationLeaseResultStatus.Expired
    ) {
      throw new Error(`review_action_v2_lease_release_${result.status}`);
    }
  }

  async commitEvidence(
    input: Parameters<ReviewActionV2ControlPlanePort['commitEvidence']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['commitEvidence']> {
    const result = await (async () => {
      try {
        return await this.client.execute(
          ReviewActionV2OperationId.ReviewEvidenceCommit,
          {
            authorizationToken: input.authorization.authorizationToken,
            leaseCapability: input.lease.leaseCapability,
            idempotencyKey: input.idempotencyKey,
            attemptId: input.lease.attemptId,
            sourceLeaseId: input.lease.leaseId,
            ownerIdHash: input.ownerIdHash,
            fencingToken: input.lease.fencingToken,
            completionStatus: 'success',
            schemaValidated: input.observation.schemaValidated,
            fullyConsumed: input.observation.fullyConsumed,
            actualModel: input.observation.actualModel,
            contextDependencyAttestationId:
              input.observation.contextDependencyAttestationId ?? null,
            contextDependencyAttestationHash:
              input.observation.contextDependencyAttestationHash ?? null,
            investigationCertificateId:
              input.observation.investigationCertificateId ?? null,
            investigationCertificateHash:
              input.observation.investigationCertificateHash ?? null,
            payloadCanonicalJson: input.observation.payloadCanonicalJson,
            payloadHash: input.observation.payloadHash,
            ...(input.observation.relatedTargetContextHash !== undefined
              ? {
                  relatedTargetContextHash:
                    input.observation.relatedTargetContextHash,
                  relatedTargetComparisons:
                    input.observation.relatedTargetComparisons,
                }
              : {}),
            qualityFlags: input.observation.qualityFlags,
            transportAttemptCount: input.observation.transportAttemptCount,
          }
        );
      } catch (error) {
        throw controlPlaneFailure(error);
      }
    })();
    if (
      result.status !== ReviewEvidenceCommitResultStatus.Accepted &&
      result.status !== ReviewEvidenceCommitResultStatus.Idempotent
    ) {
      if (result.status === ReviewEvidenceCommitResultStatus.Rejected) {
        throw new ReviewEvidenceCommitRejectedError(
          evidenceCommitRejectionReason(result.rejectionReason)
        );
      }
      throw new Error(`review_action_v2_evidence_commit_${result.status}`);
    }
    return {
      observationId: requireString(result.observationId, 'observation_id'),
      historicalOnly: result.historicalOnly === true,
      eligibilityPolicyVersion: requireString(
        result.eligibilityPolicyVersion,
        'eligibility_policy_version'
      ),
    };
  }

  async attachObservation(
    input: Parameters<ReviewActionV2ControlPlanePort['attachObservation']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['attachObservation']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewExecutionObservationAttach,
      {
        authorizationToken: input.authorization.authorizationToken,
        leaseCapability: input.attachmentCapability,
        idempotencyKey: input.idempotencyKey,
        executionId: input.execution.executionId,
        workSlotId: input.workSlot.workSlotId,
        observationId: input.observation.observationId,
        providerInvocationKey: input.observation.providerInvocationKey,
        providerVoteIdentityHash: input.observation.providerVoteIdentityHash,
        payloadHash: input.observation.payloadHash,
        byteCount: input.observation.byteCount,
        findingCount: input.observation.findingCount,
        eligibilityPolicyVersion: input.observation.eligibilityPolicyVersion,
      }
    );
    requireMutationApplied(result.status, 'observation_attach');
    return {
      streamVersion: requireDecimal(result.streamVersion, 'stream_version'),
    };
  }

  async adoptObservation(
    input: Parameters<ReviewActionV2ControlPlanePort['adoptObservation']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['adoptObservation']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewExecutionObservationAdopt,
      {
        authorizationToken: input.authorization.authorizationToken,
        idempotencyKey: input.idempotencyKey,
        executionId: input.execution.executionId,
        executionGeneration: input.execution.generation,
        expectedStreamVersion: input.execution.streamVersion,
        expectedExecutionVersion: input.execution.executionVersion,
        workSlotId: input.workSlot.workSlotId,
        observationId: input.observation.observationId,
        providerInvocationKey: input.observation.providerInvocationKey,
        providerVoteIdentityHash: input.observation.providerVoteIdentityHash,
        payloadHash: input.observation.payloadHash,
        byteCount: input.observation.byteCount,
        findingCount: input.observation.findingCount,
        sourceLeaseId: input.source.sourceLeaseId,
        sourceFencingToken: input.source.sourceFencingToken,
        manifestCanonicalJson: input.manifest.manifestCanonicalJson,
        manifestKey: input.manifest.manifestKey,
        planHash: input.planHash,
        reviewRevisionHash: input.authorization.facts.reviewRevisionHash,
        ownerIdHash: input.source.sourceOwnerIdHash,
        eligibilityPolicyVersion: input.observation.eligibilityPolicyVersion,
      }
    );
    requireMutationApplied(result.status, 'observation_adopt');
    if (
      requireString(result.executionId, 'adopt_execution_id') !==
        input.execution.executionId ||
      requireString(result.workSlotId, 'adopt_work_slot_id') !==
        input.workSlot.workSlotId ||
      requireCanonicalJson(
        result.observationPayloadCanonicalJson,
        'adopt_observation_payload'
      ) !== input.observation.payloadCanonicalJson ||
      requireCanonicalJson(
        result.observationFactsCanonicalJson,
        'adopt_observation_facts'
      ) !== adoptionFactsCanonicalJson(input)
    ) {
      throw new Error('review_action_v2_adoption_response_identity_mismatch');
    }
    return {
      streamVersion: requireDecimal(result.streamVersion, 'stream_version'),
    };
  }

  async finalizeExecution(
    input: Parameters<ReviewActionV2ControlPlanePort['finalizeExecution']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['finalizeExecution']> {
    const result = await (async () => {
      try {
        return await this.client.execute(
          ReviewActionV2OperationId.ReviewExecutionFinalize,
          {
            authorizationToken: input.authorization.authorizationToken,
            idempotencyKey: input.idempotencyKey,
            executionId: input.execution.executionId,
            expectedStreamVersion: input.execution.streamVersion,
            expectedExecutionVersion: input.execution.executionVersion,
            artifactId: input.projection.artifactId,
            artifactHash: input.projection.artifactHash,
            projectionEnvelopeVersion:
              input.projection.projectionEnvelopeVersion,
            projectionEnvelopeCanonicalJson:
              input.projection.projectionEnvelopeCanonicalJson,
            projectionHash: input.projection.projectionHash,
            lifecycleStateHash: input.projection.lifecycleStateHash,
            commandLedgerWatermark: input.projection.commandLedgerWatermark,
            allowPartial: input.allowPartial,
          }
        );
      } catch (error) {
        throw controlPlaneFailure(error);
      }
    })();
    requireMutationApplied(result.status, 'execution_finalize');
    return {
      publicationPermit: requireString(
        result.publicationPermit,
        'publication_permit'
      ),
    };
  }

  async requestPublication(
    input: Parameters<ReviewActionV2ControlPlanePort['requestPublication']>[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['requestPublication']> {
    let result: ReviewPublicationRequestResult;
    try {
      result = await this.client.execute(
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          authorizationToken: input.authorization.authorizationToken,
          idempotencyKey: input.idempotencyKey,
          publicationPermit: input.publicationPermit,
          projectionHash: input.projection.projectionHash,
          operationsCanonicalJson: input.projection.operationsCanonicalJson,
        }
      );
    } catch (error) {
      const stale = publicationRequestStaleOutcome(error);
      if (stale) {
        return stale;
      }
      const unavailable = publicationFactsUnavailableOutcome(error);
      if (unavailable) {
        return unavailable;
      }
      throw controlPlaneFailure(error);
    }
    if (result.status === ReviewPublicationRequestResultStatus.Conflict) {
      return {
        status: ReviewPublicationRequestOutcomeStatus.Conflict,
      };
    }
    if (
      result.status !== ReviewPublicationRequestResultStatus.Accepted &&
      result.status !== ReviewPublicationRequestResultStatus.Restored
    ) {
      throw new Error(`review_action_v2_publication_${result.status}`);
    }
    return {
      status: ReviewPublicationRequestOutcomeStatus.Requested,
      publicationAttemptId: requireString(
        result.publicationAttemptId,
        'publication_attempt_id'
      ),
      pollAfterMs: requireNonNegativeInteger(
        result.pollAfterMs,
        'publication_poll_after_ms'
      ),
    };
  }

  async readPublicationStatus(
    input: Parameters<
      ReviewActionV2ControlPlanePort['readPublicationStatus']
    >[0]
  ): ReturnType<ReviewActionV2ControlPlanePort['readPublicationStatus']> {
    const result = await this.client.execute(
      ReviewActionV2OperationId.ReviewPublicationStatus,
      {
        authorizationToken: input.authorization.authorizationToken,
        publicationAttemptId: input.publicationAttemptId,
      },
      { timeoutMs: input.timeoutMs }
    );
    if (result.status !== ReviewPublicationStatusResultStatus.Terminal) {
      return {
        terminal: false,
        pollAfterMs: requireNonNegativeInteger(
          result.pollAfterMs,
          'publication_status_poll_after_ms'
        ),
      };
    }
    return {
      terminal: true,
      outcome: {
        state: parsePublicationOutcome(result.terminalOutcome),
        ...(result.canonicalReceiptSetHash
          ? { canonicalReceiptSetHash: result.canonicalReceiptSetHash }
          : {}),
      },
    };
  }
}

function evidenceCommitRejectionReason(
  value: string | null | undefined
): ReviewEvidenceCommitRejectionReason {
  switch (value) {
    case ReviewEvidenceCommitRejectionReason.AttemptNotFound:
      return ReviewEvidenceCommitRejectionReason.AttemptNotFound;
    case ReviewEvidenceCommitRejectionReason.AttemptAuthorityMismatch:
      return ReviewEvidenceCommitRejectionReason.AttemptAuthorityMismatch;
    case ReviewEvidenceCommitRejectionReason.AttemptManifestMismatch:
      return ReviewEvidenceCommitRejectionReason.AttemptManifestMismatch;
    case ReviewEvidenceCommitRejectionReason.AttemptNotReportable:
      return ReviewEvidenceCommitRejectionReason.AttemptNotReportable;
    case ReviewEvidenceCommitRejectionReason.ResultReportWindowExpired:
      return ReviewEvidenceCommitRejectionReason.ResultReportWindowExpired;
    case ReviewEvidenceCommitRejectionReason.ResultNotReusableSuccess:
      return ReviewEvidenceCommitRejectionReason.ResultNotReusableSuccess;
    case ReviewEvidenceCommitRejectionReason.EvidenceWritesDisabled:
      return ReviewEvidenceCommitRejectionReason.EvidenceWritesDisabled;
    case ReviewEvidenceCommitRejectionReason.ContextAttestationNotAccepted:
      return ReviewEvidenceCommitRejectionReason.ContextAttestationNotAccepted;
    case ReviewEvidenceCommitRejectionReason.InvestigationCertificatePathDisabled:
      return ReviewEvidenceCommitRejectionReason.InvestigationCertificatePathDisabled;
    case ReviewEvidenceCommitRejectionReason.InvestigationCertificateReferenceInvalid:
      return ReviewEvidenceCommitRejectionReason.InvestigationCertificateReferenceInvalid;
    case ReviewEvidenceCommitRejectionReason.InvestigationCertificateNotAccepted:
      return ReviewEvidenceCommitRejectionReason.InvestigationCertificateNotAccepted;
    default:
      return ReviewEvidenceCommitRejectionReason.Unknown;
  }
}

function digestPrefix(value: string): string {
  return /^[a-f0-9]{64}$/u.test(value) ? value.slice(0, 12) : 'invalid';
}

function formatLookupDenialReasons(
  reasons: readonly string[] | null | undefined
): string {
  return reasons && reasons.length > 0 ? reasons.join(',') : 'none';
}

const SAFE_CONTROL_PLANE_DIAGNOSTIC_ISSUES = new Set([
  'artifact_hash_mismatch',
  'context_actual_model_mismatch',
  'context_checkout_tree_mismatch',
  'context_gateway_binary_mismatch',
  'context_gateway_policy_mismatch',
  'context_replay_material_hash_mismatch',
  'context_seal_authority_mismatch',
  'context_transcript_hash_mismatch',
  'context_transcript_hmac_chain_invalid',
  'payload_hash_mismatch',
  'projection_authority_mismatch',
  'publication_expired',
  'permit_not_current',
  'permit_mismatch',
  'publication_permit_authority_mismatch',
  'publication_release_or_limits_invalid',
  'run_control_denied',
  'mutation_authority_not_active',
  'mutation_epoch_mismatch',
  'revision_not_current',
  'lifecycle_not_current',
  'lifecycle_status_not_current',
  'lifecycle_hash_mismatch',
  'lifecycle_watermark_mismatch',
  'safety_denied',
  'safety_decision_mismatch',
]);

const SAFE_CONTEXT_GATEWAY_V4_DIAGNOSTIC_ISSUE =
  /^context_gateway_v4_[a-z_]{1,80}$/u;

function isSafeControlPlaneDiagnosticIssue(value: string): boolean {
  return (
    SAFE_CONTROL_PLANE_DIAGNOSTIC_ISSUES.has(value) ||
    SAFE_CONTEXT_GATEWAY_V4_DIAGNOSTIC_ISSUE.test(value)
  );
}

const SAFE_PUBLICATION_REQUEST_STALE_ISSUES = new Set([
  'lifecycle_not_current',
  'lifecycle_status_not_current',
  'lifecycle_hash_mismatch',
  'lifecycle_watermark_mismatch',
  'permit_not_current',
  'revision_not_current',
]);

const PUBLICATION_UNAVAILABLE_FACT_BY_ISSUE = new Map<
  string,
  ReviewPublicationUnavailableFact
>([
  [
    'publication_fact_unavailable:permit',
    ReviewPublicationUnavailableFact.Permit,
  ],
  [
    'publication_fact_unavailable:run_control',
    ReviewPublicationUnavailableFact.RunControl,
  ],
  [
    'publication_fact_unavailable:mutation_authority',
    ReviewPublicationUnavailableFact.MutationAuthority,
  ],
  [
    'publication_fact_unavailable:revision',
    ReviewPublicationUnavailableFact.Revision,
  ],
  [
    'publication_fact_unavailable:lifecycle',
    ReviewPublicationUnavailableFact.Lifecycle,
  ],
  [
    'publication_fact_unavailable:safety',
    ReviewPublicationUnavailableFact.Safety,
  ],
] as const);

function publicationFactsUnavailableOutcome(error: unknown): {
  readonly status: ReviewPublicationRequestOutcomeStatus.FactsUnavailable;
  readonly unavailableFacts: readonly ReviewPublicationUnavailableFact[];
} | null {
  if (!(error instanceof ReviewActionV2ClientError)) return null;
  if (
    error.operationId !== ReviewActionV2OperationId.ReviewPublicationRequest ||
    error.protocolErrorCode !==
      ReviewActionV2ProtocolErrorCode.CapacityLimited ||
    error.retryClass !== ReviewActionV2RetryClass.SameRequest ||
    !error.issues?.includes('publication_facts_unavailable')
  ) {
    return null;
  }
  const factIssues = error.issues.filter((issue) =>
    issue.startsWith('publication_fact_unavailable:')
  );
  if (factIssues.length === 0) return null;
  const unavailableFacts = factIssues.map((issue) =>
    PUBLICATION_UNAVAILABLE_FACT_BY_ISSUE.get(issue)
  );
  if (unavailableFacts.some((fact) => fact === undefined)) return null;
  return {
    status: ReviewPublicationRequestOutcomeStatus.FactsUnavailable,
    unavailableFacts: Object.freeze([
      ...new Set(unavailableFacts as ReviewPublicationUnavailableFact[]),
    ]),
  };
}

function publicationRequestStaleOutcome(error: unknown): {
  readonly status: ReviewPublicationRequestOutcomeStatus.Stale;
  readonly reason: string;
} | null {
  if (!(error instanceof ReviewActionV2ClientError)) return null;
  if (
    error.operationId !== ReviewActionV2OperationId.ReviewPublicationRequest ||
    error.protocolErrorCode !==
      ReviewActionV2ProtocolErrorCode.StalePrecondition
  ) {
    return null;
  }
  const reason = error.issues?.find((issue) =>
    SAFE_PUBLICATION_REQUEST_STALE_ISSUES.has(issue)
  );
  if (!reason) return null;
  return {
    status: ReviewPublicationRequestOutcomeStatus.Stale,
    reason,
  };
}

function controlPlaneFailure(error: unknown): Error {
  if (!(error instanceof ReviewActionV2ClientError)) {
    return error instanceof Error
      ? error
      : new Error('review_action_v2:unknown_failure');
  }
  const category = error.protocolErrorCode ?? error.code;
  const base = `review_action_v2:${error.operationId}:${category}`;
  const issue = error.issues?.find(isSafeControlPlaneDiagnosticIssue);
  const diagnostic = issue ? `${base}:${issue}` : base;
  return new Error(diagnostic.length <= 120 ? diagnostic : base, {
    cause: error,
  });
}

function gatewayOpenConfigurationMismatch(
  error: unknown
): ReviewInvocationConfigurationMismatchError | null {
  if (
    !(error instanceof ReviewActionV2ClientError) ||
    error.operationId !== ReviewActionV2OperationId.ReviewContextGatewayOpen ||
    error.httpStatus !== 412 ||
    error.protocolErrorCode !==
      ReviewActionV2ProtocolErrorCode.StalePrecondition ||
    error.retryClass !== ReviewActionV2RetryClass.Never ||
    !error.issues?.includes('context_gateway_policy_mismatch')
  ) {
    return null;
  }
  return new ReviewInvocationConfigurationMismatchError(
    ReviewInvocationConfigurationMismatchReason.ContextGatewayPolicyMismatch,
    { cause: error }
  );
}

function parseLookupObservation(
  result: ReviewEvidenceLookupResult,
  input: Parameters<ReviewActionV2ControlPlanePort['lookupEvidence']>[0]
): AcceptedReviewObservation {
  const payloadCanonicalJson = requireCanonicalJson(
    result.payloadCanonicalJson,
    'evidence_payload'
  );
  const payloadHash = requireDigest(result.payloadHash, 'payload_hash');
  const byteCount = requireNonNegativeInteger(result.byteCount, 'byte_count');
  if (
    payloadHash !== digest(payloadCanonicalJson) ||
    byteCount !== Buffer.byteLength(payloadCanonicalJson, 'utf8')
  ) {
    throw new Error('review_action_v2_lookup_payload_identity_mismatch');
  }
  const contextAttestationId = result.contextDependencyAttestationId ?? null;
  const contextAttestationHash =
    result.contextDependencyAttestationHash ?? null;
  if ((contextAttestationId === null) !== (contextAttestationHash === null)) {
    throw new Error('review_action_v2_context_attestation_reference_invalid');
  }
  return Object.freeze({
    observationId: requireString(result.observationId, 'observation_id'),
    payloadCanonicalJson,
    payloadHash,
    byteCount,
    findingCount: requireNonNegativeInteger(
      result.findingCount,
      'finding_count'
    ),
    actualModel: requireString(result.actualModel, 'actual_model'),
    qualityFlags: requireStringArray(result.qualityFlags, 'quality_flags'),
    transportAttemptCount: requirePositiveInteger(
      result.transportAttemptCount,
      'transport_attempt_count'
    ),
    schemaValidated: true,
    fullyConsumed: true,
    eligibilityPolicyVersion: requireString(
      result.eligibilityPolicyVersion,
      'eligibility_policy_version'
    ),
    providerKind: input.workSlot.providerKind,
    providerInvocationKey: input.manifest.providerInvocationKey,
    providerVoteIdentityHash: input.manifest.providerVoteIdentityHash,
    ...(contextAttestationId === null
      ? {}
      : {
          contextDependencyAttestationId: requireString(
            contextAttestationId,
            'context_dependency_attestation_id'
          ),
          contextDependencyAttestationHash: requireDigest(
            contextAttestationHash,
            'context_dependency_attestation_hash'
          ),
        }),
  });
}

function parseExecutionAdmission(
  result: ReviewExecutionStartResult,
  expected: {
    readonly authorization: ReviewRunAuthorization;
    readonly executionId: string;
    readonly reviewRevisionHash: string;
    readonly planHash: string;
    readonly workSlots: readonly ReviewWorkSlotPlan[];
  }
): ReviewExecutionAdmission {
  const executionId = requireString(result.executionId, 'execution_id');
  const generation = requireDecimal(result.generation, 'execution_generation');
  const executionVersion = requireDecimal(
    result.executionVersion,
    'execution_version'
  );
  const streamVersion = requireDecimal(result.streamVersion, 'stream_version');
  const restoredExecution = parseRestoredExecution(
    result.executionCanonicalJson,
    {
      authorizationId: expected.authorization.authorizationId,
      reviewRevisionHash: expected.reviewRevisionHash,
      maxWorkSlots: expected.authorization.limits.maxWorkSlots,
      streamVersion,
      executionId: expected.executionId,
      planHash: expected.planHash,
      workSlots: expected.workSlots,
    }
  );
  if (
    executionId !== restoredExecution.executionId ||
    generation !== restoredExecution.generation ||
    executionVersion !== restoredExecution.version
  ) {
    throw new Error('review_action_v2_execution_admission_mismatch');
  }
  return {
    executionId,
    generation,
    streamVersion,
    executionVersion,
    restoredExecution,
  };
}

function parseRestoredExecution(
  value: string | null | undefined,
  expected: {
    readonly authorizationId: string;
    readonly reviewRevisionHash: string;
    readonly maxWorkSlots: number;
    readonly streamVersion: string;
    readonly executionId?: string;
    readonly planHash?: string;
    readonly workSlots?: readonly ReviewWorkSlotPlan[];
  }
): RestoredReviewExecution {
  const parsed = parseCanonicalObject(value);
  requireExactKeys(parsed, [
    'authorizationId',
    'executionId',
    'generation',
    'planHash',
    'reviewRevisionHash',
    'state',
    'version',
    'workSlots',
    ...(parsed.persistedPlan !== undefined ? ['persistedPlan'] : []),
  ]);
  const executionId = requireString(
    parsed.executionId,
    'restored_execution_id'
  );
  const generation = requireDecimal(parsed.generation, 'restored_generation');
  const version = requireDecimal(parsed.version, 'restored_version');
  const authorizationId = requireString(
    parsed.authorizationId,
    'restored_authorization_id'
  );
  const reviewRevisionHash = requireDigest(
    parsed.reviewRevisionHash,
    'restored_review_revision_hash'
  );
  const planHash = requireDigest(parsed.planHash, 'restored_plan_hash');
  const state = parseRestoredExecutionState(parsed.state);
  if (
    authorizationId !== expected.authorizationId ||
    reviewRevisionHash !== expected.reviewRevisionHash ||
    (expected.executionId !== undefined &&
      executionId !== expected.executionId) ||
    (expected.planHash !== undefined && planHash !== expected.planHash)
  ) {
    throw new Error('review_action_v2_restored_execution_scope_mismatch');
  }
  if (
    !Array.isArray(parsed.workSlots) ||
    parsed.workSlots.length > expected.maxWorkSlots
  ) {
    throw new Error('review_action_v2_restored_work_slots_invalid');
  }
  const workSlots = parsed.workSlots.map(parseRestoredWorkSlot);
  if (
    new Set(workSlots.map((slot) => slot.workSlotId)).size !== workSlots.length
  ) {
    throw new Error('review_action_v2_restored_work_slot_duplicate');
  }
  if (expected.workSlots) {
    const expectedById = new Map(
      expected.workSlots.map((slot) => [slot.workSlotId, slot])
    );
    if (
      expectedById.size !== workSlots.length ||
      workSlots.some((slot) => {
        const planned = expectedById.get(slot.workSlotId);
        return (
          !planned ||
          planned.required !== slot.required ||
          planned.providerVoteIdentityHash !== slot.providerVoteIdentityHash
        );
      })
    ) {
      throw new Error('review_action_v2_restored_work_slot_plan_mismatch');
    }
  }
  return Object.freeze({
    executionId,
    version,
    streamVersion: expected.streamVersion,
    generation,
    state,
    authorizationId,
    reviewRevisionHash,
    planHash,
    workSlots: Object.freeze(workSlots),
    ...(parsed.persistedPlan !== undefined
      ? {
          persistedPlan: parsePersistedReviewPlan(parsed.persistedPlan, {
            executionId,
            generation,
            reviewRevisionHash,
            planHash,
            workSlots,
          }),
        }
      : {}),
  });
}

function parsePersistedReviewPlan(
  value: unknown,
  expected: {
    executionId: string;
    generation: string;
    reviewRevisionHash: string;
    planHash: string;
    workSlots: readonly RestoredReviewWorkSlot[];
  }
): import('../application').PersistedReviewExecutionPlan {
  if (
    !isRecord(value) ||
    value.planHash !== expected.planHash ||
    !Array.isArray(value.workSlots) ||
    value.workSlots.length !== expected.workSlots.length
  )
    throw new Error('review_action_v2_persisted_plan_invalid');
  const workSlots = value.workSlots.map((raw) => {
    if (!isRecord(raw))
      throw new Error('review_action_v2_persisted_slot_invalid');
    const matched = expected.workSlots.find(
      (slot) => slot.workSlotId === raw.workSlotId
    );
    if (
      !matched ||
      raw.providerVoteIdentityHash !== matched.providerVoteIdentityHash ||
      raw.required !== matched.required ||
      !Object.values(ReviewTaskKind).includes(raw.taskKind as ReviewTaskKind) ||
      !Object.values(ReviewExecutionProviderKind).includes(
        raw.providerKind as ReviewExecutionProviderKind
      ) ||
      !Number.isSafeInteger(raw.attemptBudget) ||
      (raw.attemptBudget as number) < 1 ||
      typeof raw.retryPolicyVersion !== 'string' ||
      typeof raw.shardKey !== 'string'
    )
      throw new Error('review_action_v2_persisted_slot_invalid');
    return {
      workSlotId: matched.workSlotId,
      providerVoteIdentityHash: matched.providerVoteIdentityHash,
      required: matched.required,
      taskKind: raw.taskKind as ReviewTaskKind,
      providerKind: raw.providerKind as ReviewExecutionProviderKind,
      shardKey: raw.shardKey,
      attemptBudget: raw.attemptBudget as number,
      retryPolicyVersion: raw.retryPolicyVersion,
      ...(typeof raw.nextAttemptOrdinal === 'number'
        ? { nextAttemptOrdinal: raw.nextAttemptOrdinal }
        : {}),
    };
  });
  const json = requireNullableString(
    value.assignmentManifestCanonicalJson,
    'persisted_assignment_manifest'
  );
  const manifestHash =
    value.assignmentManifestHash === null
      ? null
      : requireDigest(
          value.assignmentManifestHash,
          'persisted_assignment_manifest_hash'
        );
  if (json !== null) {
    let manifest: Record<string, unknown>;
    try {
      manifest = parseCanonicalObject(json);
    } catch {
      throw new Error('review_action_v2_persisted_manifest_invalid');
    }
    if (
      ![1, 2].includes(manifest.manifestVersion as number) ||
      manifest.manifestVersion !== value.assignmentManifestVersion ||
      digest(
        `rr.review-assignment-manifest.v${manifest.manifestVersion}\0${json}`
      ) !== manifestHash
    )
      throw new Error('review_action_v2_persisted_manifest_invalid');
  }
  let artifact: import('../application').PersistedReviewExecutionPlan['artifact'] =
    null;
  if (value.artifact !== null) {
    if (!isRecord(value.artifact))
      throw new Error('review_action_v2_persisted_artifact_invalid');
    const raw = value.artifact;
    if (
      raw.executionId !== expected.executionId ||
      raw.generation !== expected.generation ||
      raw.reviewRevisionHash !== expected.reviewRevisionHash ||
      typeof raw.reviewedHeadSha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(raw.reviewedHeadSha) ||
      typeof raw.projectionEnvelopeVersion !== 'number'
    )
      throw new Error('review_action_v2_persisted_artifact_scope_mismatch');
    artifact = {
      artifactId: requireString(raw.artifactId, 'persisted_artifact_id'),
      executionId: expected.executionId,
      generation: expected.generation,
      reviewedHeadSha: raw.reviewedHeadSha,
      reviewRevisionHash: expected.reviewRevisionHash,
      projectionHash: requireDigest(
        raw.projectionHash,
        'persisted_projection_hash'
      ),
      projectionEnvelopeVersion: raw.projectionEnvelopeVersion,
      projectionEnvelopeCanonicalJson: requireString(
        raw.projectionEnvelopeCanonicalJson,
        'persisted_projection_envelope'
      ),
      lifecycleStateHash: requireDigest(
        raw.lifecycleStateHash,
        'persisted_lifecycle_state'
      ),
      commandLedgerWatermark: requireDecimal(
        raw.commandLedgerWatermark,
        'persisted_ledger_watermark'
      ),
      publicationAttemptId: requireString(
        raw.publicationAttemptId,
        'persisted_publication_id'
      ),
    };
  }
  return Object.freeze({
    ...(value.compatibilityKey !== undefined
      ? {
          compatibilityKey: requireDigest(
            value.compatibilityKey,
            'persisted_compatibility_key'
          ),
        }
      : {}),
    ...(value.unattachedAcceptedManifests !== undefined
      ? {
          unattachedAcceptedManifests: parseUnattachedAcceptedManifests(
            value.unattachedAcceptedManifests,
            expected.workSlots,
            workSlots
          ),
        }
      : {}),
    ...(value.acceptedManifests !== undefined
      ? {
          acceptedManifests: parseAcceptedRestoreManifests(
            value.acceptedManifests,
            expected.workSlots
          ),
        }
      : {}),
    planHash: expected.planHash,
    assignmentManifestVersion: value.assignmentManifestVersion as number | null,
    assignmentManifestHash: manifestHash,
    assignmentManifestCanonicalJson: json,
    workSlots,
    artifact,
  });
}

function parseUnattachedAcceptedManifests(
  value: unknown,
  slots: readonly RestoredReviewWorkSlot[],
  persistedSlots: readonly (ReviewWorkSlotPlan & {
    readonly nextAttemptOrdinal?: number;
  })[]
): readonly PersistedUnattachedReviewManifest[] {
  if (!Array.isArray(value) || value.length > slots.length)
    throw new Error('review_restore_unattached_manifests_invalid');
  const seen = new Set<string>();
  return Object.freeze(
    value.map((raw) => {
      if (!isRecord(raw))
        throw new Error('review_restore_unattached_manifest_invalid');
      requireExactKeys(raw, [
        'workSlotId',
        'manifestCanonicalJson',
        'manifestKey',
        'providerInvocationKey',
        'providerVoteIdentityHash',
        'observationId',
        'payloadHash',
        'sourceLeaseId',
        'sourceFencingToken',
        'sourceOwnerIdHash',
      ]);
      const workSlotId = requireString(
        raw.workSlotId,
        'restore_manifest_work_slot'
      );
      const slot = slots.find(
        (candidate) => candidate.workSlotId === workSlotId
      );
      const persisted = persistedSlots.find(
        (candidate) => candidate.workSlotId === workSlotId
      );
      if (
        !slot ||
        slot.state !== RestoredReviewWorkSlotState.Exhausted ||
        slot.activeLeaseId !== null ||
        slot.acceptedObservationRefId !== null ||
        persisted?.taskKind !== ReviewTaskKind.FindingDiscovery ||
        persisted.attemptBudget !== 1 ||
        persisted.nextAttemptOrdinal !== 2 ||
        seen.has(workSlotId) ||
        raw.providerVoteIdentityHash !== slot.providerVoteIdentityHash
      )
        throw new Error('review_restore_unattached_manifest_scope_mismatch');
      seen.add(workSlotId);
      const manifestCanonicalJson = requireString(
        raw.manifestCanonicalJson,
        'restore_prepared_manifest'
      );
      parseCanonicalObject(manifestCanonicalJson);
      return Object.freeze({
        workSlotId,
        manifestCanonicalJson,
        manifestKey: requireDigest(raw.manifestKey, 'restore_manifest_key'),
        providerInvocationKey: requireDigest(
          raw.providerInvocationKey,
          'restore_provider_invocation_key'
        ),
        providerVoteIdentityHash: slot.providerVoteIdentityHash,
        observationId: requireString(
          raw.observationId,
          'restore_observation_id'
        ),
        payloadHash: requireDigest(raw.payloadHash, 'restore_payload_hash'),
        sourceLeaseId: requireString(
          raw.sourceLeaseId,
          'restore_source_lease_id'
        ),
        sourceFencingToken: requireDecimal(
          raw.sourceFencingToken,
          'restore_source_fencing_token'
        ),
        sourceOwnerIdHash: requireDigest(
          raw.sourceOwnerIdHash,
          'restore_source_owner_hash'
        ),
      });
    })
  );
}

function parseAcceptedRestoreManifests(
  value: unknown,
  slots: readonly {
    workSlotId: string;
    providerVoteIdentityHash: string;
    state: RestoredReviewWorkSlotState;
  }[]
) {
  if (!Array.isArray(value) || value.length > slots.length)
    throw new Error('review_restore_accepted_manifests_invalid');
  const seen = new Set<string>();
  return Object.freeze(
    value.map((raw) => {
      if (!isRecord(raw))
        throw new Error('review_restore_accepted_manifest_invalid');
      requireExactKeys(raw, [
        'workSlotId',
        'manifestCanonicalJson',
        'manifestKey',
        'providerInvocationKey',
        'providerVoteIdentityHash',
      ]);
      const workSlotId = requireString(
        raw.workSlotId,
        'restore_manifest_work_slot'
      );
      const slot = slots.find(
        (candidate) => candidate.workSlotId === workSlotId
      );
      if (
        !slot ||
        slot.state !== RestoredReviewWorkSlotState.Satisfied ||
        seen.has(workSlotId) ||
        raw.providerVoteIdentityHash !== slot.providerVoteIdentityHash
      )
        throw new Error('review_restore_accepted_manifest_scope_mismatch');
      seen.add(workSlotId);
      const manifestCanonicalJson = requireString(
        raw.manifestCanonicalJson,
        'restore_prepared_manifest'
      );
      parseCanonicalObject(manifestCanonicalJson);
      return Object.freeze({
        workSlotId,
        manifestCanonicalJson,
        manifestKey: requireDigest(raw.manifestKey, 'restore_manifest_key'),
        providerInvocationKey: requireDigest(
          raw.providerInvocationKey,
          'restore_provider_invocation_key'
        ),
        providerVoteIdentityHash: slot.providerVoteIdentityHash,
      });
    })
  );
}

function parseRestoredWorkSlot(value: unknown) {
  if (!isRecord(value)) {
    throw new Error('review_action_v2_restored_work_slot_invalid');
  }
  requireExactKeys(value, [
    'acceptedObservationRefId',
    'activeLeaseId',
    'providerVoteIdentityHash',
    'required',
    'state',
    'workSlotId',
  ]);
  const state = parseRestoredWorkSlotState(value.state);
  const activeLeaseId = requireNullableString(
    value.activeLeaseId,
    'active_lease_id'
  );
  const acceptedObservationRefId = requireNullableString(
    value.acceptedObservationRefId,
    'accepted_observation_ref_id'
  );
  if (
    (state === RestoredReviewWorkSlotState.Leased) !==
      (activeLeaseId !== null) ||
    (state === RestoredReviewWorkSlotState.Satisfied) !==
      (acceptedObservationRefId !== null) ||
    (acceptedObservationRefId !== null &&
      !/^obsref:[a-f0-9]{64}$/.test(acceptedObservationRefId))
  ) {
    throw new Error('review_action_v2_restored_work_slot_state_invalid');
  }
  return Object.freeze({
    workSlotId: requireString(value.workSlotId, 'restored_work_slot_id'),
    state,
    required: requireBoolean(value.required, 'restored_work_slot_required'),
    providerVoteIdentityHash: requireDigest(
      value.providerVoteIdentityHash,
      'restored_provider_vote_identity_hash'
    ),
    activeLeaseId,
    acceptedObservationRefId,
  });
}

function parseRestoredExecutionState(
  value: unknown
): RestoredReviewExecutionState {
  if (
    typeof value !== 'string' ||
    !Object.values(RestoredReviewExecutionState).includes(
      value as RestoredReviewExecutionState
    )
  ) {
    throw new Error('review_action_v2_restored_execution_state_invalid');
  }
  return value as RestoredReviewExecutionState;
}

function parseRestoredWorkSlotState(
  value: unknown
): RestoredReviewWorkSlotState {
  if (
    typeof value !== 'string' ||
    !Object.values(RestoredReviewWorkSlotState).includes(
      value as RestoredReviewWorkSlotState
    )
  ) {
    throw new Error('review_action_v2_restored_work_slot_state_invalid');
  }
  return value as RestoredReviewWorkSlotState;
}

function parseAuthorizationFacts(value: string | undefined) {
  const parsed = parseCanonicalObject(value);
  const providerVoteLanes = parseProviderVoteLanes(parsed.providerVoteLanes);
  const hasWorkflowIdentityHash = Object.prototype.hasOwnProperty.call(
    parsed,
    'workflowIdentityHash'
  );
  const hasReviewInvestigation = Object.prototype.hasOwnProperty.call(
    parsed,
    'reviewInvestigation'
  );
  const reviewInvestigation = !hasReviewInvestigation
    ? undefined
    : parseOptionalReviewInvestigationCapability(
        parsed.reviewInvestigation,
        providerVoteLanes
      );
  const facts = {
    workspaceId: requireString(parsed.workspaceId, 'workspace_id'),
    repositoryConnectionId: requireString(
      parsed.repositoryConnectionId,
      'repository_connection_id'
    ),
    scmRepositoryIdentityId: requireString(
      parsed.scmRepositoryIdentityId,
      'scm_repository_identity_id'
    ),
    pullRequestNumber: requirePositiveInteger(
      parsed.pullRequestNumber,
      'pull_request_number'
    ),
    sourceRunId: requireString(parsed.sourceRunId, 'source_run_id'),
    sourceRunAttempt: requireString(
      parsed.sourceRunAttempt,
      'source_run_attempt'
    ),
    baseSha: requireCommitSha(parsed.baseSha, 'base_sha'),
    mergeBaseSha: requireCommitSha(parsed.mergeBaseSha, 'merge_base_sha'),
    headSha: requireCommitSha(parsed.headSha, 'head_sha'),
    reviewRevisionHash: requireDigest(
      parsed.reviewRevisionHash,
      'review_revision_hash'
    ),
    trustDomain: requireString(parsed.trustDomain, 'trust_domain'),
    producerReleaseId: requireString(
      parsed.producerReleaseId,
      'facts_producer_release_id'
    ),
    selectedProtocolVersion: requireString(
      parsed.selectedProtocolVersion,
      'selected_protocol_version'
    ),
    schemaDigest: requireDigest(parsed.schemaDigest, 'schema_digest'),
    ...(hasWorkflowIdentityHash
      ? {
          workflowIdentityHash: requireDigest(
            parsed.workflowIdentityHash,
            'workflow_identity_hash'
          ),
        }
      : {}),
    ...(reviewInvestigation === undefined ? {} : { reviewInvestigation }),
    providerVoteLanes,
  };
  const expectedKeys = [
    'baseSha',
    'headSha',
    'mergeBaseSha',
    'producerReleaseId',
    'providerVoteLanes',
    'pullRequestNumber',
    'repositoryConnectionId',
    ...(hasReviewInvestigation ? ['reviewInvestigation'] : []),
    'reviewRevisionHash',
    'schemaDigest',
    'scmRepositoryIdentityId',
    'selectedProtocolVersion',
    'sourceRunAttempt',
    'sourceRunId',
    'trustDomain',
    'workspaceId',
    ...(hasWorkflowIdentityHash ? ['workflowIdentityHash'] : []),
  ];
  if (Object.keys(parsed).sort().join(',') !== expectedKeys.sort().join(',')) {
    throw new Error('review_action_v2_authorization_facts_fields_invalid');
  }
  return facts;
}

function parseProviderVoteLanes(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('review_action_v2_provider_vote_lanes_invalid');
  }
  return Object.freeze(
    value.map((lane) => {
      if (!isRecord(lane)) {
        throw new Error('review_action_v2_provider_vote_lane_invalid');
      }
      const providerKind = requireString(lane.providerKind, 'provider_kind');
      if (
        !Object.values(ReviewExecutionProviderKind).includes(
          providerKind as ReviewExecutionProviderKind
        )
      ) {
        throw new Error('review_action_v2_provider_kind_invalid');
      }
      return Object.freeze({
        providerKind: providerKind as ReviewExecutionProviderKind,
        providerVoteIdentityHash: requireDigest(
          lane.providerVoteIdentityHash,
          'provider_vote_identity_hash'
        ),
      });
    })
  );
}

function parseOptionalReviewInvestigationCapability(
  value: unknown,
  providerVoteLanes: readonly Readonly<{
    providerKind: ReviewExecutionProviderKind;
  }>[]
): ReviewInvestigationCapabilityDescriptor | undefined {
  try {
    return parseReviewInvestigationCapability(value, providerVoteLanes);
  } catch (error) {
    emitReviewInvestigationTelemetry(
      `Review investigation authorization descriptor: accepted=false reason=${safeInvestigationDescriptorRejectionReason(
        error
      )}`
    );
    return undefined;
  }
}

function safeInvestigationDescriptorRejectionReason(error: unknown): string {
  const reason = error instanceof Error ? error.message : '';
  return /^review_action_v2_review_investigation_[a-z_]+$/u.test(reason)
    ? reason
    : 'review_action_v2_review_investigation_invalid';
}

function parseReviewInvestigationCapability(
  value: unknown,
  providerVoteLanes: readonly Readonly<{
    providerKind: ReviewExecutionProviderKind;
  }>[]
): ReviewInvestigationCapabilityDescriptor {
  if (!isRecord(value)) {
    throw new Error('review_action_v2_review_investigation_invalid');
  }
  return parseReviewInvestigationCapabilityV3(value, providerVoteLanes);
}

function parseReviewInvestigationCapabilityV3(
  value: Record<string, unknown>,
  providerVoteLanes: readonly Readonly<{
    providerKind: ReviewExecutionProviderKind;
  }>[]
) {
  requireExactKeys(value, [
    'authorizationDescriptorVersion',
    'capability',
    'coverageProfileHash',
    'extensionCanonicalizerDigest',
    'extensionId',
    'extensionSchemaDigest',
    'policyHash',
    'providerCapabilities',
  ]);
  if (
    value.authorizationDescriptorVersion !==
      reviewInvestigationRolloutAuthorizationV3Contract.authorizationDescriptorVersion ||
    value.capability !== ReviewCapabilityKind.ReviewInvestigationV1 ||
    value.capability !==
      reviewInvestigationRolloutAuthorizationV3Contract.capability
  ) {
    throw new Error('review_action_v2_review_investigation_capability_invalid');
  }
  if (
    value.extensionId !==
      reviewInvestigationRolloutAuthorizationV3Contract.extensionContract
        .extensionId ||
    value.extensionId !== reviewInvestigationExtensionV1.extensionId ||
    value.extensionSchemaDigest !==
      reviewInvestigationExtensionV1.schemaDigest ||
    value.extensionCanonicalizerDigest !==
      reviewInvestigationExtensionV1.canonicalizerDigest
  ) {
    throw new Error(
      'review_action_v2_review_investigation_extension_contract_invalid'
    );
  }
  if (
    !Array.isArray(value.providerCapabilities) ||
    value.providerCapabilities.length === 0 ||
    value.providerCapabilities.length > 2
  ) {
    throw new Error(
      'review_action_v2_review_investigation_provider_capabilities_invalid'
    );
  }
  const providerCapabilities = value.providerCapabilities.map((row) => {
    if (!isRecord(row)) {
      throw new Error(
        'review_action_v2_review_investigation_provider_capability_invalid'
      );
    }
    requireExactKeys(row, ['capabilities', 'providerKind']);
    const providerKind = parseInvestigationProviderKind(row.providerKind);
    if (
      !Array.isArray(row.capabilities) ||
      row.capabilities.length === 0 ||
      row.capabilities.length >
        reviewInvestigationRolloutAuthorizationV3Contract.capabilities.length
    ) {
      throw new Error(
        'review_action_v2_review_investigation_capabilities_invalid'
      );
    }
    const capabilities = row.capabilities.map(parseRolloutCapability);
    if (
      new Set(capabilities).size !== capabilities.length ||
      !isStrictlyLexicographicallySorted(capabilities) ||
      !capabilities.includes(ReviewInvestigationRolloutCapability.Recording) ||
      !isDependencyClosed(capabilities)
    ) {
      throw new Error(
        'review_action_v2_review_investigation_capabilities_not_canonical'
      );
    }
    return Object.freeze({
      providerKind,
      capabilities: Object.freeze(capabilities),
    });
  });
  const providerKinds = providerCapabilities.map((row) => row.providerKind);
  if (
    new Set(providerKinds).size !== providerKinds.length ||
    !isStrictlyLexicographicallySorted(providerKinds) ||
    !providersAreLaneAuthorized(providerKinds, providerVoteLanes)
  ) {
    throw new Error(
      'review_action_v2_review_investigation_provider_capabilities_not_canonical'
    );
  }
  return Object.freeze({
    authorizationDescriptorVersion:
      ReviewInvestigationAuthorizationDescriptorVersion.V3,
    extensionCanonicalizerDigest:
      reviewInvestigationExtensionV1.canonicalizerDigest,
    capability: ReviewCapabilityKind.ReviewInvestigationV1,
    coverageProfileHash: requireDigest(
      value.coverageProfileHash,
      'review_investigation_coverage_profile_hash'
    ),
    extensionId: reviewInvestigationExtensionV1.extensionId,
    policyHash: requireDigest(
      value.policyHash,
      'review_investigation_policy_hash'
    ),
    providerCapabilities: Object.freeze(providerCapabilities),
    extensionSchemaDigest: reviewInvestigationExtensionV1.schemaDigest,
  }) satisfies ReviewInvestigationCapabilityDescriptor;
}

function parseInvestigationProviderKind(value: unknown) {
  if (
    value !== ReviewExecutionProviderKind.Codex &&
    value !== ReviewExecutionProviderKind.ClaudeCode
  ) {
    throw new Error(
      'review_action_v2_review_investigation_provider_kind_invalid'
    );
  }
  return value;
}

function parseRolloutCapability(
  value: unknown
): ReviewInvestigationRolloutCapability {
  if (
    typeof value !== 'string' ||
    !reviewInvestigationRolloutAuthorizationV3Contract.capabilities.includes(
      value as (typeof reviewInvestigationRolloutAuthorizationV3Contract.capabilities)[number]
    )
  ) {
    throw new Error(
      'review_action_v2_review_investigation_rollout_capability_invalid'
    );
  }
  return value as ReviewInvestigationRolloutCapability;
}

function isDependencyClosed(
  capabilities: readonly ReviewInvestigationRolloutCapability[]
): boolean {
  const granted = new Set<string>(capabilities);
  const dependencies =
    reviewInvestigationRolloutAuthorizationV3Contract.dependencies as Readonly<
      Record<string, readonly string[]>
    >;
  return capabilities.every((capability) =>
    dependencies[capability].every((dependency) => granted.has(dependency))
  );
}

function providersAreLaneAuthorized(
  providerKinds: readonly (
    | ReviewExecutionProviderKind.Codex
    | ReviewExecutionProviderKind.ClaudeCode
  )[],
  providerVoteLanes: readonly Readonly<{
    providerKind: ReviewExecutionProviderKind;
  }>[]
): boolean {
  const authorized = new Set(
    providerVoteLanes.map((lane) => lane.providerKind)
  );
  return providerKinds.every((providerKind) => authorized.has(providerKind));
}

function isStrictlyLexicographicallySorted(values: readonly string[]): boolean {
  return values.every(
    (value, index) => index === 0 || values[index - 1]! < value
  );
}

function parseLease(result: {
  readonly leaseId?: string | null;
  readonly attemptId?: string | null;
  readonly leaseCapability?: string | null;
  readonly fencingToken?: string | null;
  readonly expiresAt?: string | null;
  readonly resultReportUntil?: string | null;
}): ReviewInvocationLease {
  return {
    leaseId: requireString(result.leaseId, 'lease_id'),
    attemptId: requireString(result.attemptId, 'attempt_id'),
    leaseCapability: requireString(result.leaseCapability, 'lease_capability'),
    fencingToken: requireDecimal(result.fencingToken, 'fencing_token'),
    expiresAt: requireTimestamp(result.expiresAt, 'lease_expires_at'),
    resultReportUntil: requireTimestamp(
      result.resultReportUntil,
      'result_report_until'
    ),
    renewalCeilingReached: false,
  };
}

function leaseAcquireRejectedOutcome(reason: string | null | undefined): {
  readonly status:
    | ReviewInvocationLeaseAcquireOutcomeStatus.AttemptBudgetExhausted
    | ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable
    | ReviewInvocationLeaseAcquireOutcomeStatus.InputStale;
} {
  if (reason === 'attempt_budget_exhausted') {
    return {
      status: ReviewInvocationLeaseAcquireOutcomeStatus.AttemptBudgetExhausted,
    };
  }
  if (reason === 'input_stale') {
    return { status: ReviewInvocationLeaseAcquireOutcomeStatus.InputStale };
  }
  if (reason === 'not_runnable') {
    return { status: ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable };
  }
  throw new Error(
    `review_action_v2_lease_rejected:${reason ?? 'reason_missing'}`
  );
}

function parseProtocolLimits(value: string | undefined): ReviewProtocolLimits {
  const parsed = parseCanonicalObject(value);
  const keys = [
    'maxAttemptsPerSlot',
    'maxLeaseDurationMs',
    'maxObservationBytes',
    'maxObservationFindings',
    'maxProjectionBytes',
    'maxProjectionFindings',
    'maxPublicationBodyBytes',
    'maxPublicationChunks',
    'maxPublicationOperations',
    'maxReconciliationDurationMs',
    'maxRequestBatchSize',
    'maxResultReportDurationMs',
    'maxWorkSlots',
  ] as const;
  if (Object.keys(parsed).sort().join(',') !== [...keys].sort().join(',')) {
    throw new Error('review_action_v2_protocol_limits_fields_invalid');
  }
  return Object.fromEntries(
    keys.map((key) => [key, requirePositiveInteger(parsed[key], key)])
  ) as unknown as ReviewProtocolLimits;
}

function parsePublicationOutcome(value: string | null | undefined) {
  switch (value) {
    case ReviewPublicationState.Succeeded:
      return ReviewPublicationState.Succeeded;
    case 'superseded_no_effect':
    case 'failed_no_effect':
    case ReviewPublicationState.NotApplied:
      return ReviewPublicationState.NotApplied;
    case ReviewPublicationState.StaleCompensated:
      return ReviewPublicationState.StaleCompensated;
    case ReviewPublicationState.StaleVisible:
      return ReviewPublicationState.StaleVisible;
    case ReviewPublicationState.TerminalUnknown:
      return ReviewPublicationState.TerminalUnknown;
    default:
      throw new Error('review_action_v2_publication_outcome_unknown');
  }
}

function parseExactRevisionAttachment(
  capability: string,
  attachmentKind: string | null,
  reuseSafetyDecisionHash: string | null | undefined,
  sourceFacts: AdoptionSourceFacts | null
) {
  if (attachmentKind !== 'exact_revision_reuse' || sourceFacts !== null) {
    throw new Error('review_action_v2_cross_revision_reuse_forbidden');
  }
  return Object.freeze({
    kind: 'exact_revision_reuse' as const,
    capability: requireString(capability, 'attachment_capability'),
    reuseSafetyDecisionHash: requireDigest(
      reuseSafetyDecisionHash,
      'reuse_safety_decision_hash'
    ),
  });
}

function parseSameExecutionAttachment(
  attachmentKind: string | null,
  reuseSafetyDecisionHash: string | null | undefined,
  sourceFacts: AdoptionSourceFacts | null
) {
  if (
    attachmentKind !== null ||
    reuseSafetyDecisionHash != null ||
    sourceFacts === null
  ) {
    throw new Error('review_action_v2_same_execution_attachment_invalid');
  }
  return Object.freeze({ kind: 'same_execution' as const, ...sourceFacts });
}

type AdoptionSourceFacts = Readonly<{
  sourceLeaseId: string;
  sourceFencingToken: string;
  sourceOwnerIdHash: string;
}>;

function parseAdoptionSourceFacts(result: {
  readonly sourceLeaseId?: string | null;
  readonly sourceFencingToken?: string | null;
  readonly sourceOwnerIdHash?: string | null;
}): AdoptionSourceFacts | null {
  const sourceLeaseId = result.sourceLeaseId ?? null;
  const sourceFencingToken = result.sourceFencingToken ?? null;
  const sourceOwnerIdHash = result.sourceOwnerIdHash ?? null;
  if (
    sourceLeaseId === null &&
    sourceFencingToken === null &&
    sourceOwnerIdHash === null
  ) {
    return null;
  }
  return Object.freeze({
    sourceLeaseId: requireString(sourceLeaseId, 'source_lease_id'),
    sourceFencingToken: requireDecimal(
      sourceFencingToken,
      'source_fencing_token'
    ),
    sourceOwnerIdHash: requireDigest(sourceOwnerIdHash, 'source_owner_id_hash'),
  });
}

function adoptionFactsCanonicalJson(
  input: Parameters<ReviewActionV2ControlPlanePort['adoptObservation']>[0]
): string {
  return JSON.stringify(
    canonicalize({
      observationId: input.observation.observationId,
      sourceExecutionId: input.execution.executionId,
      sourceLeaseId: input.source.sourceLeaseId,
      sourceFencingToken: input.source.sourceFencingToken,
      providerInvocationKey: input.observation.providerInvocationKey,
      providerVoteIdentityHash: input.observation.providerVoteIdentityHash,
      manifestKey: input.manifest.manifestKey,
      payloadHash: input.observation.payloadHash,
      byteCount: input.observation.byteCount,
      findingCount: input.observation.findingCount,
      actualModel: input.observation.actualModel,
      qualityFlags: input.observation.qualityFlags,
      transportAttemptCount: input.observation.transportAttemptCount,
      eligibilityPolicyVersion: input.observation.eligibilityPolicyVersion,
      planHash: input.planHash,
      reviewRevisionHash: input.authorization.facts.reviewRevisionHash,
    })
  );
}

function requireMutationApplied(
  status: ReviewExecutionMutationResultStatus,
  operation: string
): void {
  if (
    status !== ReviewExecutionMutationResultStatus.Applied &&
    status !== ReviewExecutionMutationResultStatus.Restored
  ) {
    throw new Error(`review_action_v2_${operation}_${status}`);
  }
}

function isBenignSupersedeTargetRevisionMismatch(error: unknown): boolean {
  return (
    error instanceof ReviewActionV2ClientError &&
    error.operationId === ReviewActionV2OperationId.ReviewExecutionSupersede &&
    error.protocolErrorCode === ReviewActionV2ProtocolErrorCode.Forbidden &&
    error.issues?.includes('target_revision_mismatch') === true
  );
}

function parseCanonicalObject(value: string | null | undefined) {
  if (!value) throw new Error('review_action_v2_canonical_json_missing');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error('review_action_v2_canonical_json_invalid', {
      cause: error,
    });
  }
  if (!isRecord(parsed) || JSON.stringify(canonicalize(parsed)) !== value) {
    throw new Error('review_action_v2_canonical_json_invalid');
  }
  return parsed;
}

function requireCanonicalJson(
  value: string | null | undefined,
  field: string
): string {
  if (!value) throw new Error(`review_action_v2_${field}_missing`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`review_action_v2_${field}_invalid`, { cause: error });
  }
  if (JSON.stringify(canonicalize(parsed)) !== value) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return value;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])])
    );
  }
  return value;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`review_action_v2_${field}_missing`);
  }
  return value;
}

function requireNullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  return requireString(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return value;
}

function requireExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[]
): void {
  if (
    Object.keys(value).sort().join(',') !== [...expectedKeys].sort().join(',')
  ) {
    throw new Error('review_action_v2_canonical_json_fields_invalid');
  }
}

function requireDecimal(value: unknown, field: string): string {
  const parsed = requireString(value, field);
  if (!/^(0|[1-9][0-9]*)$/.test(parsed)) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return parsed;
}

function requireDigest(value: unknown, field: string): string {
  const parsed = requireString(value, field);
  if (!/^[a-f0-9]{64}$/.test(parsed)) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return parsed;
}

function requireCommitSha(value: unknown, field: string): string {
  const parsed = requireString(value, field).toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(parsed)) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return parsed;
}

function requireStringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return Object.freeze([...value]);
}

function requireTimestamp(value: unknown, field: string): string {
  const parsed = requireString(value, field);
  if (!Number.isFinite(Date.parse(parsed))) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return parsed;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return value as number;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return value as number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function deterministicIdempotencyKey(
  purpose: string,
  parts: readonly string[]
): string {
  return `rr:${purpose}:${digest(
    JSON.stringify({
      parts,
      purpose,
    })
  )}`;
}
