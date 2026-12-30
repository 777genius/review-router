import type { AdmittedGatewayCodexModelSettings } from '../../control-plane/admitted-gateway-codex-model-settings';
import { lifecycleVerificationContract } from '../../control-plane/generated/review-action-v2/companion-contracts';
import { createHash } from 'crypto';
import type {
  ReviewMemorySession,
  ReviewMemorySnapshot,
} from '../../control-plane/review-memory-v2';
import { memorySnapshotForTask } from '../../control-plane/review-memory-v2';
import { PromptBuilder } from '../../analysis/llm/prompt-builder';
import {
  canonicalizeProviderInvocationManifestV1,
  providerInvocationManifestV1CanonicalizerDescriptor,
  providerInvocationIdentityPreimageV1,
  serializeProviderInvocationManifestV1CanonicalWireJson,
} from '../../control-plane/generated/review-action-v2/provider-invocation-manifest-v1';
import {
  canonicalizeProviderInvocationManifestV2,
  serializeProviderInvocationManifestV2CanonicalWireJson,
} from '../../control-plane/generated/review-action-v2/provider-invocation-manifest-v2';
import {
  canonicalizeProviderInvocationManifestV3,
  serializeProviderInvocationManifestV3CanonicalWireJson,
} from '../../control-plane/generated/review-action-v2/provider-invocation-manifest-v3';
import { reviewActionV2PublishedSchemaDigest } from '../../control-plane/generated/review-action-v2/review-action-v2';
import {
  canonicalizePrDescriptionInvocationManifestV1,
  serializePrDescriptionInvocationManifestV1CanonicalWireJson,
} from '../../control-plane/generated/review-action-v2/pr-description-invocation-manifest-v1';
import { CodexProvider } from '../../providers/codex';
import type { issueRelatedTargetContext } from './issued-related-target-context';
import { attachOcrRelatedTargetEvidence } from './ocr-related-target-evidence';
import {
  renderOcrRelatedTargetSuffix,
  OCR_RELATED_CONTEXT_OPEN,
  OCR_RELATED_CONTEXT_CLOSE,
} from '../../control-plane/generated/review-action-v2/review-ocr-related-context-rule';
import {
  PROVIDER_EXECUTION_CONTRACT_VERSION,
  type PreparedProviderInvocation,
  type ProviderCredentialLease,
} from '../../providers/prepared-invocation';
import type { LifecycleTarget, PRContext, ReviewConfig } from '../../types';
import { logger } from '../../utils/logger';
import { LOCAL_MODEL_CAPABILITY_ENV } from './account-gateway-model-transport';
import { emitReviewInvestigationTelemetry } from './review-investigation-telemetry';
import {
  ReviewInvocationConfigurationMismatchError,
  ReviewInvocationConfigurationMismatchReason,
  ReviewContextInspectionFailure,
  ReviewContextInspectionFailureReason,
  ReviewExecutionProviderKind,
  ReviewTaskKind,
  RetryableReviewContextInspectionFailure,
  type PreparedReviewInvocation,
  type PreparedReviewInvocationPort,
  type ProviderInvocationManifestAssemblerPort,
  type ReviewInvocationLeaseSupervisorPort,
  type ReviewInvocationLease,
  type ReviewOrchestrationDelayPort,
  type ReviewOrchestrationIdentityPort,
  type ReviewRunAuthorization,
  type ReviewWorkSlotPlan,
} from '../application';
import {
  createProviderVisibleReviewCoverage,
  createReviewPromptCoverageManifest,
  serializeProviderVisibleReviewCoverage,
} from '../domain';
import { normalizeReviewObservation } from './review-observation-normalizer';
import { ContextGatewayLeaseAuthorityKind } from '../../context-gateway/context-gateway-lease-authority';
import type { ContextGatewayInvocationSessionFactoryPort } from './context-gateway-invocation-session';
import { buildReviewAgentTurnOutputSchema } from '../../review-investigation/domain/turn-observation';
import {
  REVIEW_INVESTIGATION_PROBE_POLICY_VERSION,
  REVIEW_INVESTIGATION_SEARCH_POLICY_VERSION,
  ReviewInvestigationProbePlanStatus,
} from '../../review-investigation/domain/deterministic-context-probe-plan';
import { buildReviewInvestigationSeedEnvelope } from '../../review-investigation/domain/review-investigation-seed-envelope';
import { REVIEW_INVESTIGATION_TURN_PROMPT_CONTRACT_HASH } from '../../review-investigation/application/review-investigation-turn-prompt';
import type { CodexAppServerReasoningEffort } from '../../review-investigation/infrastructure/codex-app-server-protocol';

export type CodexReviewAssignment = {
  readonly workSlot: ReviewWorkSlotPlan;
  readonly reviewRevisionHash: string;
  readonly mergeBaseSha: string;
  readonly context: PRContext;
  readonly lifecycleTargets: readonly LifecycleTarget[];
  readonly liveLifecycleStateHash: string;
};

export type CodexPreparedReviewInvocation = PreparedReviewInvocation & {
  /** In-memory only: contains review context; never log or persist these bytes. */
  readonly manifestPreimages: Readonly<{
    providerCapabilityHash: string;
    providerRequestEnvelopeHash: string;
    outputSchemaHash: string;
    filePatchManifestHash: string;
    contextManifestHash: string;
    lifecycleTargetSetHash: string | null;
    toolPolicyHash: string;
    baseTreeHash: string | null;
    environmentContractHash: string;
  }>;
};

