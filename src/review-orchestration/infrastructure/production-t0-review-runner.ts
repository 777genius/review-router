import { RELATED_TARGET_REQUIRED_ENV } from './related-target-requirement';
import { confirmedProviderFailure } from '../../review-execution/domain/provider-failure';
import { confirmedProviderQuota } from '../../review-execution/domain/provider-quota';
import type { AccountGatewayReviewerRuntime } from '../../codex-oauth/account-gateway-reviewer-session';
import type {
  ReviewReviewerPlan,
  ReviewReviewerPlanReviewerV1,
} from '../../control-plane/generated/review-action-v2/review-reviewer-plan';
import type {
  RunT0ReviewOrchestrationDependencies,
  RunT0ReviewOrchestrationCommand,
} from '../application/run-t0-review-orchestration';
import type {
  ProductionWorkAssignmentFacts,
  ProductionLifecycleVerificationPlan,
} from './production-review-projection';
import type { ReviewAgentProfile } from '../../control-plane/generated/review-action-v2/review-agent-profile';
import { scopedModelInvocations } from './prepared-model-dispatch';
import {
  reviewModelDispatchContract,
  parseReviewModelDispatchCapability,
} from '../../control-plane/generated/review-action-v2/review-model-dispatch-contract';
import {
  ReviewMemorySession,
  reviewMemoryAdmissionForSessions,
  type ReviewMemorySnapshot,
} from '../../control-plane/review-memory-v2';
import { fetchCapturedReviewSkills } from '../../review-skills/review-skills-transport';
import {
  materializeReviewSkills,
  materializeReviewSkillsWithDiagnostics,
} from '../../review-skills/materialize-review-skills';
import {
  ReviewSkillsReceiptCollector,
  observeNativeReviewSkillsSupply,
  REVIEW_SKILLS_RECEIPT_UNAVAILABLE,
} from '../../review-skills/review-skills-receipt';
import {
  LEGACY_REVIEW_SKILLS,
  assertReviewSkillsExecutionInput,
  reviewSkillsCacheIdentity,
  type ReviewSkillsExecutionInput,
} from '../../review-skills/review-skills';
import { tmpdir } from 'os';
import { UsageDelivery } from '../../provider-usage/delivery';
import { uploadUsageArtifact } from '../../provider-usage/github-artifact';
import { writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { prepareOcrContextTools } from '../../context-tools/ocr-session';
import {
  CONTEXT_TOOLS_PLAN_ENV,
  CONTEXT_TOOLS_CREDENTIALS_ENV,
  ContextToolsError,
  contextToolsError,
} from '../../context-tools/contract';
import {
  buildOcrManagedConfigJson,
  extractRawLoopbackCapability,
} from './ocr-review-managed-run';
import { createHash } from 'crypto';
import { execFile, spawn } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import { setTimeout as delay } from 'node:timers/promises';
import * as core from '../../actions/core';
import { PromptBuilder } from '../../analysis/llm/prompt-builder';
import { getProviderReviewTotalAttempts } from '../../analysis/llm/retry-policy';
import {
  hashIncrementalCompatibility,
  incrementalCompatibilityPreimage,
} from '../../cache/key-builder';
import { ConfigLoader } from '../../config/loader';
export { ConfigLoader } from '../../config/loader';
import {
  applyAdmittedRuntimeConfig,
  applyControlPlaneRuntimeConfig,
} from '../../control-plane/runtime-config';
import { ReviewActionV2Client } from '../../control-plane/review-action-v2-client';
import {
  createRelatedTargetContextReader,
  RELATED_TARGET_CAPABILITY_ENV,
} from './related-target-capability';
import { readApprovedReviewAgent } from '../../control-plane/approved-review-agent';
import {
  readAdmittedGatewayCodexModelSettings,
  resolveAdmittedGatewayCodexReasoningEffort,
  resolveAdmittedGatewayOcrReasoningEffort,
  type AdmittedGatewayCodexModelSettings,
} from '../../control-plane/admitted-gateway-codex-model-settings';
export { ReviewActionV2Client } from '../../control-plane/review-action-v2-client';
import { CONTEXT_GATEWAY_DEFAULT_POLICY_VERSION } from '../../context-gateway/context-gateway-release-contract';
import { BatchOrchestrator } from '../../core/batch-orchestrator';
import { prioritizeFilesByRisk } from '../../review-execution/domain/file-risk-priority';
import {
  createExecutionDeadlineFromEnvironment,
  REVIEW_EXECUTION_DEADLINE_ENV_KEY,
} from '../../review-execution/infrastructure/execution-deadline-from-environment';
import { GitHubClient } from '../../github/client';
import { stripOwnedPrDescriptionBlocks } from '../../github/pr-description-markers';
import {
  prDescriptionContract,
  type ProviderApiAuthMode,
} from '../../control-plane/generated/review-action-v2/companion-contracts';
import {
  readDirectProviderSelection,
  selectDirectProvider,
} from '../../codex-oauth/provider-api-selection';
import type { CodexModelProvider } from '../../providers/codex-output-schema';
import type { GitHubTokenProvider } from '../../github/token-provider';
import { ReviewLedger } from '../../github/ledger';
import { PullRequestLoader } from '../../github/pr-loader';
import { CodexProvider } from '../../providers/codex';
import {
  prepareAccountGatewayModelCatalog,
  isAccountGatewayMiMoModel,
} from '../../codex-oauth/account-gateway-mimo-catalog';
import { recoverDiffForFiles } from '../../utils/diff';
import { logger } from '../../utils/logger';
import { emitReviewInvestigationTelemetry } from './review-investigation-telemetry';
import type {
  FileChange,
  LifecycleTarget,
  PRContext,
  ReviewConfig,
} from '../../types';
import { GitHubActionsOidcTokenProvider } from '../../codex-oauth/github-actions-oidc';
import {
  CodexOAuthV2CancellationReason,
  CodexOAuthV2ReviewOutcome,
  CodexOAuthV2TerminalReason,
  type CodexOAuthV2ReviewResult,
  type CodexOAuthV2ReviewRunnerPort,
} from '../../codex-oauth/runtime';
import {
  ReviewExecutionProviderKind,
  ReviewInvocationConfigurationMismatchError,
  ReviewInvocationConfigurationMismatchReason,
  ReviewOrchestrationResultStatus,
  ReviewTaskKind,
  RunT0ReviewOrchestration,
  confirmReviewExecutionCancellation,
  type ReviewPublicationUnavailableFact,
  type ReviewRunAuthorization,
  type ReviewRevisionGuardPort,
  type ReviewOidcTokenPort,
  type RestoredReviewExecution,
} from '../application';
import {
  createStableReviewAssignmentManifest,
  createStableReviewBatchId,
  createStableReviewWorkPlan,
  type StableReviewWorkPlan,
} from '../domain';
import {
  REVIEW_PROJECTION_ABSOLUTE_LIMITS,
  type MergeGateConclusion,
} from '../../review-projection/domain';
import {
  CodexReviewInvocationAdapter,
  CooperativeReviewLeaseSupervisor,
  DeterministicReviewOrchestrationIdentity,
  GeneratedProviderInvocationManifestAssembler,
  SystemReviewOrchestrationDelay,
  type CodexReviewAssignment,
} from './codex-review-invocation-adapter';
import {
  ContextGatewayInvocationSessionFactory,
  SubprocessRequiredContextWitnessRunner,
  type ContextGatewayInvocationSessionFactoryPort,
} from './context-gateway-invocation-session';
import { ContextAttestationReplayRunner } from './context-attestation-replay-runner';
import { ProviderInvocationFailureClassifier } from './provider-invocation-failure-classifier';
import {
  LoggingReviewInvestigationDiagnostics,
  LoggingReviewInvocationDiagnostics,
} from './review-invocation-diagnostics';
import { GitReviewRevisionMaterializer } from './git-review-revision-materializer';
import {
  FreshGitHubLifecycleInventory,
  GitHubReviewRevisionGuard,
} from './github-review-state-adapter';
import { createProductionReviewProjectionBuilder } from './production-review-projection';
import { createPrDescriptionGeneration } from './pr-description-generation';
import { lifecycleVerificationContract } from '../../control-plane/generated/review-action-v2/companion-contracts';
import {
  readLifecycleCapability,
  compositeLifecycleInvocations,
  rebindReviewAssignmentsToWorkPlan,
  restorePersistedWorkPlan,
} from './lifecycle-verification-invocation';
import { planProductionLifecycleVerification } from './lifecycle-verification-planning';
import { restoreReviewPublication } from './restore-review-publication';
import {
  restoreProductionLifecycleVerification,
  restoredLifecycleInvocations,
  restoredLifecycleManifestAssembler,
} from './restored-lifecycle-invocations';
import {
  ReviewActionV2ControlPlaneAdapter,
  projectReviewRunAuthorization,
} from './review-action-v2-control-plane-adapter';
import type { ReviewRunAuthorizeResult } from '../../control-plane/generated/review-action-v2/review-action-v2';
import {
  ACCOUNT_GATEWAY_BOUNDS,
  createAccountGatewayRunFetch,
  LOCAL_MODEL_CAPABILITY_ENV,
  type LocalGatewayModelTransport,
} from './account-gateway-model-transport';
import {
  buildOcrControlledRuleText,
  buildOcrSkillsControlledRuleText,
  OcrReviewInvocationAdapter,
  planOcrReviewAssignments,
  runOcrReviewProcess,
  type OcrLoopbackBridge,
} from './ocr-review-invocation-adapter';
import {
  readApprovedOcrReviewAgent,
  type ApprovedOcrReviewAgent,
} from '../../codex-oauth/ocr-managed-bootstrap';
import {
  NodeCodexAppServerTurnRunner,
  type CodexAppServerTurnRunnerPort,
} from '../../review-investigation/infrastructure/codex-app-server-turn-runner';
import { SystemReviewOrchestrationClock } from './system-review-orchestration-clock';
import {
  CodexReviewAgentAdapter,
  ContextGatewayV4InvestigationAdapter,
  LoggingInvestigationOperationalDiagnostics,
  NodeReviewAgentProcessRunner,
  ReviewInvestigationControlPlaneError,
  ReviewInvestigationControlPlaneFailureClass,
  ReviewInvestigationLegacyFallbackGate,
  ReviewInvestigationLegacyFallbackSignal,
  ReviewAgentProviderKind,
  ReviewAgentProcessTermination,
  ReviewActionV2InvestigationAdapter,
  ReviewActionV2InvestigationLeaseAdapter,
  ReplayInvestigationOnRevision,
  RunInvestigationTurn,
  RunInvestigationWorkSlot,
  type ReviewAgentExecutionSessionResolverPort,
  type ReviewInvestigationControlPlanePort,
  type ReviewInvestigationReplayControlPlanePort,
} from '../../review-investigation';
import {
  REVIEW_INVESTIGATION_PRODUCTION_POLICY,
  ReviewInvestigationRecordingAdapter,
  RevisionGuardInvestigationCurrencyAdapter,
  reviewInvestigationActionBudgetForDepth,
  reviewInvestigationCoverageContract,
} from './review-investigation-recording-adapter';
import {
  createProductionReviewInvestigationAgentSelector,
  createProductionReviewInvestigationGatewayFactory,
  createProductionReviewInvestigationInvocation,
  formatProductionReviewInvestigationRolloutTelemetry,
  productionReviewInvestigationRecordingMode,
  readProductionReviewInvestigationRolloutFlags,
  resolveProductionReviewInvestigationRolloutResolution,
  type ConfiguredProductionReviewAgent,
} from './production-review-investigation-composition';
import { ReviewActionV2InvestigationContextAttestationAdapter } from './review-action-v2-investigation-context-attestation-adapter';
import type { CodexReviewAgentAdapterOptions } from '../../review-investigation/infrastructure/codex-review-agent-adapter';

const execFileAsync = promisify(execFile);
const CODEX_RETRY_POLICY_VERSION = 'codex-semantic-retry.v1';
const SCM_READ_TOKEN_EXPIRY_MARGIN_MS = 30_000;

/** Parent-owned SCM reads; model processes receive neither this port nor its credentials. */
export type ProductionReviewSource = Readonly<{
  revisionGuard: ReviewRevisionGuardPort;
  oidc: ReviewOidcTokenPort;
  loadPullRequest(number: number): Promise<PRContext>;
  ensureRevisionsAvailable(input: {
    readonly workspacePath: string;
    readonly baseSha: string;
    readonly mergeBaseSha: string;
    readonly headSha: string;
  }): Promise<void>;
  lifecycleInventory: Pick<
    FreshGitHubLifecycleInventory,
    'loadCurrent' | 'loadForPrompt'
  >;
}>;

export type ProductionReviewSourceFactory = (input: {
  readonly authorization: ReviewRunAuthorization;
  readonly workspacePath: string;
  readonly signal?: AbortSignal;
}) => Promise<ProductionReviewSource>;

type ExistingRunnerInput = Parameters<CodexOAuthV2ReviewRunnerPort['run']>[0];
type ExternalSourceRunnerInput = Omit<
  ExistingRunnerInput,
  'scmReadToken' | 'scmReadTokenExpiresAt' | 'refreshScmReadToken'
>;
type ProductionRunnerInput = ExternalSourceRunnerInput &
  Partial<
    Pick<
      ExistingRunnerInput,
      'scmReadToken' | 'scmReadTokenExpiresAt' | 'refreshScmReadToken'
    >
  >;

/** Apply the same target ceiling before starting model work as projection does. */
export function assertLifecycleInventoryPlanningLimit(
  targetCount: number,
  configuredLimit: number | undefined
): void {
  const limit = Math.min(
    configuredLimit ?? REVIEW_PROJECTION_ABSOLUTE_LIMITS.maxLifecycleTargets,
    REVIEW_PROJECTION_ABSOLUTE_LIMITS.maxLifecycleTargets
  );
  if (
    !Number.isSafeInteger(targetCount) ||
    targetCount < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    targetCount > limit
  )
    throw new Error('review_action_v2_lifecycle_inventory_limit_exceeded');
}

export class ProductionT0ReviewRunner implements CodexOAuthV2ReviewRunnerPort {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly progress?: import('../application/run-t0-review-orchestration').ReviewOrchestrationProgressPort,
    private readonly sourceFactory?: ProductionReviewSourceFactory
  ) {}

  async run(input: ExistingRunnerInput): Promise<CodexOAuthV2ReviewResult> {
    return this.execute(input);
  }

  /** External SCM sources own their reads and do not need a GitHub capability. */
  async runWithSource(
    input: ExternalSourceRunnerInput
  ): Promise<CodexOAuthV2ReviewResult> {
    if (!this.sourceFactory || !input.accountGateway)
      throw new Error('review_action_v2_scm_source_requires_gateway');
    return this.execute(input);
  }

  private async execute(
    input: ProductionRunnerInput
  ): Promise<CodexOAuthV2ReviewResult> {
    if (
      input.codexBinaryPath &&
      path.basename(input.codexBinaryPath) !== input.codexBinaryPath
    ) {
      input = {
        ...input,
        codexBinaryPath: path.resolve(process.cwd(), input.codexBinaryPath),
      };
    }
    return withRunnerEnvironment(input, async () => {
      try {
        return await this.runInWorkspace(input);
      } catch (error) {
        if (error instanceof ContextToolsError)
          core.warning(
            'Required review context tools are unavailable; review could not complete.'
          );
        const revisionFailure = mapRevisionGuardErrorToCodexOutcome(error);
        if (revisionFailure) return revisionFailure;
        throw error;
      }
    });
  }

  private async runInWorkspace(
    input: ProductionRunnerInput
  ): Promise<CodexOAuthV2ReviewResult> {
    const preparedRoute =
      input.preparedRoute ?? input.accountGateway ?? input.providerApi;
    const signal = preparedRoute?.signal;
    signal?.throwIfAborted();
    const fetchImpl = signal
      ? createAccountGatewayRunFetch(this.fetchImpl, signal)
      : this.fetchImpl;
    validateInput(input, this.sourceFactory !== undefined);
    if (this.sourceFactory && !input.accountGateway)
      throw new Error('review_action_v2_scm_source_requires_gateway');
    if (
      input.providerApi &&
      (input.accountGateway || input.preparedRoute || input.providerInstanceId)
    ) {
      throw new Error('review_action_v2_direct_auth_route_invalid');
    }
    if (
      (input.preparedRoute && input.accountGateway) ||
      (input.ocr && !preparedRoute)
    ) {
      throw new Error('review_action_v2_prepared_route_required');
    }
    const admittedRuntime = preparedRoute?.runtimeConfig;
    const dispatchJson =
      admittedRuntime?.runtimeEnv[
        reviewModelDispatchContract.capabilityRuntimeEnvKey
      ];
    const modelDispatchCapability = dispatchJson
      ? parseReviewModelDispatchCapability(JSON.parse(dispatchJson))
      : undefined;
    if (input.preparedRoute && !modelDispatchCapability)
      throw new Error('review_action_v2_prepared_route_unqualified');
    if (
      admittedRuntime?.runtimeEnv[CONTEXT_TOOLS_PLAN_ENV] !== undefined &&
      !input.ocr &&
      !input.accountGateway?.reviewers
    )
      throw contextToolsError('agent_unsupported');
    const primaryEngineIsOcr =
      input.ocr !== undefined ||
      input.accountGateway?.reviewers?.find(
        (lane) =>
          lane.reviewer.reviewerId ===
          input.accountGateway?.reviewerPlan?.primaryReviewerId
      )?.reviewer.agentProfile.agentKind === 'ocr';
    const agentProfile = admittedRuntime
      ? {
          json: admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_JSON!,
          digest:
            admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_DIGEST!,
        }
      : undefined;
    // The captured agentKind picks the engine; the OCR profile never enters
    // the generated Codex parser and vice versa.
    const approvedOcrAgent: ApprovedOcrReviewAgent | undefined =
      primaryEngineIsOcr
        ? readApprovedOcrReviewAgent(agentProfile!.json, agentProfile!.digest)
        : undefined;
    const approvedAgent =
      agentProfile && !primaryEngineIsOcr
        ? readApprovedReviewAgent(agentProfile.json, agentProfile.digest)
        : undefined;
    if (approvedAgent && approvedAgent.agentKind !== 'codex')
      throw new Error('review_investigation_approved_agent_unavailable');
    const authoritativeDeadlineEpochMs =
      process.env[REVIEW_EXECUTION_DEADLINE_ENV_KEY];
    const oidc = new GitHubActionsOidcTokenProvider({
      fetchImpl,
    });
    const serverReasoningEffort = await applyReviewRuntimeConfig(
      input,
      fetchImpl,
      oidc
    );
    if (authoritativeDeadlineEpochMs === undefined) {
      delete process.env[REVIEW_EXECUTION_DEADLINE_ENV_KEY];
    } else {
      process.env[REVIEW_EXECUTION_DEADLINE_ENV_KEY] =
        authoritativeDeadlineEpochMs;
    }
    signal?.throwIfAborted();
    const loadedConfig = preparedRoute
      ? ConfigLoader.loadRuntimeEnvironment(
          preparedRoute.runtimeConfig.runtimeEnv,
          { modelTransport: true }
        )
      : ConfigLoader.load();
    const capturedDescriptionFlag =
      admittedRuntime?.runtimeEnv[prDescriptionContract.runtimeEnvKey];
    if (
      capturedDescriptionFlag !== undefined &&
      !['true', 'false'].includes(capturedDescriptionFlag)
    )
      throw new Error('review_action_v2_description_policy_invalid');
    const config = {
      ...loadedConfig,
      ...(preparedRoute ? { providerRetries: 1 } : {}),
      // A missing captured flag means ON; ambient runner input cannot disable it.
      updatePrDescription: admittedRuntime
        ? capturedDescriptionFlag !== 'false'
        : loadedConfig.updatePrDescription !== false,
    };
    // Codex model selection stays before every effect (including on the OCR
    // path where the managed engine owns its own model capture).
    const directProvider = input.providerApi
      ? readDirectProviderSelection(input.providerApi.runtimeConfig.runtimeEnv)
      : undefined;
    const codexProviderName = primaryEngineIsOcr
      ? ''
      : input.providerApi
        ? directProvider!.providerName
        : selectCodexProvider(config);
    const model = codexProviderName.slice(codexProviderName.indexOf('/') + 1);
    const gatewayModelSettings =
      input.accountGateway &&
      !primaryEngineIsOcr &&
      !isAccountGatewayMiMoModel(model)
        ? readAdmittedGatewayCodexModelSettings(
            input.accountGateway.runtimeConfig,
            model
          )
        : undefined;
    const reasoningEffort = primaryEngineIsOcr
      ? null
      : resolveProductionInvestigationReasoningEffort({
          codexModel: model,
          accountGateway: preparedRoute !== undefined,
          providerApi: input.providerApi !== undefined,
          ...(directProvider
            ? { providerApiAuthMode: directProvider.mode }
            : {}),
          serverReasoningEffort,
          gatewayModelSettings,
        });
    if (
      input.providerApi ||
      (input.accountGateway && model === 'mimo-v2.6-pro')
    ) {
      if (reasoningEffort === null) delete process.env.CODEX_REASONING_EFFORT;
      else process.env.CODEX_REASONING_EFFORT = reasoningEffort;
    }
    const executionDeadline = createExecutionDeadlineFromEnvironment();
    const configuredTimeoutMs = Math.max(
      1_000,
      config.runTimeoutSeconds * 1_000
    );
    const providerTimeoutMs = preparedRoute
      ? Math.min(ACCOUNT_GATEWAY_BOUNDS.requestMs, configuredTimeoutMs)
      : configuredTimeoutMs;
    const reviewActionClient = new ReviewActionV2Client({
      apiUrl: input.apiUrl,
      fetchImpl,
    });
    const controlPlane =
      preparedRoute?.controlPlane ??
      new ReviewActionV2ControlPlaneAdapter(reviewActionClient);
    const authorization = preparedRoute
      ? controlPlane.currentAuthorization()
      : await controlPlane.authorize({
          oidcToken: await oidc.requestToken(input.audience),
        });
    validateAuthorizationInput(input, authorization);

    let usageDelivery: UsageDelivery | undefined;
    if (!preparedRoute) {
      try {
        usageDelivery = await UsageDelivery.create({
          apiUrl: input.apiUrl,
          executionToken: authorization.authorizationToken,
          invocationId: `${authorization.authorizationId}-provider-api`,
          temporaryDirectory: process.env.RUNNER_TEMP || tmpdir(),
          fetchImpl: this.fetchImpl,
          uploadArtifact: uploadUsageArtifact,
          status: (status) => core.setOutput('provider_usage_status', status),
        });
      } catch {
        core.setOutput('provider_usage_status', 'unavailable');
      }
    }
    try {
      const source = this.sourceFactory
        ? await this.sourceFactory({
            authorization,
            workspacePath: input.workspacePath,
            ...(signal ? { signal } : {}),
          })
        : undefined;
      if (this.sourceFactory && !source)
        throw new Error('review_action_v2_scm_source_unavailable');
      const reviewOidc = source?.oidc ?? {
        getToken: () => oidc.requestToken(input.audience),
      };
      if (
        !source &&
        (!input.scmReadToken ||
          !input.scmReadTokenExpiresAt ||
          !input.refreshScmReadToken)
      )
        throw new Error('review_action_v2_scm_capability_required');
      const scmReadTokenProvider = source
        ? undefined
        : createScmReadTokenProvider({
            token: input.scmReadToken!,
            expiresAt: input.scmReadTokenExpiresAt!,
            refresh: input.refreshScmReadToken!,
          });
      const github = source
        ? undefined
        : createScmReadGitHubClient({
            tokenProvider: scmReadTokenProvider!,
            token: input.scmReadToken!,
            expiresAt: input.scmReadTokenExpiresAt!,
            refresh: input.refreshScmReadToken!,
            signal,
          });
      const revisionGuard =
        source?.revisionGuard ??
        new GitHubReviewRevisionGuard(github!, {
          workspaceId: authorization.facts.workspaceId,
          repositoryConnectionId: authorization.facts.repositoryConnectionId,
          scmRepositoryIdentityId: authorization.facts.scmRepositoryIdentityId,
          pullRequestNumber: authorization.facts.pullRequestNumber,
        });
      const checkedOutHead = await readCheckedOutHead(
        input.workspacePath,
        signal
      );
      if (checkedOutHead !== authorization.facts.headSha) {
        throw new Error('review_action_v2_checked_out_revision_mismatch');
      }
      const stoppedBeforePlanning = async (
        status:
          | ReviewOrchestrationResultStatus.Cancelled
          | ReviewOrchestrationResultStatus.Superseded,
        knownExecution?: RestoredReviewExecution | null
      ): Promise<CodexOAuthV2ReviewResult> => {
        try {
          signal?.throwIfAborted();
          const restored =
            knownExecution == null
              ? await controlPlane.restoreExecution({
                  authorization,
                  reviewRevisionHash: authorization.facts.reviewRevisionHash,
                })
              : knownExecution;
          signal?.throwIfAborted();
          if (restored) {
            await confirmReviewExecutionCancellation({
              authorization,
              execution: {
                executionId: restored.executionId,
                generation: restored.generation,
                streamVersion: restored.streamVersion,
                executionVersion: restored.version,
                restoredExecution: restored,
              },
              controlPlane,
              identities: new DeterministicReviewOrchestrationIdentity(),
              // An earlier positive restore stays bound while its CAS refreshes.
              ...(knownExecution == null
                ? { restoredExecution: restored }
                : {}),
              signal,
            });
          } else {
            // A fresh absence cannot confirm termination of a start whose ACK
            // was lost; its admission may still commit after this read.
            throw new Error('review_orchestration_cancellation_unconfirmed');
          }
          signal?.throwIfAborted();
          return mapOrchestrationResultToCodexOutcome({ status });
        } catch {
          signal?.throwIfAborted();
          return mapOrchestrationResultToCodexOutcome({
            status: ReviewOrchestrationResultStatus.Failed,
            failureCode: 'review_orchestration_cancellation_unconfirmed',
          });
        }
      };
      const currentRevision = await revisionGuard.loadCurrentRevision();
      if (currentRevision.pullRequestState === 'closed') {
        return await stoppedBeforePlanning(
          ReviewOrchestrationResultStatus.Cancelled
        );
      }
      if (!sameAuthorizedRevision(currentRevision, authorization)) {
        return await stoppedBeforePlanning(
          ReviewOrchestrationResultStatus.Superseded
        );
      }

      // Persisted publication identity has priority over inventory-driven selection.
      const preplanningRestore = await controlPlane.restoreExecution({
        authorization,
        reviewRevisionHash: authorization.facts.reviewRevisionHash,
      });
      const restoredPublication = await restoreReviewPublication({
        restored: preplanningRestore,
        authorization,
        controlPlane,
        deadline: executionDeadline,
        signal,
        sleep: (ms) => delay(ms, undefined, { signal }),
      });
      if (restoredPublication)
        return mapOrchestrationResultToCodexOutcome(restoredPublication);
      await Promise.resolve()
        .then(() =>
          controlPlane.restoreComparisonBaseline?.({
            authorization,
            reviewRevisionHash: authorization.facts.reviewRevisionHash,
          })
        )
        .catch(() => {
          signal?.throwIfAborted();
        });
      const resolutionHistory =
        controlPlane.readCapturedResolutionHistory?.() ?? [];

      const pr = source
        ? await source.loadPullRequest(authorization.facts.pullRequestNumber)
        : await new PullRequestLoader(github!).load(
            authorization.facts.pullRequestNumber
          );
      if (
        pr.baseSha.toLowerCase() !== authorization.facts.baseSha ||
        pr.headSha.toLowerCase() !== authorization.facts.headSha
      ) {
        return await stoppedBeforePlanning(
          ReviewOrchestrationResultStatus.Superseded,
          preplanningRestore
        );
      }
      signal?.throwIfAborted();
      const captureMemory = (
        task: 'review' | 'pr_description',
        available = true
      ) =>
        ReviewMemorySession.capture({
          apiUrl: input.apiUrl,
          authorizationToken: authorization.authorizationToken,
          binding: reviewMemoryBinding(authorization),
          task,
          // Recovery cannot capture new bytes under an already admitted identity.
          enabled:
            available &&
            !preplanningRestore &&
            process.env.REVIEW_ROUTER_MEMORY_ENABLED === 'true',
          pr,
          signal,
          timeoutMs: executionDeadline.clampProviderTimeout(2_000),
          fetchImpl,
          warn: core.warning,
        });
      const reviewMemory = await captureMemory('review');
      const descriptionMemory = await captureMemory(
        'pr_description',
        config.updatePrDescription &&
          !!admittedRuntime?.runtimeEnv[
            prDescriptionContract.capabilityRuntimeEnvKey
          ]
      );
      const memoryAdmission = reviewMemoryAdmissionForSessions(
        reviewMemory,
        descriptionMemory
      );
      const materializer = new GitReviewRevisionMaterializer(
        signal
          ? async (args, options) => {
              signal.throwIfAborted();
              await runAccountGatewayGit(args, options, signal);
            }
          : undefined
      );
      if (source)
        await source.ensureRevisionsAvailable({
          workspacePath: path.resolve(input.workspacePath),
          baseSha: authorization.facts.baseSha,
          mergeBaseSha: authorization.facts.mergeBaseSha,
          headSha: authorization.facts.headSha,
        });
      else
        await materializer.ensureAvailable({
          checkoutRoot: path.resolve(input.workspacePath),
          repository: input.repository,
          scmReadToken: await scmReadTokenProvider!.getToken(),
          commitShas: [
            authorization.facts.baseSha,
            authorization.facts.mergeBaseSha,
            authorization.facts.headSha,
          ],
        });
      const admittedAgent = approvedOcrAgent ?? approvedAgent;
      const skillsMaterialization =
        admittedAgent?.reviewSkillsVersion === 1 ||
        input.accountGateway?.reviewers?.some(
          (lane) => lane.reviewer.agentProfile.reviewSkillsVersion === 1
        )
          ? await materializeReviewSkillsWithDiagnostics({
              capture: await fetchCapturedReviewSkills({
                apiUrl: input.apiUrl,
                authorizationToken: authorization.authorizationToken,
                baseSha: authorization.facts.baseSha,
                reviewerId: input.accountGateway?.reviewers?.find(
                  (lane) => lane.reviewer.agentProfile.reviewSkillsVersion === 1
                )?.reviewer.reviewerId,
                signal,
                timeoutMs: executionDeadline.clampProviderTimeout(30_000),
                fetchImpl,
              }),
              baseSha: authorization.facts.baseSha,
              checkoutRoot: path.resolve(input.workspacePath),
              signal,
            })
          : { executionInput: LEGACY_REVIEW_SKILLS, gitRoots: [] };
      const reviewSkills = skillsMaterialization.executionInput;
      const skillsReceiptCollector = new ReviewSkillsReceiptCollector();
      const skillsReceipt = {
        render: (
          acceptedEvidence: readonly import('../application').AcceptedReviewWorkSlotEvidence[]
        ) =>
          skillsReceiptCollector.render({
            skills: reviewSkills,
            gitRoots: skillsMaterialization.gitRoots,
            changedPaths: pr.files.map((file) => file.filename),
            acceptedEvidence,
          }),
        unavailable: () => {
          core.warning(REVIEW_SKILLS_RECEIPT_UNAVAILABLE);
          try {
            if (process.env.GITHUB_STEP_SUMMARY)
              appendFileSync(
                process.env.GITHUB_STEP_SUMMARY,
                `\n${REVIEW_SKILLS_RECEIPT_UNAVAILABLE}\n`,
                'utf8'
              );
          } catch {
            /* Optional diagnostics cannot change publication. */
          }
        },
      };

      const lifecycleInventory =
        source?.lifecycleInventory ??
        new FreshGitHubLifecycleInventory(
          github!,
          new ReviewLedger(github!, process.env.REVIEW_ROUTER_LEDGER_KEY)
        );
      const initialLifecycle = await lifecycleInventory.loadForPrompt(
        pr.number,
        authorization.facts.headSha
      );
      signal?.throwIfAborted();
      assertLifecycleInventoryPlanningLimit(
        initialLifecycle.inventory.targets.length,
        config.reviewThreadLifecycleMaxTargets
      );
      const sharedReviewSkills = reviewSkills;
      const parentAuthorization = authorization;
      const parentRestore = preplanningRestore;
      const parentConfig = config;
      const identities = new DeterministicReviewOrchestrationIdentity();
      const reviewerPlan = input.accountGateway?.reviewerPlan;
      const commonCompatibilityKey = reviewerPlan
        ? sha256(
            canonicalJson({
              policy: hashIncrementalCompatibility(
                config,
                process.env.REVIEWROUTER_RUNTIME_CONFIG_VERSION,
                reviewSkillsCacheIdentity(reviewSkills)
              ),
              reviewerPlan: {
                ...reviewerPlan,
                reviewers: reviewerPlan.reviewers.map(
                  ({
                    modelSettings: _modelCapabilities,
                    unavailableReason: _availability,
                    ...capturedReviewer
                  }) => capturedReviewer
                ),
              },
            })
          )
        : undefined;
      let lifecycleOutputInvalid = false;
      let finalRelatedTargetAssignmentHash: string | undefined;
      const prepareLane = async (
        input: ProductionRunnerInput,
        reviewer?: ReviewReviewerPlanReviewerV1,
        slotBudget?: ReviewerSlotBudget,
        bootstrapFailure = false
      ): Promise<ProductionReviewLane> => {
        let laneLifecycleOutputInvalid = false;
        const preparedRoute =
          input.preparedRoute ?? input.accountGateway ?? input.providerApi;
        const admittedRuntime = preparedRoute?.runtimeConfig;
        const dispatchJson =
          admittedRuntime?.runtimeEnv[
            reviewModelDispatchContract.capabilityRuntimeEnvKey
          ];
        const modelDispatchCapability = dispatchJson
          ? parseReviewModelDispatchCapability(JSON.parse(dispatchJson))
          : undefined;
        const laneConfig =
          reviewer && admittedRuntime
            ? ConfigLoader.loadRuntimeEnvironment(admittedRuntime.runtimeEnv, {
                modelTransport: true,
              })
            : parentConfig;
        const primary =
          !reviewer || reviewer.reviewerId === reviewerPlan?.primaryReviewerId;
        const config: ReviewConfig = {
          ...laneConfig,
          ...(preparedRoute ? { providerRetries: 1 } : {}),
          updatePrDescription: primary && parentConfig.updatePrDescription,
          reviewThreadLifecycle: primary
            ? parentConfig.reviewThreadLifecycle
            : 'off',
        };
        const authorization: ReviewRunAuthorization = reviewer
          ? {
              ...parentAuthorization,
              limits: {
                ...parentAuthorization.limits,
                maxWorkSlots:
                  slotBudget?.maxSlots ??
                  parentAuthorization.limits.maxWorkSlots,
              },
              facts: {
                ...parentAuthorization.facts,
                providerVoteLanes: [
                  {
                    providerKind:
                      reviewer.agentProfile.agentKind === 'ocr'
                        ? ReviewExecutionProviderKind.Ocr
                        : ReviewExecutionProviderKind.Codex,
                    providerVoteIdentityHash: reviewer.providerVoteIdentityHash,
                  },
                ],
                reviewInvestigation: reviewer.investigationGrant
                  ?.descriptor as ReviewRunAuthorization['facts']['reviewInvestigation'],
              },
            }
          : parentAuthorization;
        const preplanningRestore = reviewer ? null : parentRestore;
        const laneEngineIsOcr =
          input.ocr !== undefined || reviewer?.agentProfile.agentKind === 'ocr';
        const approvedOcrAgent =
          laneEngineIsOcr && admittedRuntime
            ? readApprovedOcrReviewAgent(
                admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_JSON!,
                admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_DIGEST!
              )
            : undefined;
        const approvedAgent =
          !laneEngineIsOcr && admittedRuntime
            ? readApprovedReviewAgent(
                admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_JSON!,
                admittedRuntime.runtimeEnv.REVIEW_ROUTER_AGENT_PROFILE_DIGEST!
              )
            : undefined;
        const laneProfile = approvedOcrAgent ?? approvedAgent;
        const reviewSkills =
          laneProfile?.reviewSkillsVersion === 1
            ? sharedReviewSkills
            : LEGACY_REVIEW_SKILLS;
        if (
          reviewSkills.kind === 'legacy' &&
          sharedReviewSkills.kind === 'captured' &&
          (sharedReviewSkills.capture.gitSources.length > 0 ||
            sharedReviewSkills.capture.webSkills.length > 0)
        )
          throw new Error('review_skills_agent_incompatible');
        assertReviewSkillsExecutionInput(
          reviewSkills,
          laneProfile ?? {},
          authorization.facts.baseSha
        );
        if (
          admittedRuntime?.runtimeEnv[CONTEXT_TOOLS_PLAN_ENV] !== undefined &&
          !laneEngineIsOcr
        )
          throw contextToolsError('agent_unsupported');
        if (bootstrapFailure && reviewer) {
          if (primary)
            createPrDescriptionGeneration({
              enabled: config.updatePrDescription !== false,
              scopedCompanionDispatch:
                !!admittedRuntime?.runtimeEnv[
                  lifecycleVerificationContract.capabilityRuntimeEnvKey
                ],
              capabilityJson:
                admittedRuntime?.runtimeEnv[
                  prDescriptionContract.capabilityRuntimeEnvKey
                ],
              pr,
              reviewRevisionHash: authorization.facts.reviewRevisionHash,
              requestedModel: reviewer.requestedModel,
              providerKind: laneEngineIsOcr
                ? ReviewExecutionProviderKind.Ocr
                : ReviewExecutionProviderKind.Codex,
              language: config.outputLanguage,
              config,
              transport: input.accountGateway?.modelTransport,
              warn: core.warning,
            })?.unavailable();
          const compatibilityKey = commonCompatibilityKey!;
          const planInput = {
            authorization,
            pr,
            config,
            compatibilityKey,
            reviewerId: reviewer.reviewerId,
            reviewerRequired: reviewer.required,
            lifecycleTargets: [] as readonly LifecycleTarget[],
            liveLifecycleStateHash:
              initialLifecycle.inventory.lifecycleStateHash,
          };
          const planned = laneEngineIsOcr
            ? planOcrReviewAssignments(planInput)
            : planAssignments({
                ...planInput,
                providerName: selectCodexProvider(config),
                accountGateway: true,
                maxDiscoverySlots: slotBudget?.discoverySlots,
              });
          const assignments = planned.assignments.map((assignment) => ({
            workSlotId: assignment.workSlot.workSlotId,
            taskKind: assignment.workSlot.taskKind,
            providerKind: assignment.workSlot.providerKind,
            providerVoteIdentityHash:
              assignment.workSlot.providerVoteIdentityHash,
            required: assignment.workSlot.required,
            filePaths: assignment.context.files.map((file) => file.filename),
          }));
          const unavailable = async () => {
            throw new ReviewInvocationConfigurationMismatchError(
              ReviewInvocationConfigurationMismatchReason.ActualModelEvidenceUnavailable
            );
          };
          return {
            plan: planned.plan,
            compatibilityKey,
            assignments,
            uncoveredPaths: planned.uncoveredPaths,
            uncoveredLifecycleTargetIds: planned.uncoveredLifecycleTargetIds,
            cleanup: async () => {},
            dependencies: {
              controlPlane,
              revisionGuard,
              oidc: reviewOidc,
              invocationManifestAssembler:
                new GeneratedProviderInvocationManifestAssembler(
                  authorization,
                  config,
                  compatibilityKey
                ),
              invocations: { prepare: unavailable, execute: unavailable },
              invocationFailureClassifier:
                new ProviderInvocationFailureClassifier(
                  preparedRoute?.modelTransport.failureFact
                ),
              leaseSupervisor: new CooperativeReviewLeaseSupervisor(),
              projectionBuilder: createProductionReviewProjectionBuilder({
                providerFailure: () =>
                  confirmedProviderFailure(
                    preparedRoute?.modelTransport.failureFact()
                  ),
                providerQuota: () =>
                  confirmedProviderQuota(
                    preparedRoute?.modelTransport.failureFact()
                  ),
                authorizationFacts: authorization.facts,
                pr,
                config,
                protocolLimits: authorization.limits,
                assignments,
                uncoveredPaths: planned.uncoveredPaths,
                uncoveredLifecycleTargetIds:
                  planned.uncoveredLifecycleTargetIds,
                lifecycleInventory,
                skillsReceipt,
              }),
              identities,
              clock: new SystemReviewOrchestrationClock(),
              delay: new CancellableReviewOrchestrationDelay(),
              executionDeadline,
              signal,
              ...(this.progress ? { progress: this.progress } : {}),
            },
          };
        }
        const directProvider = input.providerApi
          ? readDirectProviderSelection(
              input.providerApi.runtimeConfig.runtimeEnv
            )
          : undefined;
        const providerName = input.ocr
          ? ''
          : input.providerApi
            ? directProvider!.providerName
            : selectCodexProvider(config);
        const model =
          reviewer?.requestedModel ??
          providerName.slice(providerName.indexOf('/') + 1);
        const gatewayModelSettings =
          input.accountGateway &&
          !input.ocr &&
          !isAccountGatewayMiMoModel(model)
            ? readAdmittedGatewayCodexModelSettings(
                input.accountGateway.runtimeConfig,
                model
              )
            : undefined;
        const serverReasoningEffort =
          admittedRuntime?.runtimeEnv.CODEX_REASONING_EFFORT;
        const reasoningEffort = laneEngineIsOcr
          ? null
          : resolveProductionInvestigationReasoningEffort({
              codexModel: model,
              accountGateway: preparedRoute !== undefined,
              providerApi: !!input.providerApi,
              ...(directProvider
                ? { providerApiAuthMode: directProvider.mode }
                : {}),
              serverReasoningEffort,
              gatewayModelSettings,
            });
        if (input.ocr) {
          // Managed OCR review (plan 56): one FindingDiscovery slot over the whole
          // inventory, no CodexProvider/PromptBuilder/Context Gateway and no RR
          // investigation composition on this path.
          const ocrRuntimeEnv = preparedRoute!.runtimeConfig.runtimeEnv;
          const ocrModel =
            modelDispatchCapability?.model ?? ocrRuntimeEnv.CODEX_MODEL;
          if (!ocrModel || !approvedOcrAgent) {
            throw new Error('review_action_v2_ocr_model_missing');
          }
          const ocrLanguage = ocrRuntimeEnv.REVIEW_OUTPUT_LANGUAGE ?? null;
          const ocrModelReasoningEffort = input.accountGateway
            ? resolveAdmittedGatewayOcrReasoningEffort(
                preparedRoute!.runtimeConfig,
                ocrModel,
                ocrRuntimeEnv.CODEX_REASONING_EFFORT ?? null
              )
            : (ocrRuntimeEnv.CODEX_REASONING_EFFORT ?? null);
          const modelTransport = preparedRoute!.modelTransport;
          const capabilityAuthorization =
            modelTransport.environment[LOCAL_MODEL_CAPABILITY_ENV];
          if (!capabilityAuthorization) {
            throw new Error('review_action_v2_ocr_capability_missing');
          }
          const contextTools = await prepareOcrContextTools({
            runtimeEnv: ocrRuntimeEnv,
            reviewerId: reviewer?.reviewerId,
            githubJson: process.env[CONTEXT_TOOLS_CREDENTIALS_ENV],
            apiUrl: input.apiUrl,
            authorization: () => controlPlane.currentAuthorization(),
            fetchImpl,
            mask: core.setSecret,
            checkoutRoot: path.resolve(input.workspacePath),
            headSha: authorization.facts.headSha,
            mergeBaseSha: authorization.facts.mergeBaseSha,
            deadlineMs:
              Date.now() +
              executionDeadline.clampProviderTimeout(providerTimeoutMs),
            ...(signal ? { signal } : {}),
          });
          try {
            if (contextTools) {
              if (!modelTransport.setContextToolsGuard)
                throw contextToolsError('transport_guard_unavailable');
              modelTransport.setContextToolsGuard(() => {
                const receipt = contextTools.receipt();
                if (!receipt.nativeConnected || receipt.hadFailure)
                  throw contextToolsError('required_context_unavailable');
              });
              await writeFile(
                input.ocr.run.configPath,
                buildOcrManagedConfigJson({
                  baseUrl: modelTransport.baseUrl,
                  rawCapability: extractRawLoopbackCapability(
                    capabilityAuthorization
                  ),
                  model: ocrModel,
                  limits: {
                    requestTimeoutSec: ACCOUNT_GATEWAY_BOUNDS.requestMs / 1000,
                  },
                  modelReasoningEffort: ocrModelReasoningEffort,
                  ...(input.accountGateway
                    ? { admittedRuntimeConfig: preparedRoute!.runtimeConfig }
                    : {}),
                  protocol:
                    modelDispatchCapability?.transport ===
                    'runner_local_anthropic'
                      ? 'anthropic-messages'
                      : 'openai-responses',
                  language: ocrLanguage,
                  contextTools: contextTools.config,
                }),
                { mode: 0o600 }
              );
            }
            const baseOcrCompatibilityKey = hashIncrementalCompatibility(
              config,
              process.env.REVIEWROUTER_RUNTIME_CONFIG_VERSION,
              reviewSkillsCacheIdentity(reviewSkills)
            );
            const contextReceipt = contextTools?.receipt();
            const ocrCompatibilityKey =
              commonCompatibilityKey ??
              (contextReceipt
                ? sha256(
                    canonicalJson({
                      baseOcrCompatibilityKey,
                      contextTools: {
                        planDigest: contextReceipt.planDigest,
                        schemaDigest: contextReceipt.schemaDigest,
                      },
                    })
                  )
                : baseOcrCompatibilityKey);
            const ocrBackgroundParts = [
              pr.title,
              stripOwnedPrDescriptionBlocks(pr.body),
            ].filter((part) => part.trim().length > 0);
            const prDescription = createPrDescriptionGeneration({
              enabled: config.updatePrDescription !== false,
              scopedCompanionDispatch:
                !!admittedRuntime?.runtimeEnv[
                  lifecycleVerificationContract.capabilityRuntimeEnvKey
                ],
              capabilityJson:
                admittedRuntime?.runtimeEnv[
                  prDescriptionContract.capabilityRuntimeEnvKey
                ],
              pr,
              reviewRevisionHash: authorization.facts.reviewRevisionHash,
              requestedModel: ocrModel,
              providerKind: ReviewExecutionProviderKind.Ocr,
              language: config.outputLanguage,
              config,
              transport: modelTransport,
              memorySnapshot: descriptionMemory.current(),
              warn: core.warning,
            });
            const lifecycleCapability =
              config.reviewThreadLifecycle !== 'off' && preparedRoute
                ? readLifecycleCapability(
                    admittedRuntime?.runtimeEnv[
                      lifecycleVerificationContract.capabilityRuntimeEnvKey
                    ],
                    ocrModel,
                    ReviewExecutionProviderKind.Ocr,
                    modelDispatchCapability
                  )
                : undefined;
            assertRequiredLifecycleCoverage({
              required:
                admittedRuntime?.runtimeEnv[RELATED_TARGET_REQUIRED_ENV] ===
                '1',
              mode: config.reviewThreadLifecycle,
              targetCount: initialLifecycle.revalidationTargets?.length ?? 1,
              capability: lifecycleCapability,
            });
            let planned = planOcrReviewAssignments({
              ...(modelDispatchCapability ? { attemptBudget: 1 } : {}),
              prDescriptionEnabled: prDescription !== undefined,
              reviewerId: reviewer?.reviewerId,
              reviewerRequired: reviewer?.required,
              authorization,
              pr,
              config,
              compatibilityKey: ocrCompatibilityKey,
              lifecycleTargets: selectLegacyLifecycleTargets(
                config.reviewThreadLifecycle,
                admittedRuntime?.runtimeEnv[
                  lifecycleVerificationContract.capabilityRuntimeEnvKey
                ],
                initialLifecycle.promptTargets
              ),
              liveLifecycleStateHash:
                initialLifecycle.inventory.lifecycleStateHash,
            });
            assertLegacyReviewPlanRestorable(preplanningRestore, planned.plan);
            // Existing executions never select new companion work or reset its allowance.
            const lifecycle = preplanningRestore
              ? restoreProductionLifecycleVerification(
                  preplanningRestore,
                  planned.plan,
                  config
                )
              : lifecycleCapability
                ? await planProductionLifecycleVerification({
                    encodeLifecycleRequest:
                      modelTransport.encodeLifecycleRequest,
                    capability: lifecycleCapability,
                    authorization,
                    plan: planned.plan,
                    repository: input.repository,
                    checkoutRoot: path.resolve(input.workspacePath),
                    compatibilityKey: ocrCompatibilityKey,
                    config,
                    inventory: initialLifecycle.inventory,
                    targets: initialLifecycle.revalidationTargets,
                    resolutionHistory,
                    renames: pr.files
                      .filter((file) => !!file.previousFilename)
                      .map((file) => ({
                        previousFilename: file.previousFilename!,
                        filename: file.filename,
                      })),
                  })
                : undefined;
            if (
              preplanningRestore?.persistedPlan?.compatibilityKey &&
              preplanningRestore.persistedPlan.compatibilityKey !==
                ocrCompatibilityKey
            )
              throw new Error('review_restore_compatibility_changed');
            const finalPlan = restorePersistedWorkPlan(
              preplanningRestore,
              lifecycle?.plan ?? planned.plan
            );
            planned = {
              ...planned,
              plan: finalPlan,
              assignments: rebindReviewAssignmentsToWorkPlan(
                planned.assignments,
                finalPlan
              ),
            };
            const relatedTargetContext = createRelatedTargetContextReader({
              capabilityJson:
                admittedRuntime?.runtimeEnv[RELATED_TARGET_CAPABILITY_ENV],
              required:
                admittedRuntime?.runtimeEnv[RELATED_TARGET_REQUIRED_ENV],
              authorization,
              binarySha256: approvedOcrAgent.binarySha256,
              assignmentHash: () => {
                if (!finalRelatedTargetAssignmentHash)
                  throw new Error(
                    'review_related_context_assignment_unavailable'
                  );
                return finalRelatedTargetAssignmentHash;
              },
              ...(reviewerPlan && reviewer
                ? {
                    currentVote: reviewer.providerVoteIdentityHash,
                    agentKind: 'ocr',
                    expectedReviewers: reviewerPlan.reviewers.map((item) => ({
                      providerVoteIdentityHash: item.providerVoteIdentityHash,
                      agentKind: item.agentProfile.agentKind,
                      binarySha256: item.agentProfile.binarySha256,
                      profileRef: item.agentProfile.profileRef,
                      packageVersion: item.agentProfile.packageVersion,
                    })),
                    authorizedVotes:
                      parentAuthorization.facts.providerVoteLanes,
                  }
                : {}),
              client: reviewActionClient,
            });
            const bridge: OcrLoopbackBridge = {
              baseUrl: modelTransport.baseUrl,
              capabilityAuthorization,
              actualModel: () => modelTransport.actualModel(),
              requestCount: () => modelTransport.requestCount?.(),
              effectFacts: input.ocr.effectFacts,
              diagnosticFailureFact: () => modelTransport.failureFact(),
              releaseRetrySafeFailure: () =>
                modelTransport.releaseRetrySafeFailure?.() === true,
              reopenConsumer: () => modelTransport.reopenConsumer?.() === true,
            };
            const invocationAdapter = new OcrReviewInvocationAdapter(
              planned.assignments,
              {
                ...(signal ? { signal } : {}),
                ...(relatedTargetContext ? { relatedTargetContext } : {}),
                previewTimeoutMs: () =>
                  Math.floor(
                    executionDeadline.clampProviderTimeout(providerTimeoutMs)
                  ),
                model: ocrModel,
                binaryPath: input.ocr.run.binaryPath,
                binarySha256: approvedOcrAgent.binarySha256,
                packageVersion: approvedOcrAgent.packageVersion,
                profileRef: approvedOcrAgent.profileRef,
                run: input.ocr.run,
                ...(contextTools
                  ? {
                      contextTools,
                      contextToolsReceipt: (
                        receipt: import('../../context-tools/broker').ContextToolsReceipt
                      ) =>
                        logger.info('Managed OCR context tools', {
                          reviewerId: reviewer?.reviewerId,
                          profileRef: approvedOcrAgent.profileRef,
                          planDigest: receipt.planDigest,
                          schemaDigest: receipt.schemaDigest,
                          selectedTools: receipt.availableTools,
                          nativeConnected: receipt.nativeConnected,
                          calls: receipt.calls,
                          hadFailure: receipt.hadFailure,
                          toolCalls: receipt.toolCalls,
                        }),
                    }
                  : {}),
                bridge,
                limits: {
                  requestTimeoutSec: ACCOUNT_GATEWAY_BOUNDS.requestMs / 1000,
                  ...(input.accountGateway
                    ? { maxTokens: ACCOUNT_GATEWAY_BOUNDS.ocrMaxTokens }
                    : {}),
                },
                ocrEffort: 'medium',
                modelReasoningEffort: ocrModelReasoningEffort,
                language: ocrLanguage,
                reviewSkills,
                reviewMemory,
                freshReviewSkillsSupply: (supply) =>
                  skillsReceiptCollector.record(supply),
                ruleText:
                  reviewSkills.kind === 'legacy'
                    ? buildOcrControlledRuleText({
                        language: ocrLanguage,
                        assignedPaths: pr.files
                          .map((file) => file.filename)
                          .sort(),
                      })
                    : buildOcrSkillsControlledRuleText({
                        language: ocrLanguage,
                        assignedPaths: pr.files
                          .map((file) => file.filename)
                          .sort(),
                        reviewSkills,
                      }),
                backgroundText:
                  ocrBackgroundParts.length > 0
                    ? ocrBackgroundParts.join('\n\n')
                    : null,
                checkoutRoot: path.resolve(input.workspacePath),
                processRunner: runOcrReviewProcess,
                previewRunner: runOcrReviewProcess,
                acceptanceDiagnostic: (diagnostic) =>
                  logger.info('Managed OCR acceptance', {
                    reviewerId: reviewer?.reviewerId,
                    profileRef: approvedOcrAgent.profileRef,
                    ...diagnostic,
                  }),
                failureDiagnostic: (diagnostic) =>
                  logger.warn('Managed OCR failure', {
                    reviewerId: reviewer?.reviewerId,
                    profileRef: approvedOcrAgent.profileRef,
                    ...diagnostic,
                  }),
              }
            );
            if (
              prDescription &&
              !planned.plan.assignments.some(
                (assignment) =>
                  assignment.workSlot.taskKind === ReviewTaskKind.PrDescription
              )
            )
              core.warning(
                'AI PR description omitted: no optional task budget remains.'
              );
            const discoveryInvocations = scopedModelInvocations(
              invocationAdapter,
              modelTransport
            );
            return {
              dependencies: {
                ...(prDescription ? { prDescription } : {}),
                controlPlane,
                revisionGuard,
                oidc: reviewOidc,
                invocationManifestAssembler:
                  new GeneratedProviderInvocationManifestAssembler(
                    authorization,
                    config,
                    ocrCompatibilityKey
                  ),
                invocations: preplanningRestore?.persistedPlan
                  ? discoveryInvocations
                  : lifecycle && lifecycleCapability
                    ? compositeLifecycleInvocations({
                        discovery: discoveryInvocations,
                        packetsByWorkSlotId: lifecycle.packetsByWorkSlotId,
                        capability: lifecycleCapability,
                        outputCap: lifecycle.outputCap,
                        reviewRevisionHash:
                          authorization.facts.reviewRevisionHash,
                        liveLifecycleStateHash:
                          lifecycle.liveLifecycleStateHash,
                        transport: modelTransport,
                        onInvalidResponse: () => {
                          laneLifecycleOutputInvalid = true;
                          lifecycleOutputInvalid = true;
                        },
                      })
                    : discoveryInvocations,
                memoryAdmission,
                invocationFailureClassifier:
                  new ProviderInvocationFailureClassifier(
                    modelTransport.failureFact
                  ),
                invocationDiagnostics: new LoggingReviewInvocationDiagnostics(
                  logger
                ),
                investigationDiagnostics:
                  new LoggingReviewInvestigationDiagnostics(logger),
                leaseSupervisor: new CooperativeReviewLeaseSupervisor(),
                projectionBuilder: createProductionReviewProjectionBuilder({
                  providerFailure: () =>
                    confirmedProviderFailure(modelTransport.failureFact()) ??
                    (laneLifecycleOutputInvalid ? 'output_invalid' : undefined),
                  providerQuota: () =>
                    confirmedProviderQuota(modelTransport.failureFact()),
                  authorizationFacts: authorization.facts,
                  pr,
                  config,
                  protocolLimits: authorization.limits,
                  assignments: planned.plan.assignments.map((assignment) => ({
                    workSlotId: assignment.workSlot.workSlotId,
                    taskKind: assignment.workSlot.taskKind,
                    providerKind: assignment.workSlot.providerKind,
                    providerVoteIdentityHash:
                      assignment.workSlot.providerVoteIdentityHash,
                    required: assignment.workSlot.required,
                    filePaths:
                      planned.assignments
                        .find(
                          (item) =>
                            item.workSlot.workSlotId ===
                            assignment.workSlot.workSlotId
                        )
                        ?.context.files.map((file) => file.filename) ?? [],
                  })),
                  uncoveredPaths: planned.uncoveredPaths,
                  unfinishedPaths: (workSlotId) =>
                    invocationAdapter.unfinishedPaths(workSlotId),
                  uncoveredLifecycleTargetIds:
                    planned.uncoveredLifecycleTargetIds,
                  lifecycleInventory,
                  ...(lifecycle?.lifecycleVerification
                    ? { lifecycleVerification: lifecycle.lifecycleVerification }
                    : {}),
                  skillsReceipt,
                }),
                identities,
                clock: new SystemReviewOrchestrationClock(),
                delay: new CancellableReviewOrchestrationDelay(),
                executionDeadline,
                signal,
                ...(this.progress ? { progress: this.progress } : {}),
              },
              plan: planned.plan,
              compatibilityKey: ocrCompatibilityKey,
              assignments: planned.plan.assignments.map((assignment) => ({
                workSlotId: assignment.workSlot.workSlotId,
                taskKind: assignment.workSlot.taskKind,
                providerKind: assignment.workSlot.providerKind,
                providerVoteIdentityHash:
                  assignment.workSlot.providerVoteIdentityHash,
                required: assignment.workSlot.required,
                filePaths:
                  planned.assignments
                    .find(
                      (item) =>
                        item.workSlot.workSlotId ===
                        assignment.workSlot.workSlotId
                    )
                    ?.context.files.map((file) => file.filename) ?? [],
              })),
              uncoveredPaths: planned.uncoveredPaths,
              unfinishedPaths: (workSlotId) =>
                invocationAdapter.unfinishedPaths(workSlotId),
              uncoveredLifecycleTargetIds: planned.uncoveredLifecycleTargetIds,
              lifecycleVerification: lifecycle?.lifecycleVerification,
              cleanup: async () => {
                modelTransport.setContextToolsGuard?.(undefined);
                await contextTools?.close();
              },
            };
          } catch (error) {
            modelTransport.setContextToolsGuard?.(undefined);
            await contextTools?.close();
            throw error;
          }
        }
        const agenticContext = config.codexAgenticContext ?? true;
        const investigationRolloutResolution =
          resolveProductionReviewInvestigationRolloutResolution({
            flags: readProductionReviewInvestigationRolloutFlags(),
            agenticContext,
            authorization,
            primaryProviderKind: ReviewExecutionProviderKind.Codex,
            reviewDepth: config.reviewDepth,
          });
        const investigationRollout = investigationRolloutResolution.rollout;
        emitReviewInvestigationTelemetry(
          formatProductionReviewInvestigationRolloutTelemetry(
            investigationRolloutResolution
          )
        );
        const investigationRecordingEnabled =
          investigationRollout.recordingEnabled;
        const provider = new CodexProvider(model, {
          ...(usageDelivery
            ? {
                usageDelivery,
                usageUpstreamBaseUrl:
                  process.env.REVIEW_AUTH_MODE === 'openai-api'
                    ? 'https://api.openai.com/v1'
                    : input.providerInstanceId ||
                        process.env.REVIEW_AUTH_MODE === 'codex-oauth'
                      ? 'https://chatgpt.com/backend-api/codex'
                      : undefined,
              }
            : {}),

          agenticContext,
          binaryPath: input.codexBinaryPath,
          reasoningEffort,
          waitForProcessClose: true,
          eventAudit: config.codexEventAudit,
          modelProvider: input.providerApi
            ? directProvider!.modelProvider
            : resolveAccountGatewayModelProvider(
                model,
                preparedRoute?.runtimeConfig.runtimeEnv.CODEX_MODEL,
                preparedRoute?.modelTransport
              ),
          ...(input.providerApi
            ? {
                providerNamePrefix:
                  directProvider!.mode === 'kimi-code-api'
                    ? ('kimi' as const)
                    : directProvider!.mode === 'mimo-token-plan-api'
                      ? ('codex-mimo' as const)
                      : ('openrouter' as const),
                providerApiTransport: input.providerApi.modelTransport,
                disableBuiltinTools: true,
                waitForProcessClose: true,
              }
            : {}),
          ...(preparedRoute && !input.providerApi
            ? {
                accountGateway: preparedRoute.modelTransport,
                ...(gatewayModelSettings
                  ? {
                      accountGatewayModelSettings: gatewayModelSettings,
                      accountGatewaySavedReasoningEffort: serverReasoningEffort,
                    }
                  : {}),
              }
            : {}),
        });
        const compatibilityKey =
          commonCompatibilityKey ??
          hashIncrementalCompatibility(
            config,
            process.env.REVIEWROUTER_RUNTIME_CONFIG_VERSION,
            reviewSkillsCacheIdentity(reviewSkills)
          );
        const gatewayBundlePath = resolveContextGatewayBundlePath();
        const requiredContextWitness =
          new SubprocessRequiredContextWitnessRunner();
        const contextGatewayOptions =
          resolveProductionContextGatewaySessionFactoryOptions({
            agenticContext,
            investigationRecordingEnabled,
            checkoutRoot: path.resolve(input.workspacePath),
            gatewayBundlePath,
          });
        const contextGateway = contextGatewayOptions
          ? new ContextGatewayInvocationSessionFactory(
              controlPlane,
              contextGatewayOptions,
              requiredContextWitness
            )
          : undefined;
        const contextReplayRunner = contextGateway
          ? new ContextAttestationReplayRunner({
              checkoutRoot: path.resolve(input.workspacePath),
              gatewayBundlePath,
            })
          : undefined;
        const prDescription = createPrDescriptionGeneration({
          enabled: config.updatePrDescription !== false,
          scopedCompanionDispatch:
            !!admittedRuntime?.runtimeEnv[
              lifecycleVerificationContract.capabilityRuntimeEnvKey
            ],
          capabilityJson:
            admittedRuntime?.runtimeEnv[
              prDescriptionContract.capabilityRuntimeEnvKey
            ],
          pr,
          reviewRevisionHash: authorization.facts.reviewRevisionHash,
          requestedModel: model,
          providerKind: ReviewExecutionProviderKind.Codex,
          language: config.outputLanguage,
          config,
          transport: preparedRoute?.modelTransport,
          memorySnapshot: descriptionMemory.current(),
          warn: core.warning,
        });
        const lifecycleCapability =
          config.reviewThreadLifecycle !== 'off' && preparedRoute
            ? readLifecycleCapability(
                admittedRuntime?.runtimeEnv[
                  lifecycleVerificationContract.capabilityRuntimeEnvKey
                ],
                model,
                ReviewExecutionProviderKind.Codex,
                modelDispatchCapability
              )
            : undefined;
        assertRequiredLifecycleCoverage({
          required:
            admittedRuntime?.runtimeEnv[RELATED_TARGET_REQUIRED_ENV] === '1',
          mode: config.reviewThreadLifecycle,
          targetCount: initialLifecycle.revalidationTargets?.length ?? 1,
          capability: lifecycleCapability,
        });
        let planned = planAssignments({
          prDescriptionEnabled: prDescription !== undefined,
          reviewerId: reviewer?.reviewerId,
          reviewerRequired: reviewer?.required,
          maxDiscoverySlots: slotBudget?.discoverySlots,
          authorization,
          pr,
          config,
          providerName: provider.name,
          compatibilityKey,
          lifecycleTargets: selectLegacyLifecycleTargets(
            config.reviewThreadLifecycle,
            admittedRuntime?.runtimeEnv[
              lifecycleVerificationContract.capabilityRuntimeEnvKey
            ],
            initialLifecycle.promptTargets
          ),
          liveLifecycleStateHash: initialLifecycle.inventory.lifecycleStateHash,
          accountGateway: preparedRoute !== undefined,
        });
        assertLegacyReviewPlanRestorable(preplanningRestore, planned.plan);
        // Existing executions never select new companion work or reset its allowance.
        const lifecycle = preplanningRestore
          ? restoreProductionLifecycleVerification(
              preplanningRestore,
              planned.plan,
              config
            )
          : lifecycleCapability
            ? await planProductionLifecycleVerification({
                encodeLifecycleRequest:
                  preparedRoute?.modelTransport.encodeLifecycleRequest,
                capability: lifecycleCapability,
                authorization,
                plan: planned.plan,
                repository: input.repository,
                checkoutRoot: path.resolve(input.workspacePath),
                compatibilityKey,
                config,
                inventory: initialLifecycle.inventory,
                targets: initialLifecycle.revalidationTargets,
                resolutionHistory,
                renames: pr.files
                  .filter((file) => !!file.previousFilename)
                  .map((file) => ({
                    previousFilename: file.previousFilename!,
                    filename: file.filename,
                  })),
              })
            : undefined;
        if (
          preplanningRestore?.persistedPlan?.compatibilityKey &&
          preplanningRestore.persistedPlan.compatibilityKey !== compatibilityKey
        )
          throw new Error('review_restore_compatibility_changed');
        const finalPlan = restorePersistedWorkPlan(
          preplanningRestore,
          lifecycle?.plan ?? planned.plan
        );
        planned = {
          ...planned,
          plan: finalPlan,
          assignments: rebindReviewAssignmentsToWorkPlan(
            planned.assignments,
            finalPlan
          ),
        };
        const relatedRequired =
          admittedRuntime?.runtimeEnv[RELATED_TARGET_REQUIRED_ENV];
        if (relatedRequired !== undefined && relatedRequired !== '1')
          throw new Error('review_related_context_requirement_invalid');
        if (
          relatedRequired === undefined &&
          admittedRuntime?.runtimeEnv[RELATED_TARGET_CAPABILITY_ENV] !==
            undefined
        )
          throw new Error('review_related_context_requirement_missing');
        let codexRelatedTargetContext:
          | ConstructorParameters<typeof CodexReviewInvocationAdapter>[11]
          | undefined;
        if (relatedRequired === '1') {
          const rawCapability =
            admittedRuntime?.runtimeEnv[RELATED_TARGET_CAPABILITY_ENV];
          if (!rawCapability || !reviewerPlan || !reviewer || !approvedAgent)
            throw new Error('review_related_context_capability_required');
          let declared: unknown;
          try {
            declared = JSON.parse(rawCapability);
          } catch {
            throw new Error('review_related_context_capability_invalid');
          }
          if (
            !declared ||
            typeof declared !== 'object' ||
            Array.isArray(declared) ||
            (declared as { version?: unknown }).version !== 3
          )
            throw new Error('review_related_context_capability_invalid');
          if (investigationRecordingEnabled)
            throw new Error(
              'review_related_context_codex_investigation_unsupported'
            );
          const issue = createRelatedTargetContextReader({
            capabilityJson: rawCapability,
            required: relatedRequired,
            authorization,
            binarySha256: approvedAgent.binarySha256,
            assignmentHash: () => {
              if (!finalRelatedTargetAssignmentHash)
                throw new Error(
                  'review_related_context_assignment_unavailable'
                );
              return finalRelatedTargetAssignmentHash;
            },
            currentVote: reviewer.providerVoteIdentityHash,
            agentKind: 'codex',
            expectedReviewers: reviewerPlan.reviewers.map((item) => ({
              providerVoteIdentityHash: item.providerVoteIdentityHash,
              agentKind: item.agentProfile.agentKind,
              binarySha256: item.agentProfile.binarySha256,
              profileRef: item.agentProfile.profileRef,
              packageVersion: item.agentProfile.packageVersion,
            })),
            authorizedVotes: parentAuthorization.facts.providerVoteLanes,
            client: reviewActionClient,
          });
          if (!issue)
            throw new Error('review_related_context_capability_required');
          codexRelatedTargetContext = {
            issue,
            profile: {
              profileRef: approvedAgent.profileRef,
              binarySha256: approvedAgent.binarySha256,
              packageVersion: approvedAgent.packageVersion,
            },
          };
        }
        const invocationAdapter = new CodexReviewInvocationAdapter(
          provider,
          new PromptBuilder(
            config,
            'standard',
            undefined,
            undefined,
            undefined,
            reviewSkills
          ),
          planned.assignments,
          providerTimeoutMs,
          agenticContext,
          contextGateway,
          false,
          preparedRoute ? reasoningEffort : 'xhigh',
          input.providerApi?.credentialLease,
          gatewayModelSettings,
          reviewMemory,
          codexRelatedTargetContext
        );
        const investigationInvocationAdapter =
          createProductionReviewInvestigationInvocation({
            rollout: investigationRollout,
            create: () =>
              new CodexReviewInvocationAdapter(
                provider,
                new PromptBuilder(
                  config,
                  'standard',
                  undefined,
                  undefined,
                  undefined,
                  reviewSkills
                ),
                planned.assignments,
                providerTimeoutMs,
                agenticContext,
                contextGateway,
                true,
                reasoningEffort,
                input.providerApi?.credentialLease,
                gatewayModelSettings,
                reviewMemory
              ),
          });
        const investigationProtocol = investigationRecordingEnabled
          ? new ReviewActionV2InvestigationAdapter(reviewActionClient)
          : undefined;
        const investigationRecording =
          investigationProtocol && contextGatewayOptions
            ? new ReviewInvestigationRecordingAdapter(
                (recordingInput) => {
                  const legacyFallbackGate =
                    new ReviewInvestigationLegacyFallbackGate();
                  if (preparedRoute) legacyFallbackGate.close();
                  const investigationControlPlane =
                    new LegacyFallbackBeforeInvestigationAuthorityControlPlane(
                      investigationProtocol,
                      legacyFallbackGate
                    );
                  const currency =
                    new RevisionGuardInvestigationCurrencyAdapter(
                      revisionGuard
                    );
                  const investigationGatewayFactory =
                    createProductionReviewInvestigationGatewayFactory(
                      new ContextGatewayInvocationSessionFactory(
                        new ReviewActionV2InvestigationContextAttestationAdapter(
                          reviewActionClient,
                          recordingInput.authorization.authorizationToken
                        ),
                        contextGatewayOptions,
                        requiredContextWitness
                      )
                    );
                  const gateway = new ContextGatewayV4InvestigationAdapter(
                    investigationGatewayFactory,
                    {
                      revision: {
                        baseSha: authorization.facts.baseSha,
                        mergeBaseSha: authorization.facts.mergeBaseSha,
                        headSha: authorization.facts.headSha,
                      },
                      preparedManifestKey: recordingInput.manifest.manifestKey,
                      providerKind:
                        recordingInput.invocation.manifestFacts.providerKind,
                      requestedModel: recordingInput.invocation.requestedModel,
                      executionProfile:
                        recordingInput.invocation.manifestFacts
                          .executionProfile,
                      providerInvocationKey:
                        recordingInput.manifest.providerInvocationKey,
                      toolPolicyHash:
                        recordingInput.invocation.manifestFacts.toolPolicyHash,
                    }
                  );
                  const agents =
                    createProductionReviewInvestigationAgentSelector({
                      authorization,
                      primaryProviderKind: ReviewAgentProviderKind.Codex,
                      contextCriticEnabled:
                        investigationRollout.contextCriticEnabled,
                      agents: createConfiguredProductionInvestigationAgents({
                        approvedAgent,
                        ...(input.providerApi
                          ? {
                              directCredentialLease:
                                input.providerApi.credentialLease,
                              directModelProvider:
                                directProvider!.modelProvider,
                            }
                          : {}),
                        codexModel: model,
                        codexBinaryPath: input.codexBinaryPath,
                        executionSessions: gateway,
                        modelTransport: preparedRoute?.modelTransport,
                        admittedGatewayModel:
                          preparedRoute?.runtimeConfig.runtimeEnv.CODEX_MODEL,
                        reasoningEffort,
                        gatewayModelSettings,
                      }),
                    });
                  return new RunInvestigationWorkSlot({
                    controlPlane: investigationControlPlane,
                    legacyFallbackGate,
                    delay: new CancellableReviewOrchestrationDelay(),
                    leases: new ReviewActionV2InvestigationLeaseAdapter(
                      reviewActionClient
                    ),
                    ...(investigationRollout.crossRevisionReplayEnabled &&
                    contextReplayRunner
                      ? {
                          replay: new ReplayInvestigationOnRevision({
                            controlPlane: investigationControlPlane,
                            receipts: contextReplayRunner,
                            currency,
                          }),
                        }
                      : {}),
                    turnRunner: new RunInvestigationTurn({
                      controlPlane: investigationControlPlane,
                      currency,
                      gateway,
                      agents,
                      diagnostics:
                        new LoggingInvestigationOperationalDiagnostics(logger),
                      now: () => new Date(),
                    }),
                  });
                },
                {
                  workingDirectory: path.resolve(input.workspacePath),
                  leaseDurationMs: providerTimeoutMs + 5 * 60_000,
                  providerTimeoutMs: providerTimeoutMs,
                  certificateTtlMs: 24 * 60 * 60_000,
                  minimumCapacityParkMs: 60_000,
                  actionBudget: reviewInvestigationActionBudgetForDepth(
                    config.reviewDepth
                  ),
                  policy: REVIEW_INVESTIGATION_PRODUCTION_POLICY,
                },
                productionReviewInvestigationRecordingMode(
                  investigationRollout
                ),
                investigationRollout.verifiedCleanEnabled
              )
            : undefined;
        if (
          prDescription &&
          !planned.plan.assignments.some(
            (assignment) =>
              assignment.workSlot.taskKind === ReviewTaskKind.PrDescription
          )
        )
          core.warning(
            'AI PR description omitted: no optional task budget remains.'
          );
        const nativeDiscoveryInvocations = observeNativeReviewSkillsSupply(
          preparedRoute
            ? scopedModelInvocations(
                invocationAdapter,
                preparedRoute.modelTransport
              )
            : invocationAdapter,
          skillsReceiptCollector,
          () => preparedRoute?.modelTransport.requestCount?.()
        );
        return {
          dependencies: {
            ...(prDescription ? { prDescription } : {}),
            controlPlane,
            revisionGuard,
            oidc: reviewOidc,
            invocationManifestAssembler:
              new GeneratedProviderInvocationManifestAssembler(
                authorization,
                config,
                compatibilityKey
              ),
            invocations: preplanningRestore?.persistedPlan
              ? nativeDiscoveryInvocations
              : lifecycle && lifecycleCapability
                ? compositeLifecycleInvocations({
                    discovery: nativeDiscoveryInvocations,
                    packetsByWorkSlotId: lifecycle.packetsByWorkSlotId,
                    capability: lifecycleCapability,
                    outputCap: lifecycle.outputCap,
                    reviewRevisionHash: authorization.facts.reviewRevisionHash,
                    liveLifecycleStateHash: lifecycle.liveLifecycleStateHash,
                    transport: preparedRoute!.modelTransport,
                    onInvalidResponse: () => {
                      laneLifecycleOutputInvalid = true;
                      lifecycleOutputInvalid = true;
                    },
                  })
                : nativeDiscoveryInvocations,
            memoryAdmission,
            ...(investigationInvocationAdapter
              ? { investigationInvocations: investigationInvocationAdapter }
              : {}),
            invocationFailureClassifier:
              new ProviderInvocationFailureClassifier(
                preparedRoute?.modelTransport.failureFact
              ),
            invocationDiagnostics: new LoggingReviewInvocationDiagnostics(
              logger
            ),
            investigationDiagnostics: new LoggingReviewInvestigationDiagnostics(
              logger
            ),
            leaseSupervisor: new CooperativeReviewLeaseSupervisor(),
            ...(investigationRecording ? { investigationRecording } : {}),
            projectionBuilder: createProductionReviewProjectionBuilder({
              providerFailure: () =>
                confirmedProviderFailure(
                  preparedRoute?.modelTransport.failureFact()
                ) ??
                (laneLifecycleOutputInvalid ? 'output_invalid' : undefined),
              providerQuota: () =>
                confirmedProviderQuota(
                  preparedRoute?.modelTransport.failureFact()
                ),
              authorizationFacts: authorization.facts,
              pr,
              config,
              protocolLimits: authorization.limits,
              assignments: planned.plan.assignments.map((assignment) => ({
                workSlotId: assignment.workSlot.workSlotId,
                taskKind: assignment.workSlot.taskKind,
                providerKind: assignment.workSlot.providerKind,
                providerVoteIdentityHash:
                  assignment.workSlot.providerVoteIdentityHash,
                required: assignment.workSlot.required,
                filePaths:
                  planned.assignments
                    .find(
                      (item) =>
                        item.workSlot.workSlotId ===
                        assignment.workSlot.workSlotId
                    )
                    ?.context.files.map((file) => file.filename) ?? [],
              })),
              uncoveredPaths: planned.uncoveredPaths,
              uncoveredLifecycleTargetIds: planned.uncoveredLifecycleTargetIds,
              lifecycleInventory,
              ...(lifecycle?.lifecycleVerification
                ? { lifecycleVerification: lifecycle.lifecycleVerification }
                : {}),
              skillsReceipt,
            }),
            ...(contextGateway
              ? {
                  contextReplay: contextReplayRunner,
                  contextAttestations: controlPlane,
                }
              : {}),
            identities,
            clock: new SystemReviewOrchestrationClock(),
            delay: new CancellableReviewOrchestrationDelay(),
            executionDeadline,
            signal,
            ...(this.progress ? { progress: this.progress } : {}),
          },
          plan: planned.plan,
          compatibilityKey: compatibilityKey,
          assignments: planned.plan.assignments.map((assignment) => ({
            workSlotId: assignment.workSlot.workSlotId,
            taskKind: assignment.workSlot.taskKind,
            providerKind: assignment.workSlot.providerKind,
            providerVoteIdentityHash:
              assignment.workSlot.providerVoteIdentityHash,
            required: assignment.workSlot.required,
            filePaths:
              planned.assignments
                .find(
                  (item) =>
                    item.workSlot.workSlotId === assignment.workSlot.workSlotId
                )
                ?.context.files.map((file) => file.filename) ?? [],
          })),
          uncoveredPaths: planned.uncoveredPaths,
          uncoveredLifecycleTargetIds: planned.uncoveredLifecycleTargetIds,
          lifecycleVerification: lifecycle?.lifecycleVerification,
          cleanup: async () => {},
        };
      };
      const preparedLanes: ProductionReviewLane[] = [];
      try {
        const runtimes = input.accountGateway?.reviewers;
        if (reviewerPlan && runtimes) {
          if (
            runtimes.length !== reviewerPlan.reviewers.length ||
            runtimes.some(
              (runtime, index) =>
                runtime.reviewer.reviewerId !==
                reviewerPlan.reviewers[index]?.reviewerId
            )
          )
            throw new Error('review_action_v2_reviewer_sessions_mismatch');
          const budgets = planReviewerSlotBudgets({
            runtimes,
            authorization,
            pr,
            config: parentConfig,
            compatibilityKey: commonCompatibilityKey!,
            lifecycleStateHash: initialLifecycle.inventory.lifecycleStateHash,
          });
          for (const runtime of runtimes) {
            const laneInput = {
              ...input,
              codexHome: runtime.codexHome,
              codexBinaryPath: runtime.codexBinaryPath,
              ocr: runtime.ocr,
              accountGateway: {
                ...input.accountGateway!,
                runtimeConfig: runtime.runtimeConfig,
                modelTransport: runtime.modelTransport,
              },
            };
            preparedLanes.push(
              await prepareLane(
                laneInput,
                runtime.reviewer,
                budgets.get(runtime.reviewer.reviewerId),
                runtime.bootstrapFailure === true
              )
            );
          }
        } else preparedLanes.push(await prepareLane(input));
        const primaryIndex = reviewerPlan
          ? reviewerPlan.reviewers.findIndex(
              (reviewer) =>
                reviewer.reviewerId === reviewerPlan.primaryReviewerId
            )
          : 0;
        const primary = preparedLanes[primaryIndex];
        const combined = reviewerPlan
          ? combineProductionReviewLanes(
              preparedLanes,
              commonCompatibilityKey!,
              authorization
            )
          : primary;
        const plan = restorePersistedWorkPlan(parentRestore, combined.plan);
        finalRelatedTargetAssignmentHash = plan.assignmentManifestHash;
        assertLegacyReviewPlanRestorable(parentRestore, plan);
        const compatibilityKey = combined.compatibilityKey;
        if (
          parentRestore?.persistedPlan?.compatibilityKey &&
          parentRestore.persistedPlan.compatibilityKey !== compatibilityKey
        )
          throw new Error('review_restore_compatibility_changed');
        const byVote = new Map(
          preparedLanes.map((lane, index) => [
            reviewerPlan?.reviewers[index].providerVoteIdentityHash ??
              lane.plan.assignments[0].workSlot.providerVoteIdentityHash,
            lane,
          ])
        );
        const route = (slot: { providerVoteIdentityHash: string }) => {
          const lane = byVote.get(slot.providerVoteIdentityHash);
          if (!lane) throw new Error('review_action_v2_reviewer_vote_missing');
          return lane;
        };
        const slots = new Map(
          plan.assignments.map((assignment) => [
            assignment.workSlot.workSlotId,
            assignment.workSlot,
          ])
        );
        const invocationSlot = (invocation: { workSlotId: string }) => {
          const slot = slots.get(invocation.workSlotId);
          if (!slot) throw new Error('review_action_v2_reviewer_slot_missing');
          return slot;
        };
        const laneInvocations: import('../application').PreparedReviewInvocationPort =
          {
            prepare: (request) =>
              route(request.workSlot).dependencies.invocations.prepare(request),
            execute: (request) =>
              route(
                invocationSlot(request.invocation)
              ).dependencies.invocations.execute(request),
          };
        const lifecycleVerification = parentRestore
          ? restoreProductionLifecycleVerification(
              parentRestore,
              plan,
              parentConfig
            ).lifecycleVerification
          : primary.lifecycleVerification;
        const modelTransports = new Map(
          runtimes?.map((runtime) => [
            runtime.reviewer.providerVoteIdentityHash,
            runtime.modelTransport,
          ]) ?? []
        );
        const unwrappedDependencies: RunT0ReviewOrchestrationDependencies =
          reviewerPlan
            ? {
                ...primary.dependencies,
                memoryAdmission,
                invocations: laneInvocations,
                invocationManifestAssembler: {
                  assemble: (invocation) =>
                    route(
                      invocationSlot(invocation)
                    ).dependencies.invocationManifestAssembler.assemble(
                      invocation
                    ),
                },
                investigationInvocations: {
                  prepare: (request) => {
                    const port = route(request.workSlot).dependencies
                      .investigationInvocations;
                    if (!port)
                      throw new Error(
                        'review_investigation_reviewer_unavailable'
                      );
                    return port.prepare(request);
                  },
                  execute: (request) => {
                    const port = route(invocationSlot(request.invocation))
                      .dependencies.investigationInvocations;
                    if (!port)
                      throw new Error(
                        'review_investigation_reviewer_unavailable'
                      );
                    return port.execute(request);
                  },
                },
                resolveInvestigationRecording: (slot) =>
                  route(slot).dependencies.investigationRecording,
                ...(preparedLanes.some(
                  (lane) => lane.dependencies.contextReplay
                )
                  ? {
                      contextReplay: {
                        replay: (request) =>
                          route(
                            request.candidate.observation
                          ).dependencies.contextReplay?.replay(request) ??
                          Promise.resolve(null),
                      },
                      contextAttestations: controlPlane,
                    }
                  : {}),
                invocationFailureClassifier:
                  new ProviderInvocationFailureClassifier((context) =>
                    context
                      ? modelTransports
                          .get(context.workSlot.providerVoteIdentityHash)
                          ?.failureFact()
                      : undefined
                  ),
                reviewerScheduling: reviewerSchedulingFromPlan(reviewerPlan),
                projectionBuilder: createProductionReviewProjectionBuilder({
                  providerFailure: () =>
                    [...modelTransports.values()]
                      .map((transport) =>
                        confirmedProviderFailure(transport.failureFact())
                      )
                      .find(
                        (notice) =>
                          notice === 'upstream_failure_unknown' ||
                          notice === 'request_outcome_unknown'
                      ) ??
                    [...modelTransports.values()]
                      .map((transport) =>
                        confirmedProviderFailure(transport.failureFact())
                      )
                      .find((notice) => notice !== undefined) ??
                    (lifecycleOutputInvalid ? 'output_invalid' : undefined),
                  providerQuota: () =>
                    [...modelTransports.values()]
                      .map((transport) =>
                        confirmedProviderQuota(transport.failureFact())
                      )
                      .filter((quota) => quota !== undefined)
                      .sort((a, b) => b.resetAt.localeCompare(a.resetAt))[0],
                  reviewerModels: new Map(
                    reviewerPlan.reviewers.map((reviewer) => [
                      reviewer.providerVoteIdentityHash,
                      reviewer.requestedModel,
                    ])
                  ),
                  authorizationFacts: authorization.facts,
                  pr,
                  config: {
                    ...parentConfig,
                    inlineMinAgreement: reviewerPlan.inlineMinAgreement,
                  },
                  protocolLimits: authorization.limits,
                  assignments: combined.assignments,
                  uncoveredPaths: combined.uncoveredPaths,
                  ...(combined.unfinishedPaths
                    ? { unfinishedPaths: combined.unfinishedPaths }
                    : {}),
                  uncoveredLifecycleTargetIds:
                    combined.uncoveredLifecycleTargetIds,
                  lifecycleInventory,
                  ...(lifecycleVerification ? { lifecycleVerification } : {}),
                  skillsReceipt,
                }),
              }
            : primary.dependencies;
        const restorationScope = {
          reviewRevisionHash: authorization.facts.reviewRevisionHash,
          workSlots: plan.assignments.map((assignment) => assignment.workSlot),
        };
        const dependencies: RunT0ReviewOrchestrationDependencies = {
          ...unwrappedDependencies,
          invocations: restoredLifecycleInvocations(
            parentRestore,
            unwrappedDependencies.invocations,
            restorationScope
          ),
          invocationManifestAssembler: restoredLifecycleManifestAssembler(
            parentRestore,
            unwrappedDependencies.invocationManifestAssembler,
            restorationScope
          ),
        };
        const command: RunT0ReviewOrchestrationCommand = {
          executionId: identities.deterministicId('execution', [
            authorization.authorizationId,
            authorization.facts.reviewRevisionHash,
            plan.planHash,
          ]),
          ...authorization.facts,
          compatibilityKey,
          planHash: plan.planHash,
          workSlotsCanonicalJson: plan.workSlotsCanonicalJson,
          assignmentManifestCanonicalJson: plan.assignmentManifestCanonicalJson,
          assignmentManifestHash: plan.assignmentManifestHash,
          workSlots: plan.assignments.map((assignment) => assignment.workSlot),
          ownerIdHash: sha256(
            canonicalJson({
              authorizationId: authorization.authorizationId,
              providerInstanceId: input.providerInstanceId,
              sourceRunAttempt: authorization.facts.sourceRunAttempt,
              sourceRunId: authorization.facts.sourceRunId,
            })
          ),
          allowPartial: true,
          ...(parentRestore
            ? { restoredExecution: parentRestore, restoreOnly: true }
            : {}),
        };
        const result = await new RunT0ReviewOrchestration(
          dependencies
        ).executeAuthorized(command, authorization);
        signal?.throwIfAborted();
        return mapOrchestrationResultToCodexOutcome(result);
      } finally {
        for (const lane of preparedLanes) await lane.cleanup();
      }
    } finally {
      await usageDelivery?.cleanup();
    }
  }
}

