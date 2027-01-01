import {
  parseRelatedTargetModelDispatchMap,
  RELATED_TARGET_MODEL_DISPATCH_MAP_ENV,
} from './related-target-model-dispatch';
import { RELATED_TARGET_REQUIRED_ENV } from '../review-orchestration/infrastructure/related-target-requirement';
import { isAbsolute } from 'node:path';
import { ReviewActionV2Client } from '../control-plane/review-action-v2-client';
import { parseAdmittedRuntimeConfig } from '../control-plane/runtime-config';
import {
  parseReviewReviewerPlan,
  reviewerPlanContract,
  type ReviewReviewerPlanReviewerV1,
} from '../control-plane/generated/review-action-v2/review-reviewer-plan';
import { readApprovedReviewAgent } from '../control-plane/approved-review-agent';
import type { ReviewRunAuthorizeResult } from '../control-plane/generated/review-action-v2/review-action-v2';
import { reviewModelDispatchContract } from '../control-plane/generated/review-action-v2/review-model-dispatch-contract';
import { PreparedModelDispatch } from '../review-orchestration/infrastructure/prepared-model-dispatch';
import type { ReviewOidcTokenPort } from '../review-orchestration/application';
import { ReviewActionV2ControlPlaneAdapter } from '../review-orchestration/infrastructure/review-action-v2-control-plane-adapter';
import { createServerBackedGitLabReviewSourceFactory } from '../review-orchestration/infrastructure/gitlab-production-review-source';
import { ProductionT0ReviewRunner } from '../review-orchestration/infrastructure/production-t0-review-runner';
import {
  AccountGatewayModelTransport,
  type GatewayCloseReason,
} from '../review-orchestration/infrastructure/account-gateway-model-transport';
import { prepareAccountGatewayReviewerSession } from './account-gateway-reviewer-session';
import { CodexOAuthV2ReviewOutcome } from './runtime';