/** Shared prompt/coverage preparation, before any provider or gateway preparation. */
export async function prepareCodexReviewPrompt(
  promptBuilder: Pick<PromptBuilder, 'buildPreparedV2'>,
  assignment: CodexReviewAssignment,
  investigationManifestBindingEnabled: boolean,
  memorySnapshot?: ReviewMemorySnapshot | null
) {
  // Companion purpose authority is issued by the server, never inferred from
  // the existence of a review receipt or from an application-side preflight.
  if (investigationManifestBindingEnabled)
    memorySnapshot = memorySnapshotForTask(memorySnapshot, 'investigation');
  const effectiveLifecycleTargets = investigationManifestBindingEnabled
    ? []
    : assignment.lifecycleTargets;
  const preparedPrompt = await (memorySnapshot === undefined
    ? promptBuilder.buildPreparedV2(
        assignment.context,
        assignment.context.number,
        [...effectiveLifecycleTargets]
      )
    : promptBuilder.buildPreparedV2(
        assignment.context,
        assignment.context.number,
        [...effectiveLifecycleTargets],
        memorySnapshot
      ));
  const coverageManifest = createReviewPromptCoverageManifest({
    workSlotId: assignment.workSlot.workSlotId,
    reviewRevisionHash: assignment.reviewRevisionHash,
    assignedPaths: assignment.context.files.map((file) => file.filename),
    pathCoverage: preparedPrompt.pathCoverage,
  });
  const providerVisibleCoverage =
    createProviderVisibleReviewCoverage(coverageManifest);
  const coverageCanonicalJson = serializeProviderVisibleReviewCoverage(
    providerVisibleCoverage
  );
  const prompt = `${preparedPrompt.prompt}\n\nREVIEWROUTER_COVERAGE_MANIFEST_V3_BASE64URL:${Buffer.from(
    coverageCanonicalJson,
    'utf8'
  ).toString('base64url')}`;
  const investigationContextPrompt = `${preparedPrompt.investigationContextPrompt}\n\nREVIEWROUTER_COVERAGE_MANIFEST_V3_BASE64URL:${Buffer.from(
    coverageCanonicalJson,
    'utf8'
  ).toString('base64url')}`;
  const revision = Object.freeze({
    baseSha: assignment.context.baseSha,
    mergeBaseSha: assignment.mergeBaseSha,
    headSha: assignment.context.headSha,
  });
  const manifestPreimages = Object.freeze({
    filePatchManifestHash: canonicalJson(
      assignment.context.files.map((file) => ({
        additions: file.additions,
        changes: file.changes,
        deletions: file.deletions,
        filename: file.filename,
        patch: file.patch ?? null,
        previousFilename: file.previousFilename ?? null,
        status: file.status,
      }))
    ),
    contextManifestHash: canonicalJson({
      ...(preparedPrompt.reviewSkills === undefined
        ? {}
        : { reviewSkills: preparedPrompt.reviewSkills }),
      ...(preparedPrompt.memoryBundleHash === undefined
        ? {}
        : { memoryBundleHash: preparedPrompt.memoryBundleHash }),
      author: assignment.context.author,
      body: assignment.context.body,
      coverageHash: providerVisibleCoverage.coverageHash,
      lifecycleTargetIds: effectiveLifecycleTargets
        .map((target) => target.targetId)
        .sort(),
      investigationProbePlanHash:
        preparedPrompt.investigationProbePlan.planHash,
      investigationProbePlanStatus:
        preparedPrompt.investigationProbePlan.status,
      number: assignment.context.number,
      title: assignment.context.title,
    }),
    lifecycleTargetSetHash:
      effectiveLifecycleTargets.length > 0
        ? canonicalJson(
            effectiveLifecycleTargets
              .map((target) => ({
                fingerprint: target.fingerprint,
                targetId: target.targetId,
              }))
              .sort((left, right) =>
                compareCodeUnits(left.targetId, right.targetId)
              )
          )
        : null,
  });
  return Object.freeze({
    effectiveLifecycleTargets,
    preparedPrompt,
    coverageManifest,
    providerVisibleCoverage,
    coverageCanonicalJson,
    prompt,
    investigationContextPrompt,
    revision,
    manifestPreimages,
  });
}

export class CodexReviewInvocationAdapter implements PreparedReviewInvocationPort {
  private readonly assignments = new Map<string, CodexReviewAssignment>();
  private readonly prepared = new WeakMap<
    object,
    Readonly<{
      prompt: string;
      revision: Readonly<{
        baseSha: string;
        mergeBaseSha: string;
        headSha: string;
      }>;
      relatedTargetIds?: readonly string[];
      relatedTargetSuffix?: string;
      relatedTargetContextCanonicalJson?: string;
    }>
  >();

  constructor(
    private readonly provider: CodexProvider,
    private readonly promptBuilder: PromptBuilder,
    assignments: readonly CodexReviewAssignment[],
    private readonly timeoutMs: number,
    private readonly agenticContext: boolean,
    private readonly contextGateway?: ContextGatewayInvocationSessionFactoryPort,
    private readonly investigationManifestBindingEnabled = false,
    private readonly investigationReasoningEffort: CodexAppServerReasoningEffort | null = 'xhigh',
    private readonly directCredentialLease?: () => ProviderCredentialLease,
    private readonly gatewayModelSettings?: AdmittedGatewayCodexModelSettings,
    private readonly reviewMemory?: Pick<ReviewMemorySession, 'current'>,
    private readonly relatedTargetContext?: Readonly<{
      issue(
        input: Readonly<{
          executionId: string;
          workSlotId: string;
          assignedPaths: readonly string[];
        }>
      ): ReturnType<typeof issueRelatedTargetContext>;
      profile: Readonly<{
        profileRef: string;
        binarySha256: string;
        packageVersion: string;
      }>;
    }>
  ) {
    for (const assignment of assignments) {
      if (this.assignments.has(assignment.workSlot.workSlotId)) {
        throw new Error('review_action_v2_assignment_duplicate');
      }
      this.assignments.set(assignment.workSlot.workSlotId, assignment);
    }
  }