/** The parent schedule of an admitted reviewer plan, its mode included. */
export function reviewerSchedulingFromPlan(
  plan: ReviewReviewerPlan
): NonNullable<RunT0ReviewOrchestrationDependencies['reviewerScheduling']> {
  return {
    ...(plan.planVersion === 2 ? { providerMode: plan.providerMode } : {}),
    maxParallelReviewers: plan.maxParallelReviewers,
    reviewers: plan.reviewers,
    concurrencyGroups: plan.concurrencyGroups.map((group) => ({
      id: group.concurrencyGroupId,
      maxParallel: group.maxParallel,
    })),
  };
}

export function resolveProductionContextGatewayPolicyVersion(input: {
  readonly agenticContext: boolean;
}): typeof CONTEXT_GATEWAY_DEFAULT_POLICY_VERSION | null {
  return input.agenticContext ? CONTEXT_GATEWAY_DEFAULT_POLICY_VERSION : null;
}

export function resolveProductionContextGatewaySessionFactoryOptions(input: {
  readonly agenticContext: boolean;
  readonly investigationRecordingEnabled: boolean;
  readonly checkoutRoot: string;
  readonly gatewayBundlePath: string;
}): Readonly<{
  checkoutRoot: string;
  gatewayBundlePath: string;
  policyVersion: typeof CONTEXT_GATEWAY_DEFAULT_POLICY_VERSION;
}> | null {
  const policyVersion = resolveProductionContextGatewayPolicyVersion(input);
  if (policyVersion === null) return null;
  return Object.freeze({
    checkoutRoot: input.checkoutRoot,
    gatewayBundlePath: input.gatewayBundlePath,
    policyVersion,
  });
}

