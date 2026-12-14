import { isAbsolute } from 'node:path';
import { ReviewActionV2Client } from '../control-plane/review-action-v2-client';
import { parseAdmittedRuntimeConfig } from '../control-plane/runtime-config';
import {
  parseReviewReviewerPlan,
  reviewerPlanContract,
} from '../control-plane/generated/review-action-v2/review-reviewer-plan';
import type { ReviewRunAuthorizeResult } from '../control-plane/generated/review-action-v2/review-action-v2';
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
    input.workflowSchemaVersion < 1
  )
    throw new Error('gitlab_review_runtime_input_invalid');
  input.signal.throwIfAborted();
  const config = parseAdmittedRuntimeConfig(input.runtimeConfig);
  const planJson = config.runtimeEnv[reviewerPlanContract.runtimeEnvKey];
  if (!planJson)
    throw new Error('gitlab_review_runtime_reviewer_plan_required');
  const reviewerPlan = parseReviewReviewerPlan(planJson);
  const client = new ReviewActionV2Client({
    apiUrl: input.apiUrl,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  const controlPlane =
    ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
      client,
      input.receipt
    );
  const authorization = controlPlane.currentAuthorization();
  if (
    authorization.facts.providerVoteLanes.length !==
      reviewerPlan.reviewers.length ||
    reviewerPlan.reviewers.some(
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
  try {
    const reviewers = [];
    for (const reviewer of reviewerPlan.reviewers) {
      input.signal.throwIfAborted();
      reviewers.push(
        await prepareAccountGatewayReviewerSession({
          apiUrl: input.apiUrl,
          authorization: () =>
            controlPlane.currentAuthorization().authorizationToken,
          runtimeConfig: config,
          reviewer,
          signal: input.signal,
          registerCleanup: (cleanup) => cleanups.push(cleanup),
          registerTransport: (transport) => transports.push(transport),
        })
      );
    }
    const primary = reviewers.find(
      (reviewer) =>
        reviewer.reviewer.reviewerId === reviewerPlan.primaryReviewerId
    );
    if (!primary) throw new Error('account_gateway_primary_reviewer_missing');
    const result = await new ProductionT0ReviewRunner(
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
        reviewerPlan,
        reviewers,
      },
    });
    reason =
      result.outcome === CodexOAuthV2ReviewOutcome.Completed
        ? 'completed'
        : result.outcome === CodexOAuthV2ReviewOutcome.Cancelled ||
            result.outcome === CodexOAuthV2ReviewOutcome.Superseded
          ? 'cancelled'
          : 'failed';
    return result;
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
    if (
      !failed &&
      (closed.some(
        (item) => item.status === 'rejected' || item.value.httpStatus !== 200
      ) ||
        cleaned.some((item) => item.status === 'rejected'))
    )
      throw new Error('gitlab_review_runtime_cleanup_unconfirmed');
  }
}