  private credentialsForInvocation(
    session?: ProviderCredentialLease
  ): ProviderCredentialLease | undefined {
    if (!this.directCredentialLease) return session;
    const direct = this.directCredentialLease();
    const environment = direct.environment;
    if (
      direct.bearerToken !== undefined ||
      !environment ||
      Object.keys(environment).join(',') !== LOCAL_MODEL_CAPABILITY_ENV ||
      !/^Bearer [a-f0-9]{64}$/.test(
        environment[LOCAL_MODEL_CAPABILITY_ENV] ?? ''
      ) ||
      session?.environment?.OPENROUTER_API_KEY !== undefined ||
      session?.environment?.[LOCAL_MODEL_CAPABILITY_ENV] !== undefined
    )
      throw new Error('review_action_v2_direct_credential_lease_invalid');
    return {
      ...session,
      environment: Object.freeze({ ...environment, ...session?.environment }),
    };
  }

  async prepare(
    input: Parameters<PreparedReviewInvocationPort['prepare']>[0]
  ): Promise<CodexPreparedReviewInvocation> {
    const assignment = this.assignments.get(input.workSlot.workSlotId);
    if (!assignment || assignment.workSlot !== input.workSlot) {
      throw new Error('review_action_v2_assignment_missing');
    }
    // Snapshot all issuer inputs before the first await.
    const providerVoteIdentityHash =
      assignment.workSlot.providerVoteIdentityHash;
    if (!/^[a-f0-9]{64}$/.test(providerVoteIdentityHash))
      throw new Error('review_action_v2_provider_vote_lane_invalid');
    const assignedPaths = Object.freeze(
      assignment.context.files.map((f) => f.filename).sort()
    );
    const capturedRevision = Object.freeze({
      baseSha: assignment.context.baseSha,
      mergeBaseSha: assignment.mergeBaseSha,
      headSha: assignment.context.headSha,
    });
    // R01 context belongs to finding discovery only; other task kinds retain
    // their independent, already admitted lifecycle/description contracts.
    const rawRelated =
      assignment.workSlot.taskKind === ReviewTaskKind.FindingDiscovery
        ? this.relatedTargetContext
        : undefined;
    const relatedTarget = rawRelated
      ? Object.freeze({
          issue: rawRelated.issue.bind(rawRelated),
          profile: Object.freeze({
            profileRef: rawRelated.profile.profileRef,
            binarySha256: rawRelated.profile.binarySha256,
            packageVersion: rawRelated.profile.packageVersion,
          }),
        })
      : undefined;
    const original = input.originalManifest
      ? (JSON.parse(input.originalManifest.manifestCanonicalJson) as {
          manifestVersion?: unknown;
          relatedTargetContextCanonicalJson?: unknown;
        })
      : undefined;
    const {
      effectiveLifecycleTargets,
      preparedPrompt,
      coverageManifest,
      prompt: basePrompt,
      investigationContextPrompt,
      revision,
      manifestPreimages,
    } = await prepareCodexReviewPrompt(
      this.promptBuilder,
      assignment,
      this.investigationManifestBindingEnabled,
      input.originalManifest ? undefined : this.reviewMemory?.current()
    );
    // Context is available only from the scoped server issuer, never from PR
    // text. A resumed negotiated invocation must recover the identical context.
    if (
      assignment.workSlot.providerVoteIdentityHash !==
        providerVoteIdentityHash ||
      canonicalJson(revision) !== canonicalJson(capturedRevision) ||
      canonicalJson(assignment.context.files.map((f) => f.filename).sort()) !==
        canonicalJson(assignedPaths)
    )
      throw new Error('review_related_context_assignment_changed');
    if (original?.manifestVersion === 3 && !relatedTarget)
      throw new Error('review_related_context_restore_unavailable');
    if (original && original.manifestVersion !== 3 && relatedTarget)
      throw new Error('review_related_context_legacy_restore_denied');
    let relatedContext:
      | Awaited<ReturnType<typeof issueRelatedTargetContext>>
      | undefined;
    if (relatedTarget) {
      if (
        !input.executionId ||
        assignment.workSlot.taskKind !== ReviewTaskKind.FindingDiscovery ||
        this.investigationManifestBindingEnabled ||
        effectiveLifecycleTargets.length
      )
        throw new Error('review_related_context_codex_mode_unsupported');
      const profile = relatedTarget.profile;
      if (
        !profile ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(profile.profileRef) ||
        !/^[a-f0-9]{64}$/.test(profile.binarySha256) ||
        !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(profile.packageVersion)
      )
        throw new Error('review_related_context_codex_profile_invalid');
      input.signal?.throwIfAborted();
      const issued = await relatedTarget.issue({
        executionId: input.executionId,
        workSlotId: assignment.workSlot.workSlotId,
        assignedPaths,
      });
      input.signal?.throwIfAborted();
      relatedContext = Object.freeze({
        canonicalContext: issued.canonicalContext,
        contextHash: issued.contextHash,
        targets: Object.freeze(
          issued.targets.map((target) => Object.freeze({ ...target }))
        ),
      });
      if (
        original &&
        original.relatedTargetContextCanonicalJson !==
          relatedContext.canonicalContext
      )
        throw new Error('review_related_context_restore_changed');
      if (
        sha256(
          'rr.related-target-context.v1\0' + relatedContext.canonicalContext
        ) !== relatedContext.contextHash
      )
        throw new Error('review_related_context_invalid');
      if (
        basePrompt.includes(OCR_RELATED_CONTEXT_OPEN) ||
        basePrompt.includes(OCR_RELATED_CONTEXT_CLOSE)
      )
        throw new Error('review_related_context_reserved_marker');
    }
    const relatedRoot = relatedContext
      ? (JSON.parse(relatedContext.canonicalContext) as {
          targets: readonly { targetId: string }[];
          lifecycleStateHash: string;
        })
      : undefined;
    const relatedTargetIds = relatedContext
      ? Object.freeze(relatedContext.targets.map((target) => target.targetId))
      : undefined;
    if (
      relatedRoot &&
      (!Array.isArray(relatedRoot.targets) ||
        canonicalJson(relatedRoot.targets.map((target) => target.targetId)) !==
          canonicalJson(relatedTargetIds) ||
        !/^[a-f0-9]{64}$/.test(relatedRoot.lifecycleStateHash))
    )
      throw new Error('review_related_context_invalid');
    const prompt = basePrompt;
    const relatedTargetSuffix = relatedContext
      ? renderOcrRelatedTargetSuffix(relatedContext.targets)
      : undefined;
    const shouldPrepareInvestigationSeed =
      this.investigationManifestBindingEnabled &&
      preparedPrompt.investigationProbePlan.status ===
        ReviewInvestigationProbePlanStatus.Complete;
    const [gatewayPlanningConfig, canonicalInventory] = this.contextGateway
      ? await Promise.all([
          this.contextGateway.planningConfig(revision),
          shouldPrepareInvestigationSeed
            ? this.contextGateway.canonicalInventory(revision)
            : Promise.resolve(undefined),
        ])
      : [undefined, undefined];
    const prepared =
      relatedTargetIds === undefined
        ? await this.provider.prepareInvocation(
            prompt,
            this.timeoutMs,
            undefined,
            gatewayPlanningConfig
          )
        : await this.provider.prepareInvocation(
            prompt,
            this.timeoutMs,
            undefined,
            gatewayPlanningConfig,
            relatedTargetIds,
            relatedTargetSuffix
          );
    this.prepared.set(
      prepared as object,
      Object.freeze({
        prompt,
        revision: capturedRevision,
        relatedTargetIds,
        relatedTargetSuffix,
        relatedTargetContextCanonicalJson: relatedContext?.canonicalContext,
      })
    );
    const request = prepared.request as Readonly<Record<string, unknown>>;
    const relatedTargetRequestEnvelope = relatedContext
      ? canonicalJson({
          prompt: request.prompt,
          outputSchema: request.outputSchema,
        })
      : undefined;
    const relatedTargetSemanticPreimage = relatedContext
      ? canonicalJson({
          contract: 'codex-semantic-identity.v1',
          revision,
          assignedPaths,
          engine: relatedTarget!.profile,
          model: { model: prepared.requestedModel },
          promptHash: sha256(String(request.prompt)),
          outputSchemaHash: sha256(canonicalJson(request.outputSchema)),
          contextHash: relatedContext.contextHash,
        })
      : undefined;
    if (
      relatedTargetRequestEnvelope !== undefined &&
      (Buffer.byteLength(relatedTargetRequestEnvelope, 'utf8') > 262_144 ||
        Buffer.byteLength(relatedTargetSemanticPreimage!, 'utf8') > 65_536)
    )
      throw new Error('review_related_context_codex_input_too_large');
    const taskKindSet = Object.freeze(
      Array.from(
        new Set([
          input.workSlot.taskKind,
          ...(effectiveLifecycleTargets.length > 0
            ? [ReviewTaskKind.LifecycleRevalidation]
            : []),
        ])
      ).sort()
    ) as readonly ReviewTaskKind[];
    const probePlanComplete =
      preparedPrompt.investigationProbePlan.status ===
      ReviewInvestigationProbePlanStatus.Complete;
    const investigationEligible =
      this.investigationManifestBindingEnabled &&
      gatewayPlanningConfig !== undefined &&
      probePlanComplete &&
      !taskKindSet.includes(ReviewTaskKind.LifecycleRevalidation);
    const investigationContract = investigationEligible
      ? canonicalJson({
          adapterVersion: 'review-investigation-codex.v3',
          actualModelAttribution: 'observed',
          confinement: 'gateway_only',
          continuation: 'durable_dossier',
          gatewayBinaryHash: gatewayPlanningConfig.gatewayBinaryHash,
          gatewayPolicyVersion: gatewayPlanningConfig.gatewayPolicyVersion,
          enabledTools: [...gatewayPlanningConfig.enabledTools].sort(),
          probeLimits: preparedPrompt.investigationProbePlan.limits,
          probePolicyVersion: REVIEW_INVESTIGATION_PROBE_POLICY_VERSION,
          reasoningEffort: this.investigationReasoningEffort,
          ...(this.gatewayModelSettings
            ? { gatewayModelSettings: this.gatewayModelSettings }
            : {}),
          requestedModel: prepared.requestedModel,
          searchPolicyVersion: REVIEW_INVESTIGATION_SEARCH_POLICY_VERSION,
          turnPromptContractHash:
            REVIEW_INVESTIGATION_TURN_PROMPT_CONTRACT_HASH,
        })
      : null;
    const investigationSeedEnvelope = investigationEligible
      ? buildReviewInvestigationSeedEnvelope({
          coverageManifest,
          canonicalInventory,
          probePlan: preparedPrompt.investigationProbePlan,
          reviewPrompt: investigationContextPrompt,
          requestedModel: prepared.requestedModel,
        })
      : null;
    const invocationPreimages = Object.freeze({
      ...manifestPreimages,
      providerCapabilityHash:
        investigationContract ??
        canonicalJson({
          agenticContext: this.agenticContext,
          contextGateway: gatewayPlanningConfig
            ? {
                gatewayBinaryHash: gatewayPlanningConfig.gatewayBinaryHash,
                gatewayPolicyVersion:
                  gatewayPlanningConfig.gatewayPolicyVersion,
                enabledTools: [...gatewayPlanningConfig.enabledTools].sort(),
              }
            : null,
          preparedInvocationContract: PROVIDER_EXECUTION_CONTRACT_VERSION,
          providerKind: prepared.providerKind,
          ...(this.gatewayModelSettings
            ? {
                gatewayModelSettings: this.gatewayModelSettings,
                reasoningEffort: this.investigationReasoningEffort,
              }
            : {}),
        }),
      providerRequestEnvelopeHash:
        relatedTargetSemanticPreimage ??
        investigationSeedEnvelope?.canonicalJson ??
        prepared.observableInputPreimage,
      outputSchemaHash: canonicalJson(
        investigationEligible
          ? buildReviewAgentTurnOutputSchema()
          : (request.outputSchema ?? null)
      ),
      toolPolicyHash: canonicalJson(
        gatewayPlanningConfig
          ? {
              sandbox: 'read-only',
              network: false,
              workspaceMutation: false,
              builtinTools: false,
              mcpTransport: 'stdio',
              gatewayBinaryHash: gatewayPlanningConfig.gatewayBinaryHash,
              gatewayPolicyVersion: gatewayPlanningConfig.gatewayPolicyVersion,
              textSearchMatchMode: 'fixed_string',
              enabledTools: [...gatewayPlanningConfig.enabledTools].sort(),
            }
          : {
              sandbox: 'read-only',
              network: 'provider-controlled',
              workspaceMutation: false,
            }
      ),
      baseTreeHash: gatewayPlanningConfig
        ? gatewayPlanningConfig.runtimeEnvironment
            .REVIEWROUTER_CONTEXT_CHECKOUT_TREE_OID!
        : null,
      environmentContractHash: investigationEligible
        ? canonicalJson({
            credentialKeys: [
              'CODEX_HOME',
              'OPENAI_API_KEY',
              'OPENROUTER_API_KEY',
            ],
            gitConfigGlobal: '/dev/null',
            gitConfigNoSystem: '1',
            userConfig: 'ignored',
          })
        : canonicalJson(
            this.provider.describePreparedEnvironmentContract(prepared)
          ),
    });
    return Object.freeze({
      workSlotId: input.workSlot.workSlotId,
      attemptOrdinal: input.attemptOrdinal,
      providerVoteIdentityHash,
      provider: prepared.providerName,
      requestedModel: prepared.requestedModel,
      reviewPrompt: prompt,
      investigationContextPrompt: investigationEligible
        ? investigationContextPrompt
        : null,
      immutableRequest: prepared,
      ...(relatedTargetSemanticPreimage === undefined
        ? {}
        : {
            relatedTargetAdmission: {
              semanticPreimage: relatedTargetSemanticPreimage,
              ruleText: relatedTargetRequestEnvelope!,
            },
          }),
      coverageManifest,
      investigationProbePlan: preparedPrompt.investigationProbePlan,
      investigationSeedEnvelope,
      manifestPreimages: invocationPreimages,
      manifestFacts: Object.freeze({
        taskKindSet,
        providerKind: ReviewExecutionProviderKind.Codex,
        providerCapabilityHash: sha256(
          invocationPreimages.providerCapabilityHash
        ),
        providerRequestEnvelopeHash: sha256(
          invocationPreimages.providerRequestEnvelopeHash
        ),
        outputSchemaHash: sha256(invocationPreimages.outputSchemaHash),
        filePatchManifestHash: sha256(manifestPreimages.filePatchManifestHash),
        contextManifestHash: sha256(manifestPreimages.contextManifestHash),
        memoryBundleHash: preparedPrompt.memoryBundleHash ?? null,
        lifecycleTargetSetHash: relatedRoot
          ? sha256(canonicalJson(relatedRoot.targets))
          : manifestPreimages.lifecycleTargetSetHash !== null
            ? sha256(manifestPreimages.lifecycleTargetSetHash)
            : null,
        liveLifecycleStateHash:
          relatedRoot?.lifecycleStateHash ??
          (effectiveLifecycleTargets.length > 0
            ? assignment.liveLifecycleStateHash
            : null),
        ...(relatedContext
          ? {
              relatedTargetContextCanonicalJson:
                relatedContext.canonicalContext,
            }
          : {}),
        toolPolicyHash: sha256(invocationPreimages.toolPolicyHash),
        executionProfile: gatewayPlanningConfig
          ? investigationEligible
            ? 'investigation_gateway_v1'
            : 'context_gateway_v1'
          : this.agenticContext
            ? 'agentic_unbounded_v1'
            : 'prompt_only_envelope_v1',
        baseTreeHash:
          invocationPreimages.baseTreeHash !== null
            ? sha256(invocationPreimages.baseTreeHash)
            : null,
        environmentContractHash: sha256(
          invocationPreimages.environmentContractHash
        ),
      }),
    });
  }