type ProductionInvestigationControlPlanePort =
  ReviewInvestigationControlPlanePort &
    ReviewInvestigationReplayControlPlanePort;

export class LegacyFallbackBeforeInvestigationAuthorityControlPlane implements ProductionInvestigationControlPlanePort {
  constructor(
    private readonly delegate: ProductionInvestigationControlPlanePort,
    private readonly legacyFallbackGate = new ReviewInvestigationLegacyFallbackGate()
  ) {}

  open(input: Parameters<ReviewInvestigationControlPlanePort['open']>[0]) {
    return this.openWithLegacyFallback(() => this.delegate.open(input));
  }

  restore(
    input: Parameters<ReviewInvestigationControlPlanePort['restore']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.restore(input);
  }

  planTurn(
    input: Parameters<ReviewInvestigationControlPlanePort['planTurn']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.planTurn(input);
  }

  commitTurn(
    input: Parameters<ReviewInvestigationControlPlanePort['commitTurn']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.commitTurn(input);
  }

  abortTurn(
    input: Parameters<ReviewInvestigationControlPlanePort['abortTurn']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.abortTurn(input);
  }

  conclude(
    input: Parameters<ReviewInvestigationControlPlanePort['conclude']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.conclude(input);
  }

  prepareReplay(
    input: Parameters<
      ReviewInvestigationReplayControlPlanePort['prepareReplay']
    >[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.prepareReplay(input);
  }

  commitReceiptReplay(
    input: Parameters<
      ReviewInvestigationReplayControlPlanePort['commitReceiptReplay']
    >[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.commitReceiptReplay(input);
  }

  replay(
    input: Parameters<ReviewInvestigationReplayControlPlanePort['replay']>[0]
  ) {
    this.legacyFallbackGate.close();
    return this.delegate.replay(input);
  }

  private async openWithLegacyFallback<T>(
    execute: () => Promise<T>
  ): Promise<T> {
    try {
      const result = await execute();
      this.legacyFallbackGate.close();
      return result;
    } catch (error) {
      if (
        this.legacyFallbackGate.isAvailable() &&
        error instanceof ReviewInvestigationControlPlaneError &&
        error.failureClass ===
          ReviewInvestigationControlPlaneFailureClass.CapabilityDisabled
      ) {
        throw new ReviewInvestigationLegacyFallbackSignal();
      }
      throw error;
    }
  }
}

function codexCredentialEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return Object.freeze(
    Object.fromEntries(
      ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY']
        .map((key) => [key, process.env[key]] as const)
        .filter(
          (entry): entry is readonly [string, string] => entry[1] !== undefined
        )
    )
  );
}

function publicInvestigationProcessDiagnostic(stderr: string): Readonly<{
  stderrByteCount: number;
  stderrDigest: string;
  diagnosticKinds: readonly string[];
}> {
  const diagnosticKinds = [
    [
      /(?:stream|disconnect|connection reset|broken pipe|unexpected eof)/iu,
      'stream',
    ],
    [
      /(?:context length|too many tokens|maximum context|max(?:imum)? tokens)/iu,
      'context_limit',
    ],
    [/(?:invalid.*schema|json schema|structured output)/iu, 'schema'],
    [/(?:\bmcp\b|tool transport|tool call)/iu, 'transport'],
    [/(?:rate limit|\b429\b|overloaded|capacity)/iu, 'capacity'],
    [
      /(?:\b401\b|\b403\b|oauth|authentication|refresh token|not logged in)/iu,
      'authentication',
    ],
    [/(?:killed|signal|out of memory|\boom\b)/iu, 'resource'],
    [/(?:panic|fatal|internal error)/iu, 'internal'],
  ] as const;
  return Object.freeze({
    stderrByteCount: Buffer.byteLength(stderr, 'utf8'),
    stderrDigest: createHash('sha256')
      .update(stderr)
      .digest('hex')
      .slice(0, 16),
    diagnosticKinds: Object.freeze(
      diagnosticKinds
        .filter(([pattern]) => pattern.test(stderr))
        .map(([, kind]) => kind)
    ),
  });
}

export function resolveProductionInvestigationReasoningEffort(input: {
  readonly codexModel: string;
  readonly accountGateway: boolean;
  readonly providerApi?: boolean;
  readonly providerApiAuthMode?: ProviderApiAuthMode;
  readonly serverReasoningEffort?: string;
  readonly gatewayModelSettings?: AdmittedGatewayCodexModelSettings;
}): Exclude<CodexReviewAgentAdapterOptions['reasoningEffort'], undefined> {
  if (input.providerApi) {
    if (input.providerApiAuthMode === 'kimi-code-api') {
      if (input.serverReasoningEffort !== undefined)
        throw new Error('provider_api_reasoning_effort_unsupported');
      return null;
    }
    const mimo = input.providerApiAuthMode === 'mimo-token-plan-api';
    const effort = input.serverReasoningEffort ?? (mimo ? 'high' : 'xhigh');
    if (
      effort !== 'low' &&
      effort !== 'medium' &&
      effort !== 'high' &&
      (effort !== 'xhigh' || mimo)
    )
      throw new Error('provider_api_reasoning_effort_unsupported');
    return effort;
  }
  if (!input.accountGateway) return 'xhigh';
  if (input.codexModel !== 'mimo-v2.6-pro') {
    if (input.gatewayModelSettings) {
      if (input.gatewayModelSettings.model !== input.codexModel)
        throw new Error('account_gateway_codex_model_settings_invalid');
      return resolveAdmittedGatewayCodexReasoningEffort(
        input.gatewayModelSettings,
        input.serverReasoningEffort
      );
    }
    // Qualified legacy compatibility only. Dynamic models require managed
    // settings at checkout; absence does not establish an account default.
    const effort = input.serverReasoningEffort;
    if (effort === undefined) return 'xhigh';
    if (
      effort !== 'minimal' &&
      effort !== 'low' &&
      effort !== 'medium' &&
      effort !== 'high' &&
      effort !== 'xhigh' &&
      effort !== 'max' &&
      effort !== 'ultra'
    )
      throw new Error('account_gateway_codex_reasoning_effort_unsupported');
    return effort;
  }
  // Only the applied server field authorizes effort; caller env can survive
  // an omitted runtime value. The approved MiMo default is high.
  const effort = input.serverReasoningEffort ?? 'high';
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') {
    throw new Error('account_gateway_mimo_reasoning_effort_unsupported');
  }
  return effort;
}