/** Trusted parent entry point after GitLab job admission and safe checkout. */
export async function runGitLabAccountGatewayRuntime(input: {
  readonly apiUrl: string;
  readonly audience: string;
  readonly repository: string;
  readonly workspacePath: string;
  readonly workflowSchemaVersion: number;
  readonly receipt: ReviewRunAuthorizeResult;
  readonly runtimeConfig: unknown;
  readonly oidc: ReviewOidcTokenPort;
  readonly renewAuthorization: NonNullable<
    Parameters<
      typeof ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt
    >[2]
  >;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}) {
  // The job launcher must capture and clear CI credentials before loading the
  // review engine; only the scoped run capability remains in this process.
  if (
    [
      'CI_JOB_TOKEN',
      'REVIEWROUTER_ID_TOKEN',
      'CI_REPOSITORY_URL',
      'CI_REGISTRY_PASSWORD',
      'CI_DEPLOY_PASSWORD',
      'CI_JOB_JWT',
      'CI_JOB_JWT_V2',
      'REVIEWROUTER_GITLAB_TOKEN',
      'REVIEWROUTER_GITLAB_CREDENTIAL_KEY',
      'GITLAB_TOKEN',
      'GITLAB_ACCESS_TOKEN',
      'CODEX_AUTH_JSON',
      'CODEX_CONFIG_TOML',
      'OPENAI_API_KEY',
    ].some((key) => process.env[key])
  )
    throw new Error('gitlab_review_runtime_secret_environment');
  if (
    !isAbsolute(input.workspacePath) ||
    !Number.isSafeInteger(input.workflowSchemaVersion) ||
    input.workflowSchemaVersion < 1 ||
    typeof input.renewAuthorization !== 'function' ||
    typeof input.oidc?.getToken !== 'function'
  )
    throw new Error('gitlab_review_runtime_input_invalid');
  input.signal.throwIfAborted();
  const config = parseAdmittedRuntimeConfig(input.runtimeConfig);
  const planJson = config.runtimeEnv[reviewerPlanContract.runtimeEnvKey];
  const reviewerPlan = planJson ? parseReviewReviewerPlan(planJson) : undefined;
  const client = new ReviewActionV2Client({
    apiUrl: input.apiUrl,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  const controlPlane =
    ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
      client,
      input.receipt,
      input.renewAuthorization
    );
  const authorization = controlPlane.currentAuthorization();
  const legacyReviewer = reviewerPlan
    ? undefined
    : buildLegacyReviewer(
        config.runtimeEnv,
        authorization.facts.providerVoteLanes
      );
  const selectedReviewers = reviewerPlan?.reviewers ?? [legacyReviewer!];
  const relatedRequired = config.runtimeEnv[RELATED_TARGET_REQUIRED_ENV];
  if (relatedRequired !== undefined && relatedRequired !== '1')
    throw new Error('review_related_context_requirement_invalid');
  if (relatedRequired === '1' && !reviewerPlan)
    throw new Error('review_related_model_dispatch_plan_required');
  const dispatchMapJson =
    config.runtimeEnv[RELATED_TARGET_MODEL_DISPATCH_MAP_ENV];
  if (dispatchMapJson !== undefined && !reviewerPlan)
    throw new Error('review_related_model_dispatch_plan_required');
  const relatedDispatchMap =
    relatedRequired === '1' || dispatchMapJson !== undefined
      ? parseRelatedTargetModelDispatchMap({
          raw: dispatchMapJson,
          reviewers: selectedReviewers,
        })
      : undefined;
  if (
    authorization.facts.providerVoteLanes.length !== selectedReviewers.length ||
    selectedReviewers.some(
      (reviewer) =>
        !authorization.facts.providerVoteLanes.some(
          (lane) =>
            lane.providerVoteIdentityHash ===
              reviewer.providerVoteIdentityHash &&
            lane.providerKind ===
              (reviewer.agentProfile.agentKind === 'ocr' ? 'ocr' : 'codex')
        )
    )
  )
    throw new Error('account_gateway_reviewer_plan_authority_mismatch');
  const source = createServerBackedGitLabReviewSourceFactory({
    apiUrl: input.apiUrl,
    oidc: input.oidc,
    currentAuthorization: () => controlPlane.currentAuthorization(),
    signal: input.signal,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  const cleanups: Array<() => Promise<void>> = [];
  const transports: AccountGatewayModelTransport[] = [];
  const parentTransport = new AccountGatewayModelTransport(
    input.apiUrl,
    () => controlPlane.currentAuthorization().authorizationToken
  );
  let reason: GatewayCloseReason = 'failed';
  let failed = false;
  let cleanupUnconfirmed = false;
  let result: Awaited<ReturnType<ProductionT0ReviewRunner['runWithSource']>>;
  try {
    const reviewers = [];
    for (const reviewer of selectedReviewers) {
      input.signal.throwIfAborted();
      const selectedDispatch = relatedDispatchMap?.get(reviewer.reviewerId);
      if (relatedDispatchMap && !selectedDispatch)
        throw new Error('review_related_model_dispatch_invalid');
      const laneConfig = selectedDispatch
        ? Object.freeze({
            ...config,
            runtimeEnv: Object.freeze({
              ...config.runtimeEnv,
              [reviewModelDispatchContract.capabilityRuntimeEnvKey]:
                JSON.stringify(selectedDispatch),
            }),
          })
        : config;
      reviewers.push(
        await prepareAccountGatewayReviewerSession({
          apiUrl: input.apiUrl,
          authorization: () =>
            controlPlane.currentAuthorization().authorizationToken,
          runtimeConfig: laneConfig,
          reviewer,
          preinstalledCodexBinaryPath:
            '/usr/local/lib/reviewrouter-managed-codex',
          ...(!reviewerPlan ? { legacy: true } : {}),
          ...(selectedDispatch ||
          (!reviewerPlan &&
            config.runtimeEnv[
              reviewModelDispatchContract.capabilityRuntimeEnvKey
            ])
            ? {
                configureTransport: (transport: AccountGatewayModelTransport) =>
                  transport.setModelDispatch(
                    new PreparedModelDispatch({
                      apiUrl: input.apiUrl,
                      capability:
                        selectedDispatch ??
                        JSON.parse(
                          config.runtimeEnv[
                            reviewModelDispatchContract.capabilityRuntimeEnvKey
                          ]!
                        ),
                      authorization: () => controlPlane.currentAuthorization(),
                      ...(input.fetchImpl
                        ? { fetchImpl: input.fetchImpl }
                        : {}),
                    })
                  ),
              }
            : {}),
          signal: input.signal,
          registerCleanup: (cleanup) => cleanups.push(cleanup),
          registerTransport: (transport) => transports.push(transport),
        })
      );
    }
    const primary = reviewerPlan
      ? reviewers.find(
          (reviewer) =>
            reviewer.reviewer.reviewerId === reviewerPlan.primaryReviewerId
        )
      : reviewers[0];
    if (!primary) throw new Error('account_gateway_primary_reviewer_missing');
    if (!reviewerPlan && primary.bootstrapFailure)
      throw new Error('account_gateway_legacy_reviewer_unavailable');
    result = await new ProductionT0ReviewRunner(
      input.fetchImpl,
      undefined,
      source
    ).runWithSource({
      apiUrl: input.apiUrl,
      audience: input.audience,
      repository: input.repository,
      workflowSchemaVersion: input.workflowSchemaVersion,
      pullRequestNumber: authorization.facts.pullRequestNumber,
      headSha: authorization.facts.headSha,
      workspacePath: input.workspacePath,
      ...(primary.codexHome ? { codexHome: primary.codexHome } : {}),
      ...(primary.codexBinaryPath
        ? { codexBinaryPath: primary.codexBinaryPath }
        : {}),
      ...(primary.ocr ? { ocr: primary.ocr } : {}),
      accountGateway: {
        runtimeConfig: config,
        controlPlane,
        modelTransport: primary.modelTransport,
        signal: input.signal,
        ...(reviewerPlan ? { reviewerPlan, reviewers } : {}),
      },
    });
    reason =
      result.outcome === CodexOAuthV2ReviewOutcome.Completed
        ? 'completed'
        : result.outcome === CodexOAuthV2ReviewOutcome.Cancelled ||
            result.outcome === CodexOAuthV2ReviewOutcome.Superseded
          ? 'cancelled'
          : 'failed';
  } catch (error) {
    failed = true;
    if (input.signal.aborted) reason = 'cancelled';
    throw error;
  } finally {
    for (const transport of transports) transport.cancelInference();
    parentTransport.cancelInference();
    const closed = await Promise.allSettled([parentTransport.close(reason)]);
    const cleaned = await Promise.allSettled(
      cleanups.map((cleanup) => cleanup())
    );
    cleanupUnconfirmed =
      !failed &&
      (closed.some(
        (item) => item.status === 'rejected' || item.value.httpStatus !== 200
      ) ||
        cleaned.some((item) => item.status === 'rejected'));
  }
  if (cleanupUnconfirmed)
    throw new Error('gitlab_review_runtime_cleanup_unconfirmed');
  return result;
}

/** Legacy single-reviewer snapshots use the same captured profile without a selector header. */
function buildLegacyReviewer(
  env: Readonly<Record<string, string>>,
  lanes: readonly {
    readonly providerKind: string;
    readonly providerVoteIdentityHash: string;
  }[]
): ReviewReviewerPlanReviewerV1 {
  const json = env.REVIEW_ROUTER_AGENT_PROFILE_JSON;
  const digest = env.REVIEW_ROUTER_AGENT_PROFILE_DIGEST;
  const model = env.CODEX_MODEL;
  if (!json || !digest || !model || lanes.length !== 1)
    throw new Error('gitlab_review_runtime_reviewer_plan_invalid');
  const agentProfile = readApprovedReviewAgent(json, digest);
  if (agentProfile.agentKind !== 'codex' && agentProfile.agentKind !== 'ocr')
    throw new Error('review_action_v2_reviewer_engine_unsupported');
  return {
    reviewerId: 'legacy',
    providerIndex: 0,
    providerVoteIdentityHash: lanes[0]!.providerVoteIdentityHash,
    required: true,
    transport: 'account_gateway',
    requestedModel: model,
    ...(env.CODEX_REASONING_EFFORT
      ? {
          reasoningEffort: env.CODEX_REASONING_EFFORT as NonNullable<
            ReviewReviewerPlanReviewerV1['reasoningEffort']
          >,
        }
      : {}),
    agenticContext: env.CODEX_AGENTIC_CONTEXT === 'true',
    fastMode: env.CODEX_FAST_MODE === 'true',
    agentProfile,
    agentProfileDigest: digest,
    concurrencyGroupId: 'legacy',
    investigationGrant: null,
  };
}