  private assertDirectActualModel(actualModel: string | undefined): void {
    if (this.directCredentialLease && !actualModel) {
      throw new ReviewInvocationConfigurationMismatchError(
        ReviewInvocationConfigurationMismatchReason.ActualModelEvidenceUnavailable
      );
    }
  }

  async execute(input: {
    readonly invocation: PreparedReviewInvocation;
    readonly manifest: import('../application').ProviderInvocationManifest;
    readonly lease: ReviewInvocationLease;
    readonly currentLease?: () => ReviewInvocationLease;
    readonly sourceExecutionId: string;
    readonly sourceReviewRevisionHash: string;
    readonly signal: AbortSignal;
  }) {
    const prepared = input.invocation
      .immutableRequest as PreparedProviderInvocation;
    if (
      !prepared ||
      typeof prepared !== 'object' ||
      !this.prepared.has(prepared as object) ||
      prepared.providerName !== input.invocation.provider ||
      prepared.requestedModel !== input.invocation.requestedModel
    ) {
      throw new Error('review_action_v2_prepared_invocation_identity_mismatch');
    }
    const preparedFacts = this.prepared.get(prepared as object)!;
    const relatedCanonical = preparedFacts.relatedTargetContextCanonicalJson;
    if (
      input.invocation.manifestFacts.relatedTargetContextCanonicalJson !==
      relatedCanonical
    )
      throw new Error('review_related_context_prepared_mismatch');
    const normalizeObservation = (
      args: Parameters<typeof normalizeReviewObservation>[0]
    ) => {
      const observation = normalizeReviewObservation(args);
      if (relatedCanonical === undefined) return observation;
      const comments = (args.result.findings ?? []).map((finding) => ({
        path: finding.file,
        content: finding.message,
        suggestionCode: null,
        existingCode: null,
        startLine: finding.startLine ?? null,
        endLine: finding.endLine ?? finding.line,
        category: finding.category ?? null,
        severity: finding.severity,
        relatedTargetComparisons: finding.relatedTargetComparisons?.map(
          ({ targetId, verdict }) => ({ target_id: targetId, verdict })
        ),
      }));
      return attachOcrRelatedTargetEvidence({
        observation,
        contextCanonicalJson: relatedCanonical,
        comments,
        skipped: [],
      });
    };
    if (!this.contextGateway) {
      const result = await this.provider.executePreparedInvocation(
        prepared,
        this.credentialsForInvocation(),
        input.signal
      );
      this.assertDirectActualModel(result.actualModel);
      return normalizeObservation({
        workSlotId: input.invocation.workSlotId,
        attemptOrdinal: input.invocation.attemptOrdinal,
        providerName: input.invocation.provider,
        requestedModel: input.invocation.requestedModel,
        result,
      });
    }

    const session = await this.contextGateway.open({
      invocationLease: input.lease,
      currentInvocationLease: input.currentLease,
      leaseAuthorityKind: ContextGatewayLeaseAuthorityKind.StandardExecution,
      sourceExecutionId: input.sourceExecutionId,
      sourceWorkSlotId: input.invocation.workSlotId,
      sourceReviewRevisionHash: input.sourceReviewRevisionHash,
      providerKind: input.invocation.manifestFacts.providerKind,
      requestedModel: input.invocation.requestedModel,
      executionProfile: input.invocation.manifestFacts.executionProfile,
      providerInvocationKey: input.manifest.providerInvocationKey,
      toolPolicyHash: input.invocation.manifestFacts.toolPolicyHash,
      revision: preparedFacts.revision,
    });
    let observation: ReturnType<typeof normalizeReviewObservation> | undefined;
    let invocationError: unknown;
    let invocationFailed = false;
    try {
      const runtimePrepared =
        preparedFacts.relatedTargetIds === undefined
          ? await this.provider.prepareInvocation(
              preparedFacts.prompt,
              prepared.timeoutMs,
              undefined,
              session.providerConfig
            )
          : await this.provider.prepareInvocation(
              preparedFacts.prompt,
              prepared.timeoutMs,
              undefined,
              session.providerConfig,
              preparedFacts.relatedTargetIds,
              preparedFacts.relatedTargetSuffix
            );
      if (
        runtimePrepared.observableInputPreimage !==
        prepared.observableInputPreimage
      ) {
        throw new Error(
          'review_action_v2_context_gateway_materialization_drift'
        );
      }
      const result = await this.provider.executePreparedInvocation(
        runtimePrepared,
        this.credentialsForInvocation(session.credentialLease),
        input.signal
      );
      this.assertDirectActualModel(result.actualModel);
      logger.info(
        `Codex execution model: requested=${input.invocation.requestedModel}, actual=${
          result.actualModel ?? 'unreported'
        }`
      );
      const initial = normalizeObservation({
        workSlotId: input.invocation.workSlotId,
        attemptOrdinal: input.invocation.attemptOrdinal,
        providerName: input.invocation.provider,
        requestedModel: input.invocation.requestedModel,
        result,
        qualityFlags: result.actualModel ? [] : ['provider_warning'],
      });
      const actualModel = result.actualModel;
      if (!actualModel) {
        logger.warn(
          'Codex actual model unavailable; retrying because context attestation cannot be bound'
        );
        throw new RetryableReviewContextInspectionFailure(
          ReviewContextInspectionFailureReason.GatewayOutputUnavailable,
          normalizeObservation({
            workSlotId: input.invocation.workSlotId,
            attemptOrdinal: input.invocation.attemptOrdinal,
            providerName: input.invocation.provider,
            requestedModel: input.invocation.requestedModel,
            result,
            qualityFlags: [
              'provider_warning',
              'context_attestation_unavailable',
              'cross_revision_reuse_disabled',
            ],
          })
        );
      }

      try {
        const attestation = await session.seal({
          actualModel,
          terminalOutcomeHash: initial.payloadHash,
        });
        if (!attestation) {
          throw new RetryableReviewContextInspectionFailure(
            ReviewContextInspectionFailureReason.GatewayOutputUnavailable,
            normalizeObservation({
              workSlotId: input.invocation.workSlotId,
              attemptOrdinal: input.invocation.attemptOrdinal,
              providerName: input.invocation.provider,
              requestedModel: input.invocation.requestedModel,
              result,
              qualityFlags: [
                'context_attestation_unavailable',
                'cross_revision_reuse_disabled',
              ],
            })
          );
        }
        logger.info(
          'Context attestation sealed; fresh evidence is cross-revision reusable'
        );
        observation = normalizeObservation({
          workSlotId: input.invocation.workSlotId,
          attemptOrdinal: input.invocation.attemptOrdinal,
          providerName: input.invocation.provider,
          requestedModel: input.invocation.requestedModel,
          result,
          qualityFlags: [],
          contextDependencyAttestation: attestation,
        });
      } catch (error) {
        if (error instanceof RetryableReviewContextInspectionFailure) {
          throw error;
        }
        if (error instanceof ReviewContextInspectionFailure) {
          const currentRevisionObservation = normalizeObservation({
            workSlotId: input.invocation.workSlotId,
            attemptOrdinal: input.invocation.attemptOrdinal,
            providerName: input.invocation.provider,
            requestedModel: input.invocation.requestedModel,
            result,
            qualityFlags: [
              'context_inspection_incomplete',
              'cross_revision_reuse_disabled',
            ],
          });
          logger.warn(
            `Context inspection incomplete (${error.reason}${error.stage ? `, stage=${error.stage}` : ''}); fresh evidence is not cross-revision reusable`
          );
          throw new RetryableReviewContextInspectionFailure(
            error.reason,
            currentRevisionObservation
          );
        }
        logger.warn(
          `Context attestation sealing failed${safeFailureDiagnostic(error)}; retrying without committing unattested evidence`
        );
        throw new RetryableReviewContextInspectionFailure(
          ReviewContextInspectionFailureReason.GatewayOutputUnavailable,
          normalizeObservation({
            workSlotId: input.invocation.workSlotId,
            attemptOrdinal: input.invocation.attemptOrdinal,
            providerName: input.invocation.provider,
            requestedModel: input.invocation.requestedModel,
            result,
            qualityFlags: [
              'context_attestation_unavailable',
              'cross_revision_reuse_disabled',
            ],
          })
        );
      }
    } catch (error) {
      invocationFailed = true;
      invocationError = error;
    }
    let cleanupError: unknown;
    try {
      await session.dispose();
    } catch (error) {
      cleanupError = error;
    }
    if (invocationFailed) {
      if (cleanupError !== undefined) {
        logger.warn(
          `Context gateway cleanup failed after the invocation failure${safeFailureDiagnostic(
            cleanupError
          )}`
        );
      }
      throw invocationError;
    }
    if (cleanupError !== undefined) throw cleanupError;
    if (!observation) {
      throw new Error('review_action_v2_context_gateway_observation_missing');
    }
    return observation;
  }
}