function resolveAccountGatewayModelProvider(
  selectedModel: string,
  admittedModel: string | undefined,
  transport: LocalGatewayModelTransport | undefined
): 'mimo' | undefined {
  return transport &&
    admittedModel === selectedModel &&
    isAccountGatewayMiMoModel(admittedModel)
    ? 'mimo'
    : undefined;
}

/** Internal production composition; model is selected after runtime config and revision checks. */
export function createConfiguredProductionInvestigationAgents(input: {
  /** Captured producer authority, independent of the selected model provider. */
  readonly approvedAgent?: import('../../control-plane/approved-review-agent').ApprovedReviewAgent;
  readonly codexModel: string;
  readonly codexBinaryPath: string | undefined;
  readonly executionSessions: ReviewAgentExecutionSessionResolverPort;
  readonly modelTransport?: LocalGatewayModelTransport;
  readonly admittedGatewayModel?: string;
  readonly gatewayModelSettings?: AdmittedGatewayCodexModelSettings;
  readonly directCredentialLease?: () => import('../../providers/prepared-invocation').ProviderCredentialLease;
  readonly directModelProvider?: CodexModelProvider;
  readonly reasoningEffort: Exclude<
    CodexReviewAgentAdapterOptions['reasoningEffort'],
    undefined
  >;
}): readonly ConfiguredProductionReviewAgent[] {
  if (input.approvedAgent && input.approvedAgent.agentKind !== 'codex') {
    throw new Error('review_investigation_approved_agent_unavailable');
  }
  const reasoningEffort = input.reasoningEffort;
  const processResultObserver: NonNullable<
    CodexReviewAgentAdapterOptions['processResultObserver']
  > = (result) => {
    if (
      result.termination === ReviewAgentProcessTermination.Exited &&
      result.exitCode === 0
    ) {
      return;
    }
    logger.warn('Review investigation app-server process failed', {
      termination: result.termination,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...publicInvestigationProcessDiagnostic(result.stderr),
    });
  };
  const processRunner = new NodeReviewAgentProcessRunner();
  const appServer = input.modelTransport
    ? new NodeCodexAppServerTurnRunner({ processResultObserver })
    : undefined;
  return Object.freeze([
    {
      providerKind: ReviewAgentProviderKind.Codex,
      requestedModel: input.codexModel,
      agent: new CodexReviewAgentAdapter(processRunner, {
        executionSessions: input.executionSessions,
        modelProvider: input.directCredentialLease
          ? (input.directModelProvider ?? 'openrouter')
          : resolveAccountGatewayModelProvider(
              input.codexModel,
              input.admittedGatewayModel,
              input.modelTransport
            ),
        providerCredentialEnvironment: input.directCredentialLease
          ? () =>
              Object.freeze({
                CODEX_HOME: process.env.CODEX_HOME,
                ...input.directCredentialLease!().environment,
              })
          : input.modelTransport
            ? () => Object.freeze({ CODEX_HOME: process.env.CODEX_HOME })
            : codexCredentialEnvironment,
        ...(appServer && input.modelTransport
          ? {
              appServerRunner: {
                executeTurn: async (
                  request: Parameters<
                    CodexAppServerTurnRunnerPort['executeTurn']
                  >[0]
                ) => {
                  // Use the selected production model, never the turn's caller model.
                  // Pin the same fresh-home catalog as exec, above checkout config.
                  const catalogSetting =
                    await prepareAccountGatewayModelCatalog(
                      input.codexModel,
                      input.modelTransport!.environment.CODEX_HOME,
                      input.modelTransport!.configuration,
                      input.gatewayModelSettings,
                      input.directCredentialLease !== undefined
                    );
                  const result = await appServer.executeTurn({
                    ...request,
                    args: [
                      ...request.args,
                      ...input.modelTransport!.configuration.flatMap(
                        (setting) => ['-c', setting]
                      ),
                      ...(catalogSetting ? ['-c', catalogSetting] : []),
                    ],
                    // Attach the local capability after the existing upstream credential allowlist.
                    // MCP env_vars never include it; current RR token remains in the bridge.
                    environment: {
                      ...request.environment,
                      ...input.modelTransport!.environment,
                    },
                  });
                  const actualModel = input.modelTransport!.actualModel();
                  if (!actualModel)
                    throw new Error('review_agent_actual_model_unavailable');
                  return { ...result, actualModel };
                },
                cancel: (invocationId: string, fencingToken: string) =>
                  appServer.cancel(invocationId, fencingToken),
              },
            }
          : {}),
        ...(input.codexBinaryPath ? { binary: input.codexBinaryPath } : {}),
        reasoningEffort,
        processResultObserver,
      }),
    },
  ] satisfies readonly ConfiguredProductionReviewAgent[]);
}