export class GeneratedProviderInvocationManifestAssembler implements ProviderInvocationManifestAssemblerPort {
  private readonly scopeHash: string;
  private readonly reviewConfigHash: string;

  constructor(
    private readonly authorization: ReviewRunAuthorization,
    reviewConfig: ReviewConfig,
    private readonly runtimeCompatibilityKey: string
  ) {
    this.scopeHash = sha256(
      canonicalJson({
        pullRequestNumber: authorization.facts.pullRequestNumber,
        repositoryConnectionId: authorization.facts.repositoryConnectionId,
        scmRepositoryIdentityId: authorization.facts.scmRepositoryIdentityId,
        workspaceId: authorization.facts.workspaceId,
      })
    );
    this.reviewConfigHash = sha256(canonicalJson(reviewConfig));
  }

  async assemble(invocation: PreparedReviewInvocation) {
    const facts = invocation.manifestFacts;
    const description =
      facts.taskKindSet.length === 1 &&
      facts.taskKindSet[0] === ReviewTaskKind.PrDescription;
    const manifestInput = {
      manifestVersion: 1 as const,
      scopeHash: this.scopeHash,
      taskKindSet: facts.taskKindSet,
      providerKind: facts.providerKind,
      providerCapabilityHash: facts.providerCapabilityHash,
      requestedModel: invocation.requestedModel,
      providerPolicyVersion:
        facts.taskKindSet.length === 1 &&
        facts.taskKindSet[0] === ReviewTaskKind.LifecycleRevalidation
          ? lifecycleVerificationContract.policyVersion
          : description
            ? 'pr-description-provider-policy.v1'
            : 'codex-provider-policy.v2-t0',
      producerReleaseId: this.authorization.facts.producerReleaseId,
      selectedProtocolVersion: this.authorization.facts.selectedProtocolVersion,
      providerRequestEnvelopeHash: facts.providerRequestEnvelopeHash,
      outputSchemaHash: facts.outputSchemaHash,
      reviewConfigHash: this.reviewConfigHash,
      runtimeCompatibilityKey: this.runtimeCompatibilityKey,
      filePatchManifestHash: facts.filePatchManifestHash,
      contextManifestHash: facts.contextManifestHash,
      memoryBundleHash: facts.memoryBundleHash ?? null,
      codeGraphProjectionHash: null,
      lifecycleTargetSetHash: facts.lifecycleTargetSetHash,
      liveLifecycleStateHash: facts.liveLifecycleStateHash,
      toolPolicyHash: facts.toolPolicyHash,
      executionProfile: facts.executionProfile,
      baseTreeHash: facts.baseTreeHash,
      environmentContractHash: facts.environmentContractHash,
    };
    const relatedContext = facts.relatedTargetContextCanonicalJson;
    if (
      relatedContext !== undefined &&
      (description ||
        (facts.providerKind !== ReviewExecutionProviderKind.Ocr &&
          facts.providerKind !== ReviewExecutionProviderKind.Codex) ||
        (facts.providerKind === ReviewExecutionProviderKind.Codex &&
          !invocation.relatedTargetAdmission) ||
        facts.taskKindSet.length !== 1 ||
        facts.taskKindSet[0] !== ReviewTaskKind.FindingDiscovery ||
        this.authorization.facts.schemaDigest !==
          reviewActionV2PublishedSchemaDigest)
    ) {
      throw new Error('review_related_context_not_negotiated');
    }
    const relatedManifest =
      relatedContext === undefined
        ? undefined
        : {
            ...manifestInput,
            manifestVersion:
              facts.providerKind === ReviewExecutionProviderKind.Codex
                ? (3 as const)
                : (2 as const),
            relatedTargetContextCanonicalJson: relatedContext,
          };
    const manifestKey = sha256Bytes(
      relatedManifest
        ? relatedManifest.manifestVersion === 3
          ? canonicalizeProviderInvocationManifestV3(relatedManifest)
          : canonicalizeProviderInvocationManifestV2(relatedManifest)
        : description
          ? canonicalizePrDescriptionInvocationManifestV1(manifestInput)
          : canonicalizeProviderInvocationManifestV1(manifestInput)
    );
    const matchingLanes = this.authorization.facts.providerVoteLanes.filter(
      (candidate) => candidate.providerKind === facts.providerKind
    );
    const vote = invocation.providerVoteIdentityHash;
    if (relatedContext !== undefined && !vote)
      throw new Error('review_action_v2_provider_vote_lane_missing');
    const lane = vote
      ? matchingLanes.find(
          (candidate) => candidate.providerVoteIdentityHash === vote
        )
      : matchingLanes.length === 1
        ? matchingLanes[0]
        : undefined;
    if (
      !lane ||
      (vote &&
        matchingLanes.filter(
          (candidate) => candidate.providerVoteIdentityHash === vote
        ).length !== 1)
    )
      throw new Error('review_action_v2_provider_vote_lane_missing');
    const providerInvocationKey = sha256Bytes(
      providerInvocationIdentityPreimageV1(
        manifestKey,
        lane.providerVoteIdentityHash
      )
    );
    emitReviewInvestigationTelemetry(
      [
        'Review invocation manifest:',
        `manifestKey=${digestPrefix(manifestKey)}`,
        `providerInvocationKey=${digestPrefix(providerInvocationKey)}`,
        `providerVoteIdentityHash=${digestPrefix(
          lane.providerVoteIdentityHash
        )}`,
        ...Object.entries(manifestInput).map(
          ([component, value]) =>
            `${component}=${manifestIdentityComponentDigestPrefix(
              component,
              value
            )}`
        ),
      ].join(' ')
    );
    return Object.freeze({
      manifestCanonicalJson: relatedManifest
        ? relatedManifest.manifestVersion === 3
          ? serializeProviderInvocationManifestV3CanonicalWireJson(
              relatedManifest
            )
          : serializeProviderInvocationManifestV2CanonicalWireJson(
              relatedManifest
            )
        : description
          ? serializePrDescriptionInvocationManifestV1CanonicalWireJson(
              manifestInput
            )
          : serializeProviderInvocationManifestV1CanonicalWireJson(
              manifestInput
            ),
      manifestKey,
      providerInvocationKey,
      providerVoteIdentityHash: lane.providerVoteIdentityHash,
    });
  }
}

function digestPrefix(value: string | null): string {
  return value && /^[a-f0-9]{64}$/u.test(value) ? value.slice(0, 12) : 'none';
}

const manifestIdentityComponentKind = new Map(
  providerInvocationManifestV1CanonicalizerDescriptor.fields.map((field) => [
    field.name,
    field.kind,
  ])
);

function manifestIdentityComponentDigestPrefix(
  component: string,
  value: unknown
): string {
  if (value === null) return 'none';
  const componentKind = manifestIdentityComponentKind.get(
    component as (typeof providerInvocationManifestV1CanonicalizerDescriptor.fields)[number]['name']
  );
  if (
    (componentKind === 'hash' || componentKind === 'nullable_hash') &&
    typeof value === 'string' &&
    /^[a-f0-9]{64}$/u.test(value)
  ) {
    return digestPrefix(value);
  }
  return digestPrefix(sha256(canonicalJson(value)));
}

export class DeterministicReviewOrchestrationIdentity implements ReviewOrchestrationIdentityPort {
  deterministicId(namespace: string, parts: readonly string[]): string {
    if (!/^[a-z0-9-]{1,80}$/.test(namespace)) {
      throw new Error('review_action_v2_identity_namespace_invalid');
    }
    return `rr:${namespace}:${sha256(canonicalJson(parts)).slice(0, 40)}`;
  }
}