export function mapOrchestrationResultToCodexOutcome(result: {
  readonly status: ReviewOrchestrationResultStatus;
  readonly publicationAttemptId?: string;
  readonly canonicalReceiptSetHash?: string;
  readonly failureCode?: string;
  readonly mergeGateConclusion?: MergeGateConclusion;
  readonly unavailablePublicationFacts?: readonly ReviewPublicationUnavailableFact[];
}): CodexOAuthV2ReviewResult {
  const publicationReceipt =
    result.publicationAttemptId && result.canonicalReceiptSetHash
      ? {
          publicationAttemptId: result.publicationAttemptId,
          canonicalReceiptSetHash: result.canonicalReceiptSetHash,
        }
      : undefined;
  switch (result.status) {
    case ReviewOrchestrationResultStatus.Completed:
      return {
        outcome: CodexOAuthV2ReviewOutcome.Completed,
        ...(publicationReceipt ? { publicationReceipt } : {}),
        mergeGateConclusion: requireMergeGateConclusion(
          result.mergeGateConclusion
        ),
      };
    case ReviewOrchestrationResultStatus.PartialCompleted:
      return {
        outcome: CodexOAuthV2ReviewOutcome.PartialCompleted,
        ...(publicationReceipt ? { publicationReceipt } : {}),
        reason: mapPartialFailureReason(result.failureCode),
        ...(result.failureCode ? { blockingFailure: result.failureCode } : {}),
      };
    case ReviewOrchestrationResultStatus.PublicationNotApplied:
      return {
        outcome: CodexOAuthV2ReviewOutcome.PublicationNotApplied,
        reason: CodexOAuthV2TerminalReason.PublicationConflict,
        blockingFailure:
          result.failureCode ?? 'review_action_v2_publication_not_applied',
      };
    case ReviewOrchestrationResultStatus.PublicationStale:
      return {
        outcome: CodexOAuthV2ReviewOutcome.PublicationStale,
        reason: CodexOAuthV2TerminalReason.PublicationStale,
        blockingFailure:
          result.failureCode ?? 'review_action_v2_publication_stale',
      };
    case ReviewOrchestrationResultStatus.PublicationUnavailable:
      return {
        outcome: CodexOAuthV2ReviewOutcome.PublicationUnavailable,
        reason: CodexOAuthV2TerminalReason.PublicationFactsUnavailable,
        unavailableFacts: requireUnavailablePublicationFacts(
          result.unavailablePublicationFacts
        ),
        blockingFailure:
          result.failureCode ?? 'review_action_v2_publication_unavailable',
      };
    case ReviewOrchestrationResultStatus.Superseded:
      return { outcome: CodexOAuthV2ReviewOutcome.Superseded };
    case ReviewOrchestrationResultStatus.Cancelled:
      return {
        outcome: CodexOAuthV2ReviewOutcome.Cancelled,
        reason: CodexOAuthV2CancellationReason.PullRequestClosed,
      };
    case ReviewOrchestrationResultStatus.Failed:
      return {
        outcome: CodexOAuthV2ReviewOutcome.Failed,
        reason: mapExecutionFailureReason(result.failureCode),
        blockingFailure:
          result.failureCode ?? `review_action_v2_${result.status}`,
      };
  }
}