export class CooperativeReviewLeaseSupervisor implements ReviewInvocationLeaseSupervisorPort {
  async run<T>(input: {
    readonly lease: ReviewInvocationLease;
    readonly renew: () => Promise<ReviewInvocationLease>;
    readonly operation: (
      signal: AbortSignal,
      currentLease: () => ReviewInvocationLease
    ) => Promise<T>;
  }): Promise<T> {
    let stopped = false;
    let stopWake: (() => void) | undefined;
    let currentLease = input.lease;
    const abort = new AbortController();
    let rejectLeaseFailure!: (reason: unknown) => void;
    const leaseFailure = new Promise<never>((_resolve, reject) => {
      rejectLeaseFailure = reject;
    });
    const failLease = (error: unknown) => {
      if (stopped || abort.signal.aborted) return;
      abort.abort(error);
      rejectLeaseFailure(error);
    };
    const wait = async (delayMs: number) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
        stopWake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    };
    const renewLoop = (async () => {
      while (!stopped) {
        const remaining = Date.parse(currentLease.expiresAt) - Date.now();
        if (!Number.isFinite(remaining) || remaining <= 0) {
          failLease(new Error('review_action_v2_lease_expired'));
          return;
        }
        await wait(
          currentLease.renewalCeilingReached
            ? remaining
            : Math.min(30_000, Math.max(1_000, Math.floor(remaining / 2)))
        );
        if (stopped) return;
        if (currentLease.renewalCeilingReached) {
          failLease(new Error('review_action_v2_lease_expired'));
          return;
        }
        try {
          currentLease = await input.renew();
        } catch (error) {
          failLease(error);
          return;
        }
      }
    })();