function requireUnavailablePublicationFacts<T>(
  facts: readonly T[] | undefined
): readonly T[] {
  if (!facts || facts.length === 0) {
    throw new Error('review_orchestration_publication_facts_missing');
  }
  return facts;
}

function requireMergeGateConclusion(
  conclusion: MergeGateConclusion | undefined
): MergeGateConclusion {
  if (conclusion === undefined) {
    throw new Error('review_orchestration_merge_gate_conclusion_missing');
  }
  return conclusion;
}

export function mapRevisionGuardErrorToCodexOutcome(error: unknown):
  | {
      readonly outcome: CodexOAuthV2ReviewOutcome.Failed;
      readonly reason:
        | CodexOAuthV2TerminalReason.RevisionGuardUnavailable
        | CodexOAuthV2TerminalReason.RevisionGuardFailed;
      readonly blockingFailure: string;
    }
  | undefined {
  const code = error instanceof Error ? error.message : undefined;
  if (
    code !== 'review_action_v2_revision_guard_unavailable' &&
    code !== 'review_action_v2_revision_guard_failed'
  ) {
    return undefined;
  }
  return {
    outcome: CodexOAuthV2ReviewOutcome.Failed,
    reason:
      code === 'review_action_v2_revision_guard_unavailable'
        ? CodexOAuthV2TerminalReason.RevisionGuardUnavailable
        : CodexOAuthV2TerminalReason.RevisionGuardFailed,
    blockingFailure: code,
  };
}

function mapPartialFailureReason(
  failureCode: string | undefined
):
  | CodexOAuthV2TerminalReason.RequiredReviewCoverageIncomplete
  | CodexOAuthV2TerminalReason.RequiredProviderLaneBusy
  | CodexOAuthV2TerminalReason.RequiredWorkExhausted
  | CodexOAuthV2TerminalReason.RequiredInvestigationDeferred
  | CodexOAuthV2TerminalReason.Unknown {
  switch (failureCode) {
    case undefined:
    case 'required_review_coverage_incomplete':
      return CodexOAuthV2TerminalReason.RequiredReviewCoverageIncomplete;
    case 'required_provider_lane_busy':
      return CodexOAuthV2TerminalReason.RequiredProviderLaneBusy;
    case 'required_work_exhausted':
      return CodexOAuthV2TerminalReason.RequiredWorkExhausted;
    case 'required_investigation_deferred':
      return CodexOAuthV2TerminalReason.RequiredInvestigationDeferred;
    case 'required_admission_limited':
    case 'required_execution_deadline_reached':
      return CodexOAuthV2TerminalReason.RequiredWorkExhausted;
    default:
      return CodexOAuthV2TerminalReason.Unknown;
  }
}

function mapExecutionFailureReason(
  failureCode: string | undefined
):
  | CodexOAuthV2TerminalReason.ProviderCapacityUnavailable
  | CodexOAuthV2TerminalReason.ExecutionFailed
  | CodexOAuthV2TerminalReason.Unknown {
  if (failureCode === 'provider_capacity_unavailable') {
    return CodexOAuthV2TerminalReason.ProviderCapacityUnavailable;
  }
  return failureCode
    ? CodexOAuthV2TerminalReason.ExecutionFailed
    : CodexOAuthV2TerminalReason.Unknown;
}

// The runner's SCM client keeps capability refresh and gateway transport bounds together.
export function createScmReadGitHubClient(input: {
  readonly tokenProvider?: ReturnType<typeof createScmReadTokenProvider>;
  readonly token: string;
  readonly expiresAt: string;
  readonly refresh: Parameters<typeof createScmReadTokenProvider>[0]['refresh'];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): GitHubClient {
  const { signal, timeoutMs = 30_000 } = input;
  const github = new GitHubClient(input.token, {
    tokenProvider: input.tokenProvider ?? createScmReadTokenProvider(input),
  });
  if (signal) {
    github.octokit.hook.wrap('request', (request, options) => {
      signal.throwIfAborted();
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      const fetchImpl = options.request?.fetch ?? fetch;
      // Inner Octokit hooks bind this object; a clone loses these controls.
      options.request = {
        ...options.request,
        signal: requestSignal,
        timeout: timeoutMs,
        fetch: (
          url: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1]
        ) => {
          requestSignal.throwIfAborted();
          return fetchImpl(url, { ...init, signal: requestSignal });
        },
      };
      return request(options);
    });
  }
  return github;
}

export function createScmReadTokenProvider(input: {
  readonly token: string;
  readonly expiresAt: string;
  readonly refresh: () => Promise<{
    readonly token: string;
    readonly expiresAt: string;
  }>;
}): GitHubTokenProvider {
  let capability = validateScmReadCapability({
    token: input.token,
    expiresAt: input.expiresAt,
  });

  let refreshInFlight: Promise<string> | undefined;
  const refresh = async (): Promise<string> => {
    if (refreshInFlight) return await refreshInFlight;
    refreshInFlight = (async () => {
      let refreshed: { readonly token: string; readonly expiresAt: string };
      try {
        refreshed = await input.refresh();
      } catch (error) {
        if (isScmReadCapabilityFailure(error)) {
          throw new Error('review_action_v2_revision_guard_failed', {
            cause: error,
          });
        }
        throw new Error('review_action_v2_revision_guard_unavailable', {
          cause: error,
        });
      }
      let validated: { readonly token: string; readonly expiresAt: string };
      try {
        validated = validateScmReadCapability(refreshed);
      } catch (error) {
        throw new Error('review_action_v2_revision_guard_failed', {
          cause: error,
        });
      }
      if (
        Date.parse(validated.expiresAt) <=
        Date.now() + SCM_READ_TOKEN_EXPIRY_MARGIN_MS
      ) {
        throw new Error('review_action_v2_revision_guard_unavailable');
      }
      capability = validated;
      return capability.token;
    })();
    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = undefined;
    }
  };
  return {
    async getToken() {
      return Date.parse(capability.expiresAt) <=
        Date.now() + SCM_READ_TOKEN_EXPIRY_MARGIN_MS
        ? await refresh()
        : capability.token;
    },
    refreshToken: refresh,
  };
}

function isScmReadCapabilityFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.message === 'review_action_v2_scm_read_token_scope_invalid' ||
    error.message === 'review_action_v2_scm_read_token_invalid' ||
    error.message === 'codex_oauth_control_plane_invalid_response'
  ) {
    return true;
  }
  const statusMatch = error.message.match(
    /^codex_oauth_control_plane_error:(\d{3}):/
  );
  if (!statusMatch) return false;
  const status = Number(statusMatch[1]);
  return status >= 400 && status <= 499 && status !== 408 && status !== 429;
}

function validateScmReadCapability(input: {
  readonly token: string;
  readonly expiresAt: string;
}): { readonly token: string; readonly expiresAt: string } {
  if (
    input.token.length === 0 ||
    !Number.isFinite(Date.parse(input.expiresAt))
  ) {
    throw new Error('review_action_v2_scm_read_token_invalid');
  }
  return Object.freeze({ ...input });
}

function resolveContextGatewayBundlePath(): string {
  const entrypoint = process.argv[1];
  if (!entrypoint) {
    throw new Error('review_action_v2_runtime_entrypoint_missing');
  }
  return path.join(
    path.dirname(path.resolve(entrypoint)),
    'context-gateway.js'
  );
}

export function createProductionT0ReviewRunner(
  input: {
    readonly fetchImpl?: typeof fetch;
    readonly progress?: import('../application/run-t0-review-orchestration').ReviewOrchestrationProgressPort;
    readonly sourceFactory?: ProductionReviewSourceFactory;
  } = {}
): CodexOAuthV2ReviewRunnerPort {
  return new ProductionT0ReviewRunner(
    input.fetchImpl,
    input.progress,
    input.sourceFactory
  );
}

function reviewMemoryBinding(authorization: ReviewRunAuthorization) {
  return Object.freeze({
    authorizationId: authorization.authorizationId,
    repositoryConnectionId: authorization.facts.repositoryConnectionId,
    pullRequestNumber: authorization.facts.pullRequestNumber,
    baseSha: authorization.facts.baseSha,
    headSha: authorization.facts.headSha,
    reviewRevisionHash: authorization.facts.reviewRevisionHash,
  });
}

/** Trusted in-memory preparation after native authorization. This does not
 * authorize, start an execution, open a session, or invoke the provider. It
 * reuses ordinary planning and both ordinary invocation manifest paths. */
export async function prepareSingleT0NativeInputs(
  receipt: ReviewRunAuthorizeResult,
  trusted: {
    readonly runner: Omit<
      Parameters<CodexOAuthV2ReviewRunnerPort['run']>[0],
      'providerInstanceId' | 'workflowSchemaVersion'
    > &
      Partial<
        Pick<
          Parameters<CodexOAuthV2ReviewRunnerPort['run']>[0],
          'providerInstanceId' | 'workflowSchemaVersion'
        >
      >;
    readonly config: ReviewConfig;
    readonly admittedAgent: ReviewAgentProfile;
    readonly fetchImpl?: typeof fetch;
    readonly client: ReviewActionV2Client;
    readonly gatewayBundlePath: string;
    /** Numeric identity already bound to this receipt by the trusted root. */
    readonly repositoryNumericId: string;
    readonly runtimeConfigVersion?: string;
    readonly ledgerKey?: string;
  }
): Promise<Parameters<typeof prepareSingleT0ReviewPlan>[0]> {
  // Capture trusted values before the first await, without changing process
  // environment or issuing another authorization/provider operation.
  const snapshot = structuredClone(receipt);
  const config = structuredClone(trusted.config);
  const admittedAgent = structuredClone(trusted.admittedAgent);
  const runner = { ...trusted.runner };
  const client = trusted.client;
  const gatewayBundlePath = trusted.gatewayBundlePath;
  const runtimeConfigVersion = trusted.runtimeConfigVersion;
  const ledgerKey = trusted.ledgerKey;
  const repositoryNumericId = trusted.repositoryNumericId;
  validateInput(runner);
  if (!/^[1-9][0-9]*$/.test(repositoryNumericId)) {
    throw new Error('review_action_v2_single_plan_repository_invalid');
  }
  // Codex preparation still reads process cwd. This helper must run in its
  // dedicated TEST checkout process, never by chdir inside a shared API host.
  const validateProcessContext = () => {
    if (
      path.resolve(process.cwd()) !== path.resolve(runner.workspacePath) ||
      process.env.CODEX_HOME !== runner.codexHome ||
      (runner.codexBinaryPath !== undefined &&
        process.env.REVIEWROUTER_CODEX_BINARY !== runner.codexBinaryPath)
    ) {
      throw new Error('review_action_v2_single_plan_checkout_process_required');
    }
  };
  validateProcessContext();
  if (!path.isAbsolute(gatewayBundlePath)) {
    throw new Error('review_action_v2_gateway_bundle_path_invalid');
  }
  const controlPlane =
    ReviewActionV2ControlPlaneAdapter.fromFreshAuthorizationReceipt(
      client,
      snapshot
    );
  const authorization = projectReviewRunAuthorization(snapshot);
  validateAuthorizationInput(runner, authorization);
  const tokenProvider = createScmReadTokenProvider({
    token: runner.scmReadToken,
    expiresAt: runner.scmReadTokenExpiresAt,
    refresh: runner.refreshScmReadToken,
  });
  const github = new GitHubClient(runner.scmReadToken, {
    tokenProvider,
    repository: runner.repository,
  });
  const repositoryMetadata = await github.octokit.repos.get({
    owner: github.owner,
    repo: github.repo,
  });
  if (String(repositoryMetadata.data.id) !== repositoryNumericId) {
    throw new Error('review_action_v2_single_plan_repository_mismatch');
  }
  const revisionGuard = new GitHubReviewRevisionGuard(github, {
    workspaceId: authorization.facts.workspaceId,
    repositoryConnectionId: authorization.facts.repositoryConnectionId,
    scmRepositoryIdentityId: authorization.facts.scmRepositoryIdentityId,
    pullRequestNumber: authorization.facts.pullRequestNumber,
  });
  if (
    (await readCheckedOutHead(runner.workspacePath)) !==
    authorization.facts.headSha
  ) {
    throw new Error('review_action_v2_checked_out_revision_mismatch');
  }
  const revision = await revisionGuard.loadCurrentRevision();
  if (
    revision.pullRequestState === 'closed' ||
    !sameAuthorizedRevision(revision, authorization)
  ) {
    throw new Error('review_action_v2_single_plan_revision_not_current');
  }
  const pr = await new PullRequestLoader(github).load(
    authorization.facts.pullRequestNumber
  );
  if (
    pr.baseSha.toLowerCase() !== authorization.facts.baseSha ||
    pr.headSha.toLowerCase() !== authorization.facts.headSha
  ) {
    throw new Error('review_action_v2_single_plan_revision_not_current');
  }
  const checkoutRoot = path.resolve(runner.workspacePath);
  await new GitReviewRevisionMaterializer().ensureAvailable({
    checkoutRoot,
    repository: runner.repository,
    scmReadToken: await tokenProvider.getToken(),
    commitShas: [
      authorization.facts.baseSha,
      authorization.facts.mergeBaseSha,
      authorization.facts.headSha,
    ],
  });
  const reviewSkills =
    admittedAgent.reviewSkillsVersion === 1
      ? await materializeReviewSkills({
          capture: await fetchCapturedReviewSkills({
            apiUrl: runner.apiUrl,
            authorizationToken: authorization.authorizationToken,
            baseSha: authorization.facts.baseSha,
            fetchImpl: trusted.fetchImpl,
          }),
          baseSha: authorization.facts.baseSha,
          checkoutRoot,
        })
      : LEGACY_REVIEW_SKILLS;
  assertReviewSkillsExecutionInput(
    reviewSkills,
    admittedAgent,
    authorization.facts.baseSha
  );
  const lifecycle = await new FreshGitHubLifecycleInventory(
    github,
    new ReviewLedger(github, ledgerKey)
  ).loadForPrompt(pr.number, authorization.facts.headSha);
  const reviewMemory = await ReviewMemorySession.capture({
    apiUrl: runner.apiUrl,
    authorizationToken: authorization.authorizationToken,
    binding: reviewMemoryBinding(authorization),
    enabled: process.env.REVIEW_ROUTER_MEMORY_ENABLED === 'true',
    pr,
    fetchImpl: trusted.fetchImpl,
  });
  const providerName = selectCodexProvider(config);
  validateProcessContext();
  const agenticContext = config.codexAgenticContext ?? true;
  if (!agenticContext)
    throw new Error('review_action_v2_single_plan_agentic_required');
  const provider = new CodexProvider(providerName.slice('codex/'.length), {
    agenticContext,
    eventAudit: config.codexEventAudit,
  });
  const options = resolveProductionContextGatewaySessionFactoryOptions({
    agenticContext,
    investigationRecordingEnabled: true,
    checkoutRoot,
    gatewayBundlePath,
  });
  if (!options)
    throw new Error('review_action_v2_single_plan_gateway_required');
  return {
    authorization,
    pr,
    config,
    admittedAgent,
    reviewSkills,
    memorySnapshot: reviewMemory.current(),
    provider,
    contextGateway: new ContextGatewayInvocationSessionFactory(
      controlPlane,
      options,
      new SubprocessRequiredContextWitnessRunner()
    ),
    lifecycleTargets: lifecycle.promptTargets,
    liveLifecycleStateHash: lifecycle.inventory.lifecycleStateHash,
    ...(runtimeConfigVersion === undefined ? {} : { runtimeConfigVersion }),
  };
}

export async function prepareSingleT0ReviewPlan(input: {
  readonly admittedAgent: ReviewAgentProfile;
  readonly reviewSkills: ReviewSkillsExecutionInput;
  readonly memorySnapshot?: ReviewMemorySnapshot | null;
  readonly authorization: ReviewRunAuthorization;
  readonly pr: PRContext;
  readonly config: ReviewConfig;
  readonly provider: CodexProvider;
  readonly contextGateway: ContextGatewayInvocationSessionFactoryPort;
  readonly lifecycleTargets: readonly LifecycleTarget[];
  readonly liveLifecycleStateHash: string;
  readonly runtimeConfigVersion?: string;
}) {
  const config = structuredClone(input.config);
  const authorization = structuredClone(input.authorization);
  const admittedAgent = structuredClone(input.admittedAgent);
  const reviewSkills = structuredClone(input.reviewSkills);
  const memorySnapshot = input.memorySnapshot ?? null;
  assertReviewSkillsExecutionInput(
    reviewSkills,
    admittedAgent,
    authorization.facts.baseSha
  );
  const pr = structuredClone(input.pr);
  const provider = input.provider;
  const contextGateway = input.contextGateway;
  const runtimeConfigVersion = input.runtimeConfigVersion;
  if (
    !authorization.facts.workflowIdentityHash ||
    !/^[a-f0-9]{64}$/u.test(authorization.facts.workflowIdentityHash) ||
    pr.number !== authorization.facts.pullRequestNumber ||
    pr.baseSha !== authorization.facts.baseSha ||
    pr.headSha !== authorization.facts.headSha ||
    provider.name !==
      (config.providers[0]?.startsWith('codex/')
        ? selectCodexProvider(config)
        : selectDirectProvider(config).providerName) ||
    config.codexAgenticContext === false
  ) {
    throw new Error('review_action_v2_single_plan_authority_mismatch');
  }
  const compatibilityKey = hashIncrementalCompatibility(
    config,
    runtimeConfigVersion,
    reviewSkillsCacheIdentity(reviewSkills)
  );
  const planned = planAssignments({
    authorization,
    pr,
    config,
    providerName: provider.name,
    compatibilityKey,
    lifecycleTargets: input.lifecycleTargets,
    liveLifecycleStateHash: input.liveLifecycleStateHash,
  });
  const assignment = planned.assignments[0];
  if (
    planned.assignments.length !== 1 ||
    !assignment ||
    assignment.workSlot.attemptBudget !== 1 ||
    assignment.context.files.length < 1 ||
    assignment.context.files.length > 8 ||
    planned.uncoveredPaths.length ||
    planned.uncoveredLifecycleTargetIds.length ||
    assignment.lifecycleTargets.length
  ) {
    throw new Error('review_action_v2_single_plan_scope_incomplete');
  }
  const prepare = (investigation: boolean) =>
    new CodexReviewInvocationAdapter(
      provider,
      new PromptBuilder(
        config,
        'standard',
        undefined,
        undefined,
        undefined,
        reviewSkills
      ),
      planned.assignments,
      Math.max(1_000, config.runTimeoutSeconds * 1_000),
      true,
      contextGateway,
      investigation,
      'xhigh',
      undefined,
      undefined,
      { current: () => memorySnapshot }
    ).prepare({ workSlot: assignment.workSlot, attemptOrdinal: 1 });
  const invocation = await prepare(false);
  const investigation = await prepare(true);
  if (
    !investigation.investigationSeedEnvelope ||
    !investigation.investigationProbePlan ||
    investigation.manifestFacts.executionProfile !== 'investigation_gateway_v1'
  ) {
    throw new Error('review_action_v2_single_plan_investigation_ineligible');
  }
  const assembler = new GeneratedProviderInvocationManifestAssembler(
    authorization,
    config,
    compatibilityKey
  );
  const invocationManifest = await assembler.assemble(invocation);
  const investigationManifest = await assembler.assemble(investigation);
  const reviewConfigPreimage = canonicalJson(config);
  const compatibilityPreimage = incrementalCompatibilityPreimage(
    config,
    runtimeConfigVersion,
    reviewSkillsCacheIdentity(reviewSkills)
  );
  const components = (prepared: typeof invocation) =>
    Object.freeze({
      ...prepared.manifestPreimages,
      reviewConfigHash: reviewConfigPreimage,
      runtimeCompatibilityKey: compatibilityPreimage,
      memoryBundleHash: prepared.manifestFacts.memoryBundleHash
        ? (memorySnapshot?.hashPreimage ?? null)
        : null,
      codeGraphProjectionHash: null,
      liveLifecycleStateHash: null,
    });
  const { planHash: probePlanHash, ...probePayload } =
    investigation.investigationProbePlan;
  const probePlanPreimage = canonicalJson(probePayload);
  const hash = (value: string) =>
    createHash('sha256').update(value).digest('hex');
  if (
    hash(probePlanPreimage) !== probePlanHash ||
    hash(investigation.investigationContextPrompt ?? '') !==
      investigation.investigationSeedEnvelope.envelope.reviewPromptHash
  ) {
    throw new Error('review_action_v2_single_plan_seed_preimage_mismatch');
  }
  const facts = authorization.facts;
  const handoff = Object.freeze({
    authorizationId: authorization.authorizationId,
    authorizationToken: authorization.authorizationToken,
    scope: {
      workspaceId: facts.workspaceId,
      repositoryConnectionId: facts.repositoryConnectionId,
      scmRepositoryIdentityId: facts.scmRepositoryIdentityId,
      pullRequestNumber: facts.pullRequestNumber,
    },
    revision: {
      baseSha: facts.baseSha,
      mergeBaseSha: facts.mergeBaseSha,
      headSha: facts.headSha,
      reviewRevisionHash: facts.reviewRevisionHash,
    },
    executionId: new DeterministicReviewOrchestrationIdentity().deterministicId(
      'execution',
      [
        authorization.authorizationId,
        facts.reviewRevisionHash,
        planned.plan.planHash,
      ]
    ),
    sourceRunId: facts.sourceRunId,
    sourceRunAttempt: facts.sourceRunAttempt,
    compatibilityKey,
    workSlot: assignment.workSlot,
    assignmentManifestCanonicalJson:
      planned.plan.assignmentManifestCanonicalJson,
    invocationManifestCanonicalJson: invocationManifest.manifestCanonicalJson,
    investigationManifestCanonicalJson:
      investigationManifest.manifestCanonicalJson,
    coverageContract: reviewInvestigationCoverageContract(
      facts.producerReleaseId
    ),
    policy: REVIEW_INVESTIGATION_PRODUCTION_POLICY,
    seedEnvelope: investigation.investigationSeedEnvelope.envelope,
    components: {
      invocation: components(invocation),
      investigation: components(investigation),
    },
    invocationEnvelope:
      invocation.manifestPreimages.providerRequestEnvelopeHash,
    reviewPrompt: investigation.investigationContextPrompt!,
    probePlan: probePlanPreimage,
  });
  return Object.freeze({
    authorization,
    planned,
    compatibilityKey,
    invocation,
    investigation,
    invocationManifest,
    investigationManifest,
    handoff,
    // Exact ordinary hash preimages, trusted memory only: never persist/log.
    reviewConfigPreimage,
    compatibilityPreimage,
  });
}

/** R01 cannot silently omit lifecycle revalidation when the captured route is unavailable. */
export function assertRequiredLifecycleCoverage(input: {
  required: boolean;
  mode: ReviewConfig['reviewThreadLifecycle'];
  targetCount: number;
  capability: { extensionId: string } | undefined;
}): void {
  if (
    input.required &&
    input.mode !== 'off' &&
    input.targetCount > 0 &&
    input.capability?.extensionId !== 'lifecycle-verification.v2'
  )
    throw new Error('review_related_context_lifecycle_capability_required');
}

/** A captured profile cannot silently substitute legacy model revalidation. */
export function selectLegacyLifecycleTargets(
  mode: ReviewConfig['reviewThreadLifecycle'],
  capabilityJson: string | undefined,
  targets: readonly LifecycleTarget[]
): readonly LifecycleTarget[] {
  return mode === 'off' || capabilityJson !== undefined ? [] : targets;
}

/** Old producers restore only identities, so resume only an exact reconstructed plan. */
export function assertLegacyReviewPlanRestorable(
  restored: RestoredReviewExecution | null,
  plan: StableReviewWorkPlan
): void {
  if (!restored || restored.persistedPlan) return;
  const slots = new Map(
    restored.workSlots.map((slot) => [slot.workSlotId, slot])
  );
  if (
    restored.planHash !== plan.planHash ||
    slots.size !== restored.workSlots.length ||
    slots.size !== plan.assignments.length ||
    plan.assignments.some(({ workSlot }) => {
      const slot = slots.get(workSlot.workSlotId);
      return (
        !slot ||
        slot.required !== workSlot.required ||
        slot.providerVoteIdentityHash !== workSlot.providerVoteIdentityHash
      );
    })
  )
    throw new Error('review_restore_legacy_plan_unavailable');
}