    try {
      return await Promise.race([
        Promise.resolve().then(() =>
          input.operation(abort.signal, () => currentLease)
        ),
        leaseFailure,
      ]);
    } finally {
      stopped = true;
      stopWake?.();
      await renewLoop;
    }
  }
}

export class SystemReviewOrchestrationDelay implements ReviewOrchestrationDelayPort {
  async sleep(delayMs: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function safeFailureDiagnostic(error: unknown): string {
  if (!(error instanceof Error)) return '';
  if (isSafeReviewActionV2Diagnostic(error.message)) {
    return ` (${error.message})`;
  }
  return '';
}

function isSafeReviewActionV2Diagnostic(message: string): boolean {
  if (/^review_action_v2:[a-z0-9_:-]{1,160}$/u.test(message)) {
    return true;
  }
  if (/^review_action_v2_[a-z0-9_]{1,160}$/u.test(message)) {
    return true;
  }
  if (
    /^review_action_v2_[a-z0-9_]{1,80}(?: operation=[a-z0-9_]{1,80})?(?: http_status=[1-5][0-9]{2})?(?: error_code=[a-z0-9_]{1,80})?(?: issues=[a-z0-9_,]{1,200})?$/u.test(
      message
    )
  ) {
    return true;
  }
  if (
    /^(?:context_dependency|context_gateway|context_git|text_search|file_read|directory|git_fact|gateway|checkout_tree|authenticated_event_chain|previous_event|event)_[a-z0-9_]{1,160}$/u.test(
      message
    )
  ) {
    return true;
  }
  return false;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Bytes(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