export function planAssignments(input: {
  readonly maxDiscoverySlots?: number;
  readonly reviewerId?: string;
  readonly reviewerRequired?: boolean;
  readonly prDescriptionEnabled?: boolean;
  readonly accountGateway?: boolean;
  readonly authorization: ReviewRunAuthorization;
  readonly pr: PRContext;
  readonly config: ReviewConfig;
  readonly providerName: string;
  readonly compatibilityKey: string;
  readonly lifecycleTargets: readonly LifecycleTarget[];
  readonly liveLifecycleStateHash: string;
}): {
  readonly plan: ReturnType<typeof createStableReviewWorkPlan>;
  readonly assignments: readonly CodexReviewAssignment[];
  readonly uncoveredPaths: readonly string[];
  readonly uncoveredLifecycleTargetIds: readonly string[];
} {
  const codexLanes = input.authorization.facts.providerVoteLanes.filter(
    (lane) => lane.providerKind === ReviewExecutionProviderKind.Codex
  );
  if (codexLanes.length !== 1) {
    throw new Error('review_action_v2_codex_vote_lane_ambiguous');
  }
  const maxSlots = input.authorization.limits.maxWorkSlots;
  const batcher = new BatchOrchestrator({
    defaultBatchSize: input.config.batchMaxFiles ?? 20,
    providerOverrides: input.config.providerBatchOverrides,
    maxBatchSize: input.config.batchMaxFiles ?? 200,
    enableTokenAwareBatching: input.config.enableTokenAwareBatching,
    targetTokensPerBatch: input.config.targetTokensPerBatch,
    maxFullFileBytes: input.config.maxFullDiffFileBytes,
    maxFullFileChanges: input.config.maxFullDiffFileChanges,
  });
  const files = prioritizeFilesByRisk(input.pr.files);
  const tokenSafeBatches = batcher.createTokenAwareBatches(files, [
    input.providerName,
  ]);
  const allBatches = tokenSafeBatches.length === 0 ? [[]] : tokenSafeBatches;
  const discoverySlots = Math.min(
    maxSlots,
    input.maxDiscoverySlots ?? maxSlots
  );
  const batches = allBatches.slice(0, discoverySlots);
  // Optional generation never displaces a required review assignment.
  const descriptionEnabled =
    input.prDescriptionEnabled === true && batches.length < maxSlots;
  const uncoveredPaths = Object.freeze(
    allBatches
      .slice(discoverySlots)
      .flatMap((batch) => batch.map((file) => file.filename))
      .sort()
  );

  const plannedBatches: Array<{
    readonly batchId: string;
    readonly taskKind: ReviewTaskKind;
    readonly required: boolean;
    readonly files: readonly FileChange[];
    readonly lifecycleTargets: readonly LifecycleTarget[];
  }> = batches.map((batch) => {
    const lifecycleTargets = input.lifecycleTargets.filter((target) =>
      batch.some((file) =>
        [file.filename, file.previousFilename].some(
          (path) =>
            path !== undefined &&
            (target.currentPath === path || target.originalPath === path)
        )
      )
    );
    return {
      batchId: createStableReviewBatchId({
        taskKind: ReviewTaskKind.FindingDiscovery,
        members: batch,
      }),
      taskKind: ReviewTaskKind.FindingDiscovery,
      required: true,
      files: batch,
      lifecycleTargets,
    };
  });
  const assignedLifecycleTargetIds = new Set(
    plannedBatches.flatMap((batch) =>
      batch.lifecycleTargets.map((target) => target.targetId)
    )
  );
  // Only omitted current-diff targets are required coverage. Historical targets
  // outside every changed path remain in fresh inventory as uncertain; they are
  // not assigned extra provider work or silently treated as resolved.
  const uncoveredLifecycleTargetIds = Object.freeze(
    input.lifecycleTargets
      .filter(
        (target) =>
          !assignedLifecycleTargetIds.has(target.targetId) &&
          files.some((file) =>
            [file.filename, file.previousFilename].some(
              (path) =>
                path !== undefined &&
                (target.currentPath === path || target.originalPath === path)
            )
          )
      )
      .map((target) => target.targetId)
      .sort()
  );

  const attemptBudget = resolveT0AttemptBudget(
    input.config.providerRetries,
    input.authorization.limits.maxAttemptsPerSlot,
    input.accountGateway
  );
  const plan = createStableReviewWorkPlan({
    reviewRevisionHash: input.authorization.facts.reviewRevisionHash,
    compatibilityKey: input.compatibilityKey,
    providers: [
      {
        providerName: input.reviewerId
          ? `${input.providerName}:${input.reviewerId}`
          : input.providerName,
        providerKind: ReviewExecutionProviderKind.Codex,
        providerVoteIdentityHash: codexLanes[0].providerVoteIdentityHash,
        required: input.reviewerRequired ?? true,
        attemptBudget,
        retryPolicyVersion: input.accountGateway
          ? 'account-gateway-no-replay.v1'
          : CODEX_RETRY_POLICY_VERSION,
      },
    ],
    batches: [
      ...plannedBatches.map((batch, schedulingOrdinal) => ({
        batchId: batch.batchId,
        taskKind: batch.taskKind,
        required: batch.required,
        paths: batch.files.map((file) => file.filename),
        schedulingOrdinal,
      })),
      ...(descriptionEnabled
        ? [
            {
              batchId: createStableReviewBatchId({
                taskKind: ReviewTaskKind.PrDescription,
                members: [],
              }),
              taskKind: ReviewTaskKind.PrDescription,
              required: false,
              paths: [] as readonly string[],
              schedulingOrdinal: plannedBatches.length,
            },
          ]
        : []),
    ],
    eligiblePaths: files.map((file) => file.filename),
    uncoveredPaths,
    excludedPaths: [],
    maxWorkSlots: maxSlots,
    maxAttemptsPerSlot: input.authorization.limits.maxAttemptsPerSlot,
  });
  const byBatchId = new Map(
    plannedBatches.map((batch) => [batch.batchId, batch])
  );
  const assignments = plan.assignments
    .filter(
      (assignment) =>
        assignment.workSlot.taskKind !== ReviewTaskKind.PrDescription
    )
    .map((assignment) => {
      const batch = byBatchId.get(assignment.batchId);
      if (!batch) throw new Error('review_action_v2_planned_batch_missing');
      return Object.freeze({
        workSlot: assignment.workSlot,
        reviewRevisionHash: input.authorization.facts.reviewRevisionHash,
        mergeBaseSha: input.authorization.facts.mergeBaseSha,
        context: batchContext(
          { ...input.pr, body: stripOwnedPrDescriptionBlocks(input.pr.body) },
          batch.files
        ),
        lifecycleTargets: Object.freeze([...batch.lifecycleTargets]),
        liveLifecycleStateHash: input.liveLifecycleStateHash,
      });
    });
  return Object.freeze({
    plan,
    assignments: Object.freeze(assignments),
    uncoveredPaths,
    uncoveredLifecycleTargetIds,
  });
}

export function resolveT0AttemptBudget(
  configuredTotalAttempts: number | undefined,
  protocolMaximum: number,
  accountGateway = false
): number {
  if (!Number.isSafeInteger(protocolMaximum) || protocolMaximum < 1) {
    throw new Error('review_action_v2_attempt_budget_limit_invalid');
  }
  if (accountGateway) return 1;
  return Math.min(
    protocolMaximum,
    getProviderReviewTotalAttempts(configuredTotalAttempts)
  );
}

function batchContext(pr: PRContext, files: readonly FileChange[]): PRContext {
  const recovered = recoverDiffForFiles(pr.diff, files);
  return {
    ...pr,
    files: [...files],
    diff: recovered.diff,
  };
}

function selectCodexProvider(config: ReviewConfig): string {
  const providers = [
    ...config.providers,
    ...(config.synthesisModel ? [config.synthesisModel] : []),
  ];
  const selected = providers.find((provider) => provider.startsWith('codex/'));
  if (!selected || selected.length <= 'codex/'.length) {
    throw new Error('review_action_v2_codex_provider_missing');
  }
  return selected;
}

export function selectDirectOpenRouterProvider(config: ReviewConfig): string {
  return selectDirectProvider(config, 'openrouter-api').providerName;
}

async function applyReviewRuntimeConfig(
  input: ProductionRunnerInput,
  fetchImpl: typeof fetch,
  oidc: GitHubActionsOidcTokenProvider
): Promise<string | undefined> {
  if (input.preparedRoute || input.accountGateway || input.providerApi) {
    return applyAdmittedRuntimeConfig(
      (input.preparedRoute ?? input.accountGateway ?? input.providerApi)!
        .runtimeConfig
    );
  }
  process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE = 'oidc';
  process.env.REVIEWROUTER_API_URL = input.apiUrl;
  process.env.REVIEWROUTER_OIDC_AUDIENCE = input.audience;
  process.env.REVIEWROUTER_STATIC_CONFIG_FALLBACK = 'false';
  const result = await applyControlPlaneRuntimeConfig({
    fetchImpl,
    oidc,
    logger: {
      info: core.info,
      warn: (message) => core.warning(message),
    },
  });
  return result.status === 'applied' ? result.reasoningEffort : undefined;
}

async function withRunnerEnvironment<T>(
  input: ProductionRunnerInput,
  operation: () => Promise<T>
): Promise<T> {
  const previousCwd = process.cwd();
  const previous = new Map<string, string | undefined>();
  const set = (key: string, value: string) => {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  };
  if (input.codexHome !== undefined) set('CODEX_HOME', input.codexHome);
  set('CODEX_HEALTHCHECK_MODE', 'binary');
  set('REVIEW_ROUTER_PROGRESS_COMMENTS', 'never');
  set('GITHUB_REPOSITORY', input.repository);
  set('REVIEWROUTER_HEAD_SHA', input.headSha.toLowerCase());
  if (input.codexBinaryPath) {
    set('REVIEWROUTER_CODEX_BINARY', input.codexBinaryPath);
    if (path.isAbsolute(input.codexBinaryPath)) {
      set(
        'PATH',
        `${path.dirname(input.codexBinaryPath)}${path.delimiter}${process.env.PATH ?? ''}`
      );
    }
  }
  try {
    process.chdir(input.workspacePath);
    return await operation();
  } finally {
    if (process.cwd() !== previousCwd) process.chdir(previousCwd);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function validateInput(
  input: Pick<
    ProductionRunnerInput,
    'repository' | 'scmReadToken' | 'scmReadTokenExpiresAt'
  >,
  externalSource = false
): void {
  if (!externalSource)
    validateScmReadCapability({
      token: input.scmReadToken ?? '',
      expiresAt: input.scmReadTokenExpiresAt ?? '',
    });
  if (
    !(
      externalSource
        ? /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/
        : /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
    ).test(input.repository)
  ) {
    throw new Error('review_action_v2_repository_invalid');
  }
}

function validateAuthorizationInput(
  input: Pick<
    Parameters<CodexOAuthV2ReviewRunnerPort['run']>[0],
    'pullRequestNumber' | 'headSha'
  >,
  authorization: ReviewRunAuthorization
): void {
  if (
    authorization.facts.pullRequestNumber !== input.pullRequestNumber ||
    authorization.facts.headSha !== input.headSha.toLowerCase() ||
    authorization.facts.producerReleaseId !== authorization.producerReleaseId
  ) {
    throw new Error('review_action_v2_authorization_input_mismatch');
  }
}

function sameAuthorizedRevision(
  revision: {
    readonly baseSha: string;
    readonly mergeBaseSha: string;
    readonly headSha: string;
    readonly reviewRevisionHash: string;
  },
  authorization: ReviewRunAuthorization
): boolean {
  return (
    revision.baseSha === authorization.facts.baseSha &&
    revision.mergeBaseSha === authorization.facts.mergeBaseSha &&
    revision.headSha === authorization.facts.headSha &&
    revision.reviewRevisionHash === authorization.facts.reviewRevisionHash
  );
}

async function readCheckedOutHead(
  workspacePath: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const options = {
    cwd: workspacePath,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  };
  const stdout = signal
    ? await runAccountGatewayGit(['rev-parse', 'HEAD'], options, signal, 10_000)
    : (await execFileAsync('git', ['rev-parse', 'HEAD'], options)).stdout;
  const head = stdout.trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(head)) {
    throw new Error('review_action_v2_checked_out_head_invalid');
  }
  return head;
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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Owned gateway Git helpers use the same group-kill/close drain as bootstrap checkout.
function runAccountGatewayGit(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  signal: AbortSignal,
  timeoutMs = 60_000
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      ...options,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let failure: unknown;
    let failed = false;
    const stop = (error: unknown) => {
      if (failed) return;
      failure = error;
      failed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      try {
        if (process.platform !== 'win32' && child.pid)
          process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const cancel = () => stop(signal.reason);
    const timer = setTimeout(
      () => stop(new Error('account_gateway_git_timeout')),
      timeoutMs
    );
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    let stdout = '';
    let bytes = 0;
    const collect = (chunk: Buffer, output: boolean) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > 256 * 1_024)
        stop(new Error('account_gateway_git_output_bound'));
      else if (!failed && output) stdout += chunk.toString();
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, true));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, false));
    child.on('error', (error) => stop(error));
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (failed) reject(failure);
      else if (code !== 0) reject(new Error('account_gateway_git_failed'));
      else resolve(stdout);
    });
  });
}

class CancellableReviewOrchestrationDelay extends SystemReviewOrchestrationDelay {
  override sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    });
  }
}

type ProductionReviewLane = Readonly<{
  dependencies: RunT0ReviewOrchestrationDependencies;
  plan: StableReviewWorkPlan;
  compatibilityKey: string;
  assignments: readonly ProductionWorkAssignmentFacts[];
  uncoveredPaths: readonly string[];
  /** Paths an accepted (partial) OCR run of a slot never finished. */
  unfinishedPaths?: (workSlotId: string) => readonly string[];
  uncoveredLifecycleTargetIds: readonly string[];
  lifecycleVerification?: ProductionLifecycleVerificationPlan;
  cleanup(): Promise<void>;
}>;

/** Retain each engine's existing planner; combine exact lane assignments once. */
function combineProductionReviewLanes(
  lanes: readonly ProductionReviewLane[],
  compatibilityKey: string,
  authorization: ReviewRunAuthorization
): ProductionReviewLane {
  const assignments = lanes.flatMap((lane) => lane.plan.assignments);
  if (assignments.length > authorization.limits.maxWorkSlots)
    throw new Error('review_work_plan_slot_limit_exceeded');
  const manifests = lanes.map(
    (lane) =>
      JSON.parse(lane.plan.assignmentManifestCanonicalJson) as {
        assignments: { workSlotId: string; paths: string[] }[];
        eligiblePaths: string[];
        excludedPaths: string[];
        lifecyclePlan?: unknown;
      }
  );
  const eligiblePaths = [
    ...new Set(manifests.flatMap((manifest) => manifest.eligiblePaths)),
  ].sort();
  const assignedPaths = new Set(
    manifests.flatMap((manifest) =>
      manifest.assignments.flatMap((assignment) => assignment.paths)
    )
  );
  const lifecyclePlan = manifests.find(
    (manifest) => manifest.lifecyclePlan !== undefined
  )?.lifecyclePlan;
  const manifest = createStableReviewAssignmentManifest({
    assignments: manifests.flatMap((manifest) => manifest.assignments),
    eligiblePaths,
    uncoveredPaths: eligiblePaths.filter((path) => !assignedPaths.has(path)),
    excludedPaths: manifests.flatMap((manifest) => manifest.excludedPaths),
    ...(lifecyclePlan !== undefined ? { lifecyclePlan } : {}),
  });
  const workSlots = assignments
    .map((assignment) => assignment.workSlot)
    .sort((left, right) => (left.workSlotId < right.workSlotId ? -1 : 1));
  const workSlotsCanonicalJson = canonicalJson(workSlots);
  const planHash = sha256(
    `rr.review-work-plan.v2\0${canonicalJson({
      assignmentManifestHash: manifest.assignmentManifestHash,
      compatibilityKey,
      reviewRevisionHash: authorization.facts.reviewRevisionHash,
      workSlots,
    })}`
  );
  return {
    ...lanes[0],
    compatibilityKey,
    plan: { ...manifest, workSlotsCanonicalJson, planHash, assignments },
    assignments: lanes.flatMap((lane) => lane.assignments),
    uncoveredPaths: [
      ...new Set(lanes.flatMap((lane) => lane.uncoveredPaths)),
    ].sort(),
    unfinishedPaths: (workSlotId) =>
      lanes.flatMap((lane) => lane.unfinishedPaths?.(workSlotId) ?? []),
    uncoveredLifecycleTargetIds: [
      ...new Set(lanes.flatMap((lane) => lane.uncoveredLifecycleTargetIds)),
    ].sort(),
  };
}

/** Reserve full OCR inventories and a first Codex batch before optional work.
 * Further Codex batches consume complete per-reviewer groups in roster order. */
function planReviewerSlotBudgets(input: {
  runtimes: readonly AccountGatewayReviewerRuntime[];
  authorization: ReviewRunAuthorization;
  pr: PRContext;
  config: ReviewConfig;
  compatibilityKey: string;
  lifecycleStateHash: string;
}): ReadonlyMap<string, ReviewerSlotBudget> {
  const maximum = input.authorization.limits.maxWorkSlots;
  if (input.runtimes.length > maximum)
    throw new Error('review_work_plan_required_group_cannot_fit');
  const counts = input.runtimes.map((runtime) => {
    if (runtime.reviewer.agentProfile.agentKind === 'ocr') return 1;
    const config = ConfigLoader.loadRuntimeEnvironment(
      runtime.runtimeConfig.runtimeEnv,
      { modelTransport: true }
    );
    const authorization: ReviewRunAuthorization = {
      ...input.authorization,
      facts: {
        ...input.authorization.facts,
        providerVoteLanes: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            providerVoteIdentityHash: runtime.reviewer.providerVoteIdentityHash,
          },
        ],
      },
    };
    return planAssignments({
      authorization,
      pr: input.pr,
      config,
      providerName: selectCodexProvider(config),
      compatibilityKey: input.compatibilityKey,
      lifecycleTargets: [],
      liveLifecycleStateHash: input.lifecycleStateHash,
      accountGateway: true,
    }).plan.assignments.length;
  });
  const budgets = input.runtimes.map(() => 1);
  let remaining = maximum - budgets.length;
  for (const required of [true, false]) {
    while (remaining > 0) {
      const nextGroup = input.runtimes
        .map((runtime, index) => ({ runtime, index }))
        .filter(
          ({ runtime, index }) =>
            runtime.reviewer.required === required &&
            budgets[index] < counts[index]
        );
      if (!nextGroup.length || nextGroup.length > remaining) break;
      for (const { index } of nextGroup) {
        budgets[index] += 1;
        remaining -= 1;
      }
    }
  }
  const discoverySlots = [...budgets];
  // Only the captured primary may spend remaining slots on parent companions.
  if (remaining > 0) budgets[0] += remaining;
  return new Map(
    input.runtimes.map((runtime, index) => [
      runtime.reviewer.reviewerId,
      { maxSlots: budgets[index], discoverySlots: discoverySlots[index] },
    ])
  );
}

type ReviewerSlotBudget = Readonly<{
  maxSlots: number;
  discoverySlots: number;
}>;
