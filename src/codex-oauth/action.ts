import {
  confirmedProviderFailure,
  providerFailureMessage,
} from '../review-execution/domain/provider-failure';
import {
  confirmedProviderQuota,
  providerQuotaMessage,
} from '../review-execution/domain/provider-quota';
import { MODEL_DISPATCH_CLAIM_DENIAL_CODES } from '../review-orchestration/infrastructure/prepared-model-dispatch';
import * as fs from 'fs';
import {
  ReviewSkillsMaterializationError,
  renderReviewSkillsDiagnosticText,
} from '../review-skills/review-skills-error';
import { runProviderApiRuntime } from './provider-api-runtime';
import {
  createPreparedCodexSubscriptionReviewRunner,
  runPreparedSubscriptionRuntime,
} from './subscription-model-runtime';
import {
  providerApiCheckoutCompanionContract,
  isProviderApiAuthMode,
} from '../control-plane/generated/review-action-v2/companion-contracts';
import {
  ACCOUNT_GATEWAY_ACTION_MODE,
  runAccountGatewayRuntime,
} from './account-gateway-runtime';
import * as path from 'path';
import * as core from '../actions/core';
import { ReviewOrchestrator } from '../core/orchestrator';
import { ConfigLoader } from '../config/loader';
import { createComponents } from '../setup';
import { GitHubClient } from '../github/client';
import { CommentPoster } from '../github/comment-poster';
import { PullRequestLoader } from '../github/pr-loader';
import { formatBlockingFindingFailure } from '../output/severity-gate';
import { applyControlPlaneRuntimeConfig } from '../control-plane/runtime-config';
import { CodexOAuthControlPlaneClient, FetchLike } from './control-plane';
import { refreshCodexAuthWithOfficialCli } from './codex-bootstrap';
import { prepareCodexCliBeforeAuthRead } from './codex-cli';
import { bundledReviewAgentForTransport } from '../control-plane/approved-review-agent';
import {
  applyCodexRotatingProviderSecretInputs,
  clearCodexRotatingOidcRequestEnv,
  clearCodexRotatingProviderSecretEnv,
  clearCodexRotatingProcessAuthEnv,
  hasCodexRotatingAuthInput,
  readCodexRotatingProviderSecretInputs,
  type CodexRotatingProviderSecretInputs,
} from './auth-input';
import { fetchGitHubRepositoryPublicKey } from './github-secrets';
import { GitHubActionsOidcTokenProvider } from './github-actions-oidc';
import {
  CodexOAuthReviewRuntimeMode,
  runCodexOAuthRotatingRuntime,
  CodexOAuthV2CancellationReason,
  CodexOAuthV2MergeGateFailureCode,
  CodexOAuthV2ReviewOutcome,
  CodexOAuthV2TerminalReason,
  type CodexOAuthReviewResult,
  type CodexOAuthV2ReviewResult,
  type CodexOAuthV2ReviewRunnerPort,
} from './runtime';
import { MergeGateConclusion } from '../review-projection/domain';
import {
  createDefaultCodexOAuthTerminalOutcomeReporter,
  CodexOAuthTerminalOutcomeKind,
  safeTerminalOutcomeError,
  type CodexOAuthTerminalOutcomeClearRequest,
  type CodexOAuthTerminalOutcomeCommitStatus,
  type CodexOAuthTerminalOutcomeDedupeKey,
  type CodexOAuthTerminalOutcomeReporterPort,
  type CodexOAuthTerminalOutcomeReport,
} from './terminal-outcome-publication';
export type {
  CodexOAuthTerminalOutcomeClearRequest,
  CodexOAuthTerminalOutcomeCommitStatus,
  CodexOAuthTerminalOutcomeDedupeKey,
  CodexOAuthTerminalOutcomeReporterPort,
  CodexOAuthTerminalOutcomeReport,
} from './terminal-outcome-publication';
import {
  createIsolatedCheckoutWorkspace,
  safeCheckoutRepository,
} from './safe-checkout';
import { buildReviewSummaryMetadata } from '../github/summary-metadata';
import {
  resolveReviewActionV2Activation,
  ReviewActionV2RuntimeMode,
  type ReviewActionV2Activation,
} from '../control-plane/review-action-v2-contract';
import { createProductionT0ReviewRunner } from '../review-orchestration/infrastructure/production-t0-review-runner';
import {
  ReviewActionV2ClientError,
  ReviewActionV2ClientFailureCode,
} from '../control-plane/review-action-v2-client';
import {
  ReviewActionV2OperationId,
  ReviewActionV2ProtocolErrorCode,
} from '../control-plane/generated/review-action-v2/review-action-v2';
import { ReviewPublicationUnavailableFact } from '../review-orchestration/application';
import {
  createCiReviewProgressPublisher,
  CiOrchestrationProgressReporter,
} from './ci-review-progress';

export const CODEX_OAUTH_ROTATING_MODE = 'codex-oauth-rotating';
const SETUP_PULL_REQUEST_BRANCH = 'reviewrouter/setup';
const SETUP_PREVIEW_MISSING_AUTH_SKIP_REASON =
  'setup_pr_waiting_for_codex_auth';

export function shouldEnterCodexOAuthRotatingAction(input: {
  requestedMode: string | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return (
    input.requestedMode === ACCOUNT_GATEWAY_ACTION_MODE ||
    (input.requestedMode === CODEX_OAUTH_ROTATING_MODE &&
      (input.env ?? process.env).REVIEWROUTER_RUNTIME_CONFIG_MODE !== 'static')
  );
}

export async function runCodexOAuthRotatingAction(
  options: {
    fetchImpl?: FetchLike;
    reviewActionV2Activation?: ReviewActionV2Activation;
    v2ReviewRunner?: CodexOAuthV2ReviewRunnerPort;
    terminalOutcomeReporter?: CodexOAuthTerminalOutcomeReporterPort;
  } = {}
): Promise<void> {
  if (isAccountGatewayActionSelected()) {
    await runAccountGatewayAction(options);
    return;
  }
  const inputs = readCodexOAuthActionInputs();
  const reviewActionV2Activation =
    options.reviewActionV2Activation ??
    resolveReviewActionV2Activation({ env: process.env });
  clearCodexRotatingProviderSecretEnv();
  if (
    shouldSkipCodexOAuthSetupPreviewWithoutAuth({
      eventName: inputs.eventName,
      headRef: inputs.headRef,
    })
  ) {
    clearCodexRotatingProcessAuthEnv();
    core.setOutput('reviewrouter_state', 'skipped');
    core.setOutput(
      'reviewrouter_skipped_reason',
      SETUP_PREVIEW_MISSING_AUTH_SKIP_REASON
    );
    core.info(
      'Skipping ReviewRouter Codex OAuth setup PR preview until REVIEWROUTER_CODEX_AUTH_JSON is configured after merge.'
    );
    return;
  }
  const controlPlane = new CodexOAuthControlPlaneClient({
    apiUrl: inputs.apiUrl,
    fetchImpl: options.fetchImpl,
  });
  const terminalOutcomeOidcEnv = snapshotCodexOAuthTerminalOutcomeOidcEnv();
  const runController = new AbortController();
  const cancelRun = () =>
    runController.abort(new Error('codex_oauth_cancelled'));
  const sharedRuntimePorts = {
    oidc: new GitHubActionsOidcTokenProvider({
      fetchImpl: options.fetchImpl,
    }),
    controlPlane: {
      prelease: (input: Parameters<typeof controlPlane.prelease>[0]) =>
        controlPlane.prelease(input),
      finalize: (input: Parameters<typeof controlPlane.finalize>[0]) =>
        controlPlane.finalize(input),
      writebackPreflight: (
        input: Parameters<typeof controlPlane.writebackPreflight>[0]
      ) => controlPlane.writebackPreflight(input),
      writeback: (input: Parameters<typeof controlPlane.writeback>[0]) =>
        controlPlane.writeback(input),
      checkoutToken: (
        input: Parameters<typeof controlPlane.checkoutToken>[0]
      ) => controlPlane.checkoutToken(input),
    },
    githubSecrets: {
      fetchPublicKey: (input: { owner: string; repo: string; token: string }) =>
        fetchGitHubRepositoryPublicKey({
          ...input,
          fetchImpl: options.fetchImpl,
        }),
    },
    codex: {
      prepareCli: () =>
        prepareCodexCliBeforeAuthRead({
          signal: runController.signal,
          ...(reviewActionV2Activation.mode === ReviewActionV2RuntimeMode.T0
            ? { approvedAgent: bundledReviewAgentForTransport('provider_api') }
            : {}),
          logger: {
            info: core.info,
            warn: (message) => core.warning(message),
          },
        }),
      refreshAuth: (input: {
        authJsonBytes: string;
        codexBinaryPath?: string;
        signal?: AbortSignal;
        requiredValidUntil?: number;
      }) =>
        refreshCodexAuthWithOfficialCli({
          authJsonBytes: input.authJsonBytes,
          codexBinaryPath: input.codexBinaryPath,
          signal: input.signal,
          requiredValidUntil: input.requiredValidUntil,
          logger: {
            info: core.info,
            warn: (message) => core.warning(message),
          },
        }),
    },
    checkout: {
      checkoutExactHead: safeCheckoutRepository,
    },
    lifecycle: {
      clearOidcEnv: () => clearCodexRotatingOidcRequestEnv(),
      clearProcessAuthEnv: () => clearCodexRotatingProcessAuthEnv(),
    },
  };
  const terminalOutcomeReporter =
    options.terminalOutcomeReporter ??
    createDefaultCodexOAuthTerminalOutcomeReporter({
      context: {
        repository: inputs.repository,
        pullRequestNumber: inputs.pullRequestNumber,
        headSha: inputs.headSha,
      },
      audience: inputs.audience,
      controlPlane,
      oidc: new GitHubActionsOidcTokenProvider({
        env: terminalOutcomeOidcEnv,
        fetchImpl: options.fetchImpl,
      }),
    });
  let t0WorkspacePath: string | null = null;
  const ciProgress =
    reviewActionV2Activation.mode === ReviewActionV2RuntimeMode.T0
      ? createCiReviewProgressPublisher({
          repository: inputs.repository,
          pullRequestNumber: inputs.pullRequestNumber,
        })
      : null;
  const ciProgressReporter = ciProgress
    ? new CiOrchestrationProgressReporter(ciProgress)
    : null;
  try {
    if (reviewActionV2Activation.mode === ReviewActionV2RuntimeMode.T0) {
      process.on('SIGINT', cancelRun);
      process.on('SIGTERM', cancelRun);
      t0WorkspacePath = await createIsolatedCheckoutWorkspace({
        runnerTempPath: process.env.RUNNER_TEMP,
        githubWorkspacePath: inputs.workspacePath,
      });
      runController.signal.throwIfAborted();
    }
    const runtime =
      reviewActionV2Activation.mode === ReviewActionV2RuntimeMode.T0
        ? await runCodexOAuthRotatingRuntime(
            {
              ...inputs,
              workspacePath: t0WorkspacePath!,
              reviewMode: CodexOAuthReviewRuntimeMode.ServerPublishedV2,
              signal: runController.signal,
            },
            {
              ...sharedRuntimePorts,
              v2Review: createPreparedCodexSubscriptionReviewRunner({
                signal: runController.signal,
                fetchImpl: options.fetchImpl,
                review:
                  options.v2ReviewRunner ??
                  createProductionT0ReviewRunner({
                    fetchImpl: options.fetchImpl,
                    ...(ciProgressReporter
                      ? {
                          progress: ciProgressReporter,
                        }
                      : {}),
                  }),
              }),
            }
          )
        : await runCodexOAuthRotatingRuntime(inputs, {
            ...sharedRuntimePorts,
            controlPlane: {
              ...sharedRuntimePorts.controlPlane,
              commentToken: (
                input: Parameters<typeof controlPlane.commentToken>[0]
              ) => controlPlane.commentToken(input),
            },
            review: {
              run: (input) =>
                runReviewComputation({
                  apiUrl: inputs.apiUrl,
                  audience: inputs.audience,
                  checkoutToken: input.checkoutToken,
                  codexHome: input.codexHome,
                  codexBinaryPath: input.codexBinaryPath,
                  fetchImpl: options.fetchImpl,
                  providerSecrets: readCodexRotatingProviderSecretInputs(),
                }),
            },
            comments: {
              post: (input) =>
                postReviewAfterAuthClear({
                  commentToken: input.commentToken,
                  review: input.review,
                }),
            },
          });

    core.setOutput('reviewrouter_state', runtime.status);
    if (runtime.status === 'skipped') {
      core.setOutput('reviewrouter_skipped_reason', runtime.reason);
      const report = buildSkippedTerminalOutcomeReport(inputs, runtime);
      appendTerminalOutcomeStepSummary(report);
      await publishTerminalOutcomeReportSafely(terminalOutcomeReporter, report);
      if (runtime.reason === 'max_changed_lines_exceeded') {
        core.info(
          `ReviewRouter skipped PR #${inputs.pullRequestNumber}: ${runtime.changedLines} changed lines exceed the configured maximum of ${runtime.maxChangedLines}.`
        );
        core.setFailed(
          'Codex OAuth rotating review skipped: max_changed_lines_exceeded'
        );
        return;
      }
      const message =
        runtime.reason === 'stale_queued_secret'
          ? 'Codex OAuth rotating review did not run because this workflow restored an older queued secret generation. Re-run the latest workflow after reconnecting Codex if needed.'
          : `Codex OAuth rotating review skipped: ${runtime.reason}`;
      core.setFailed(message);
      return;
    }
    if ('v2Review' in runtime) {
      await finishV2ActionReview(
        inputs,
        runtime.v2Review,
        terminalOutcomeReporter,
        ciProgressReporter
      );
      return;
    }
    if (runtime.review.blockingFailure) {
      core.setFailed(runtime.review.blockingFailure);
    }
  } catch (error) {
    if (reviewActionV2Activation.mode !== ReviewActionV2RuntimeMode.T0) {
      throw error;
    }
    await ciProgressReporter?.finish('failed');
    core.setOutput('reviewrouter_state', 'failed');
    core.setOutput('reviewrouter_v2_outcome', CodexOAuthV2ReviewOutcome.Failed);
    const failure = classifyV2ActionFailure(error);
    const report = failure.report(inputs);
    appendTerminalOutcomeStepSummary(report);
    await publishTerminalOutcomeReportSafely(terminalOutcomeReporter, report);
    core.setFailed(failure.code);
  } finally {
    process.removeListener('SIGINT', cancelRun);
    process.removeListener('SIGTERM', cancelRun);
    if (t0WorkspacePath) {
      fs.rmSync(t0WorkspacePath, { recursive: true, force: true });
    }
  }
}

export async function runProviderApiAction(
  activation: ReviewActionV2Activation
): Promise<void> {
  const providerApiAuthMode = readInput('provider-api-auth-mode');
  if (
    activation.mode !== ReviewActionV2RuntimeMode.T0 ||
    process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE !== 'oidc' ||
    process.env.REVIEWROUTER_STATIC_CONFIG_FALLBACK !== 'false' ||
    !isProviderApiAuthMode(providerApiAuthMode) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/.test(
      process.env.REVIEW_REQUEST_ID ?? ''
    )
  ) {
    throw new Error('provider_api_requires_authorized_t0');
  }
  const inputs = readReviewActionContext();
  await runModelRouteAction(inputs, (ports) =>
    runProviderApiRuntime(
      {
        ...inputs,
        workflowSchemaVersion:
          providerApiCheckoutCompanionContract.workflowSchemaVersion,
        providerApiAuthMode,
      },
      ports
    )
  );
}

export async function runPreparedSubscriptionAction(
  activation: ReviewActionV2Activation
): Promise<void> {
  if (
    activation.mode !== ReviewActionV2RuntimeMode.T0 ||
    process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE !== 'oidc' ||
    process.env.REVIEWROUTER_STATIC_CONFIG_FALLBACK !== 'false' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/.test(
      process.env.REVIEW_REQUEST_ID ?? ''
    )
  )
    throw new Error('prepared_subscription_requires_authorized_t0');
  const inputs = readReviewActionContext();
  await runModelRouteAction(inputs, (ports) =>
    runPreparedSubscriptionRuntime(
      {
        ...inputs,
        workflowSchemaVersion: 2,
      },
      ports
    )
  );
}

async function runModelRouteAction(
  inputs: ReturnType<typeof readReviewActionContext>,
  runRuntime: (
    ports: Readonly<{
      review: CodexOAuthV2ReviewRunnerPort;
      terminalReview(
        result: CodexOAuthV2ReviewResult,
        signal: AbortSignal
      ): Promise<void>;
    }>
  ) => Promise<void>
): Promise<void> {
  const publisher = createCiReviewProgressPublisher({
    repository: inputs.repository,
    pullRequestNumber: inputs.pullRequestNumber,
    commentEligible: false,
  });
  const progress = publisher
    ? new CiOrchestrationProgressReporter(publisher)
    : null;
  try {
    await runRuntime({
      review: createProductionT0ReviewRunner({
        ...(progress ? { progress } : {}),
      }),
      terminalReview: (review, signal) =>
        finishAccountGatewayActionReview(inputs, review, progress, signal),
    });
    core.setOutput('reviewrouter_state', 'completed');
  } catch (error) {
    await progress?.finish('failed');
    core.setOutput('reviewrouter_state', 'failed');
    throw error;
  }
}

function isAccountGatewayActionSelected(): boolean {
  return (
    (core.getInput('mode') ||
      process.env.REVIEW_ROUTER_MODE ||
      core.getInput('REVIEW_ROUTER_MODE')) === ACCOUNT_GATEWAY_ACTION_MODE
  );
}

export async function runAccountGatewayAction(
  options: Parameters<typeof runAccountGatewayActionInternal>[0] = {}
): Promise<void> {
  try {
    await runAccountGatewayActionInternal(options);
  } finally {
    try {
      clearCodexRotatingOidcRequestEnv();
    } finally {
      clearCodexRotatingProcessAuthEnv();
    }
  }
}

async function runAccountGatewayActionInternal(
  options: {
    fetchImpl?: FetchLike;
    reviewActionV2Activation?: ReviewActionV2Activation;
    v2ReviewRunner?: CodexOAuthV2ReviewRunnerPort;
    terminalOutcomeReporter?: CodexOAuthTerminalOutcomeReporterPort;
  } = {}
): Promise<void> {
  const activation =
    options.reviewActionV2Activation ??
    resolveReviewActionV2Activation({ env: process.env });
  if (
    activation.mode !== ReviewActionV2RuntimeMode.T0 ||
    process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE === 'static'
  ) {
    throw new Error('account_gateway_requires_authorized_t0');
  }
  clearCodexRotatingProviderSecretEnv();
  clearCodexRotatingProcessAuthEnv();
  const inputs = readCodexOAuthActionInputs();
  const createProgressPublisher = (signal: AbortSignal) =>
    createCiReviewProgressPublisher({
      repository: inputs.repository,
      pullRequestNumber: inputs.pullRequestNumber,
      requestOptions: { signal, timeoutMs: 10_000 },
      commentEligible: false,
    });
  let ciProgressReporter: CiOrchestrationProgressReporter | undefined;
  await runAccountGatewayRuntime(inputs, {
    fetchImpl: options.fetchImpl,
    review: {
      run: (input) => {
        const signal = input.accountGateway?.signal;
        const publisher = signal && createProgressPublisher(signal);
        if (publisher)
          ciProgressReporter = new CiOrchestrationProgressReporter(publisher);
        return (
          options.v2ReviewRunner ??
          createProductionT0ReviewRunner({
            fetchImpl: options.fetchImpl,
            progress: ciProgressReporter,
          })
        ).run(input);
      },
    },
    terminalReview: async (review, signal) => {
      signal.throwIfAborted();
      if (options.terminalOutcomeReporter) {
        await finishV2ActionReview(
          inputs,
          review,
          options.terminalOutcomeReporter,
          ciProgressReporter ?? null,
          signal
        );
      } else {
        await finishAccountGatewayActionReview(
          inputs,
          review,
          ciProgressReporter ?? null,
          signal
        );
      }
      signal.throwIfAborted();
      core.setOutput('reviewrouter_state', 'completed');
    },
    terminalFailure: async (error, { authorized }) => {
      const cancelled =
        error instanceof Error && error.message === 'account_gateway_cancelled';
      // Reporting retains its own deadline after normal work is cancelled.
      const reportingSignal = AbortSignal.timeout(10_000);
      const reportingPublisher = createProgressPublisher(reportingSignal);
      await ciProgressReporter?.finish(
        cancelled ? 'cancelled' : 'failed',
        reportingPublisher ?? undefined
      );
      core.setOutput('reviewrouter_state', cancelled ? 'cancelled' : 'failed');
      core.setOutput(
        'reviewrouter_v2_outcome',
        CodexOAuthV2ReviewOutcome.Failed
      );
      const failure = classifyV2ActionFailure(error);
      const report = failure.report(inputs);
      appendTerminalOutcomeStepSummary(report);
      if (authorized && options.terminalOutcomeReporter) {
        await publishTerminalOutcomeReportSafely(
          options.terminalOutcomeReporter,
          report
        );
      }
      core.setFailed(failure.code);
    },
    observeRelay: (fact) => {
      if (!fact) return;
      // GITHUB_STEP_SUMMARY is not available through Actions log readback.
      // Emit only the closed protocol vocabulary, never IDs or upstream text.
      const code = new Set<string>([
        ...MODEL_DISPATCH_CLAIM_DENIAL_CODES,
        'invalid_input',
        'transport',
        'invalid_response',
        'cancelled',
        'safe_error',
        'provider_quota_exhausted',
        'invalid_request',
        'unauthenticated',
        'forbidden',
        'not_found',
        'conflict',
        'admission_limited',
        'upstream_failure',
        'internal_error',
        'relay_unknown',
        'gateway_error',
        'pending',
        'authorization_denied',
        'gateway_unavailable',
        'relay_saturated',
        'close_pending',
        'same_operation_recovery_required',
        'preparation_denied',
        'output_truncated',
      ]).has(fact.code)
        ? fact.code
        : 'unclassified';
      const effect = new Set([
        'not_dispatched',
        'dispatch_started',
        'response_started',
        'completed',
        'effect_unknown',
        'rejected_before_dispatch',
      ]).has(fact.effect)
        ? fact.effect
        : 'unclassified';
      core.warning(`Gateway result: ${code}; effect: ${effect}.`);
      const quota = confirmedProviderQuota(fact);
      if (quota) core.warning(providerQuotaMessage(quota));
      const providerFailure = providerFailureMessage(
        confirmedProviderFailure(fact)
      );
      if (providerFailure) core.warning(providerFailure);
      core.setOutput('reviewrouter_gateway_code', fact.code);
      core.setOutput('reviewrouter_gateway_effect', fact.effect);
      if (fact.requestRef)
        core.setOutput('reviewrouter_gateway_request_ref', fact.requestRef);
      const summaryPath = process.env.GITHUB_STEP_SUMMARY;
      if (summaryPath) {
        try {
          fs.appendFileSync(
            summaryPath,
            `\nGateway result: ${fact.code}; effect: ${fact.effect}.\n${quota ? providerQuotaMessage(quota) + '\n' : ''}${providerFailure ? providerFailure + '\n' : ''}`,
            'utf8'
          );
        } catch {
          core.warning('Gateway result step summary unavailable');
        }
      }
    },
    observeClose: (result) => {
      const value = result.value;
      const state =
        value &&
        typeof value === 'object' &&
        'state' in value &&
        ['pending', 'applied', 'rejected', 'unknown'].includes(
          String(value.state)
        ) &&
        result.httpStatus === 200
          ? String(value.state)
          : 'unknown';
      core.setOutput('reviewrouter_gateway_close_operation', state);
      core.info(`Gateway close operation: ${state}`);
    },
    observeReadback: (requestRef, result) => {
      const value = result.value;
      const effect =
        result.httpStatus === 200 &&
        value &&
        typeof value === 'object' &&
        'effect' in value &&
        [
          'not_dispatched',
          'dispatch_started',
          'response_started',
          'completed',
          'rejected_before_dispatch',
          'effect_unknown',
        ].includes(String(value.effect))
          ? String(value.effect)
          : 'effect_unknown';
      core.setOutput('reviewrouter_gateway_request_ref', requestRef);
      core.setOutput('reviewrouter_gateway_request_effect', effect);
      core.info(`Gateway request readback: ${effect}`);
    },
  });
}

async function finishAccountGatewayActionReview(
  inputs: ReturnType<typeof readReviewActionContext>,
  review: CodexOAuthV2ReviewResult,
  ciProgressReporter: CiOrchestrationProgressReporter | null,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  requireTerminalV2ReviewResult(review);
  if (
    review.outcome === CodexOAuthV2ReviewOutcome.Completed ||
    review.outcome === CodexOAuthV2ReviewOutcome.PartialCompleted
  ) {
    const receipt = review.publicationReceipt;
    if (
      typeof receipt?.publicationAttemptId !== 'string' ||
      !receipt.publicationAttemptId.trim() ||
      !/^[a-f0-9]{64}$/.test(receipt.canonicalReceiptSetHash)
    ) {
      throw new Error('account_gateway_app_publication_receipt_missing');
    }
    core.info(
      `ReviewRouter App publication completed: ${receipt.publicationAttemptId} (receipt ${receipt.canonicalReceiptSetHash}).`
    );
  }
  core.setOutput('reviewrouter_v2_outcome', review.outcome);
  await ciProgressReporter?.finish(progressTerminal(review));
  signal.throwIfAborted();
  const report = buildV2TerminalOutcomeReport(inputs, review);
  if (report) appendTerminalOutcomeStepSummary(report);
  const terminalFailureCode = v2TerminalFailureCode(review, inputs.eventName);
  if (terminalFailureCode) core.setFailed(terminalFailureCode);
}

async function finishV2ActionReview(
  inputs: ReturnType<typeof readReviewActionContext>,
  review: CodexOAuthV2ReviewResult,
  terminalOutcomeReporter: CodexOAuthTerminalOutcomeReporterPort,
  ciProgressReporter: CiOrchestrationProgressReporter | null,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  requireTerminalV2ReviewResult(review);
  core.setOutput('reviewrouter_v2_outcome', review.outcome);
  if (review.outcome === CodexOAuthV2ReviewOutcome.Completed) {
    await publishCompletedTerminalOutcomeCommitStatus(
      terminalOutcomeReporter,
      buildCompletedV2TerminalOutcomeCommitStatus(inputs, review)
    );
    signal?.throwIfAborted();
    await clearTerminalOutcomeReportsSafely(terminalOutcomeReporter, {
      reason: 'review_completed',
    });
  }
  signal?.throwIfAborted();
  await ciProgressReporter?.finish(progressTerminal(review));
  signal?.throwIfAborted();
  const report = buildV2TerminalOutcomeReport(inputs, review);
  if (report) {
    appendTerminalOutcomeStepSummary(report);
    if (review.outcome === CodexOAuthV2ReviewOutcome.PartialCompleted) {
      await clearTerminalOutcomeReportsSafely(terminalOutcomeReporter, {
        reason: 'server_summary_published',
      });
      signal?.throwIfAborted();
      await publishTerminalOutcomeCommitStatusSafely(
        terminalOutcomeReporter,
        report.commitStatus
      );
    } else {
      await publishTerminalOutcomeReportSafely(terminalOutcomeReporter, report);
    }
  }
  const terminalFailureCode = v2TerminalFailureCode(review, inputs.eventName);
  if (terminalFailureCode) {
    core.setFailed(terminalFailureCode);
  }
}

function requireTerminalV2ReviewResult(review: CodexOAuthV2ReviewResult): void {
  if (!review || typeof review !== 'object') {
    throw new Error('review_action_v2_terminal_result_missing');
  }
  switch (review.outcome) {
    case CodexOAuthV2ReviewOutcome.Completed:
      requireCompletedMergeGateConclusion(
        (review as { readonly mergeGateConclusion?: unknown })
          .mergeGateConclusion
      );
      return;
    case CodexOAuthV2ReviewOutcome.PartialCompleted:
    case CodexOAuthV2ReviewOutcome.Superseded:
      return;
    case CodexOAuthV2ReviewOutcome.Cancelled:
      if (review.reason === CodexOAuthV2CancellationReason.PullRequestClosed) {
        return;
      }
      throw new Error('review_action_v2_cancellation_reason_missing');
    case CodexOAuthV2ReviewOutcome.PublicationNotApplied:
    case CodexOAuthV2ReviewOutcome.PublicationStale:
    case CodexOAuthV2ReviewOutcome.PublicationUnavailable:
    case CodexOAuthV2ReviewOutcome.Failed:
      if (review.blockingFailure.length > 0) return;
      throw new Error('review_action_v2_terminal_failure_signal_missing');
    default:
      throw new Error('review_action_v2_terminal_result_invalid');
  }
}

function requireCompletedMergeGateConclusion(
  conclusion: unknown
): asserts conclusion is MergeGateConclusion {
  switch (conclusion) {
    case MergeGateConclusion.Pass:
    case MergeGateConclusion.Fail:
    case MergeGateConclusion.Inconclusive:
      return;
    default:
      throw new Error('review_action_v2_merge_gate_conclusion_invalid');
  }
}

type V2ActionFailure = Readonly<{
  code: string;
  report: (
    inputs: ReturnType<typeof readReviewActionContext>
  ) => CodexOAuthTerminalOutcomeReport;
}>;

function classifyV2ActionFailure(error: unknown): V2ActionFailure {
  if (error instanceof ReviewSkillsMaterializationError) {
    const failure = error;
    return {
      code: failure.code,
      report: (inputs) =>
        terminalOutcomeReport({
          inputs,
          kind: CodexOAuthTerminalOutcomeKind.Failed,
          title: 'Repository Skills need attention',
          summary:
            'ReviewRouter could not load the captured repository Skills. Review inference did not start.',
          rows: [
            ['Failure code', failure.code],
            ...Object.entries(failure.diagnostic).map(
              ([field, value]) =>
                [field, renderReviewSkillsDiagnosticText(value)] as const
            ),
          ],
          note: failure.remediation,
          statusState: 'error',
          statusDescription: 'Review failed: repository Skills need attention.',
        }),
    };
  }
  if (
    !(error instanceof ReviewActionV2ClientError) &&
    error instanceof Error &&
    error.cause instanceof ReviewActionV2ClientError
  ) {
    error = error.cause;
  }
  // Only closed contract values may reach logs/comments. Never copy message,
  // validation issues, cause, response bodies, capabilities or request payloads.
  if (
    error instanceof ReviewActionV2ClientError &&
    Object.values(ReviewActionV2ClientFailureCode).includes(error.code) &&
    Object.values(ReviewActionV2OperationId).includes(error.operationId)
  ) {
    const fields = [
      `review_action_v2_${error.code}`,
      `operation=${error.operationId}`,
    ];
    if (
      typeof error.httpStatus === 'number' &&
      Number.isInteger(error.httpStatus) &&
      error.httpStatus >= 100 &&
      error.httpStatus <= 599
    ) {
      fields.push(`http_status=${error.httpStatus}`);
    }
    if (
      error.protocolErrorCode !== undefined &&
      Object.values(ReviewActionV2ProtocolErrorCode).includes(
        error.protocolErrorCode
      )
    ) {
      fields.push(`error_code=${error.protocolErrorCode}`);
    }
    return diagnosedV2ActionFailure(fields.join(' '));
  }
  if (
    error instanceof Error &&
    [
      'account_gateway_authorization_input_mismatch',
      'account_gateway_checkout_capability_unavailable',
      'account_gateway_checkout_capability_invalid',
      'account_gateway_runtime_config_changed',
      'account_gateway_readback_unknown',
      'account_gateway_authorization_unavailable',
      'account_gateway_codex_version_unqualified',
      'account_gateway_git_failed',
      'account_gateway_git_timeout',
      'account_gateway_git_output_bound',
      'review_revision_materialization_incomplete',
      'review_revision_materialization_input_invalid',
      'review_revision_materialization_sha_invalid',
      'review_action_v2_checked_out_head_invalid',
      'review_action_v2_scm_read_token_invalid',
      'account_gateway_mimo_reasoning_effort_unsupported',
      'runtime_config_invalid_response',
      'runtime_config_unsafe_admitted_env',
      'review_action_v2_authorization_denied',
      'review_action_v2_authorization_facts_fields_invalid',
      'review_action_v2_codex_provider_missing',
      'review_action_v2_command_ledger_unavailable',
    ].includes(error.message)
  ) {
    return diagnosedV2ActionFailure(error.message);
  }
  if (error instanceof Error && error.message === 'account_gateway_cancelled') {
    return {
      code: error.message,
      report: (inputs) =>
        terminalOutcomeReport({
          inputs,
          kind: CodexOAuthTerminalOutcomeKind.Failed,
          title: 'Review cancelled',
          summary:
            'ReviewRouter received run cancellation and stopped starting normal review work.',
          rows: [['Outcome', 'cancelled']],
          note: 'An external effect already entered may have applied. Its outcome remains unconfirmed; no rollback or replay is claimed.',
          statusState: 'error',
          statusDescription:
            'Review cancelled: external effects may be unconfirmed.',
        }),
    };
  }
  if (
    error instanceof Error &&
    error.message === 'review_action_v2_success_status_publication_failed'
  ) {
    return {
      code: error.message,
      report: buildSuccessStatusPublicationFailureReport,
    };
  }
  if (
    error instanceof Error &&
    error.message === 'review_action_v2_merge_gate_conclusion_invalid'
  ) {
    return {
      code: error.message,
      report: buildInvalidMergeGateConclusionReport,
    };
  }
  return {
    code: 'review_action_v2_terminal_result_missing',
    report: buildMissingV2TerminalOutcomeReport,
  };
}

function diagnosedV2ActionFailure(code: string): V2ActionFailure {
  return {
    code,
    report: (inputs) =>
      terminalOutcomeReport({
        inputs,
        kind: CodexOAuthTerminalOutcomeKind.Failed,
        title: 'Review failed ⚠️',
        summary: 'ReviewRouter stopped without a terminal review result.',
        rows: [
          ['Outcome', 'failed'],
          ['Failure code', code],
        ],
        note: 'No approval was published. Inspect the workflow failure before retrying.',
        statusState: 'error',
        statusDescription: 'Review failed: control plane or runtime error.',
      }),
  };
}

function buildSuccessStatusPublicationFailureReport(
  inputs: ReturnType<typeof readReviewActionContext>
): CodexOAuthTerminalOutcomeReport {
  return terminalOutcomeReport({
    inputs,
    kind: CodexOAuthTerminalOutcomeKind.Failed,
    title: 'Review publication failed ⚠️',
    summary:
      'The provider completed successfully, but ReviewRouter could not durably publish the terminal success status.',
    rows: [
      ['Outcome', 'failed'],
      ['Failure code', 'review_action_v2_success_status_publication_failed'],
    ],
    note: 'No approval was retained. Inspect the workflow failure and rerun the current revision.',
    statusState: 'error',
    statusDescription: 'Review failed: success status publication failed.',
  });
}

function buildInvalidMergeGateConclusionReport(
  inputs: ReturnType<typeof readReviewActionContext>
): CodexOAuthTerminalOutcomeReport {
  return terminalOutcomeReport({
    inputs,
    kind: CodexOAuthTerminalOutcomeKind.Failed,
    title: 'Review result invalid ⚠️',
    summary:
      'The completed provider result contained an invalid merge gate conclusion.',
    rows: [
      ['Outcome', 'failed'],
      ['Failure code', 'review_action_v2_merge_gate_conclusion_invalid'],
    ],
    note: 'No approval was published. Inspect the workflow failure and rerun the current revision.',
    statusState: 'error',
    statusDescription: 'Review failed: invalid merge gate conclusion.',
  });
}

function buildMissingV2TerminalOutcomeReport(
  inputs: ReturnType<typeof readReviewActionContext>
): CodexOAuthTerminalOutcomeReport {
  return terminalOutcomeReport({
    inputs,
    kind: CodexOAuthTerminalOutcomeKind.Failed,
    title: 'Review failed ⚠️',
    summary:
      'ReviewRouter did not obtain a terminal review result from the provider.',
    rows: [
      ['Outcome', 'failed'],
      ['Published findings', '0'],
    ],
    note: 'No approval was published. Inspect the workflow failure and rerun the current revision.',
    statusState: 'error',
    statusDescription: 'Review failed: no terminal provider result.',
  });
}

function progressTerminal(
  review: CodexOAuthV2ReviewResult
): Exclude<
  import('./ci-review-progress').ProgressSnapshot['terminal'],
  'none'
> {
  if (review.outcome === CodexOAuthV2ReviewOutcome.Completed) return 'complete';
  if (review.outcome === CodexOAuthV2ReviewOutcome.PartialCompleted) {
    return 'complete_with_gaps';
  }
  if (review.outcome === CodexOAuthV2ReviewOutcome.Superseded) {
    return 'superseded';
  }
  if (review.outcome === CodexOAuthV2ReviewOutcome.Cancelled) {
    return 'cancelled';
  }
  return 'failed';
}

function buildSkippedTerminalOutcomeReport(
  inputs: ReturnType<typeof readReviewActionContext>,
  runtime: Extract<CodexOAuthReviewResultLike, { status: 'skipped' }>
): CodexOAuthTerminalOutcomeReport {
  if (runtime.reason === 'max_changed_lines_exceeded') {
    return terminalOutcomeReport({
      inputs,
      kind: CodexOAuthTerminalOutcomeKind.Skipped,
      marker:
        '<!-- reviewrouter:codex-oauth:terminal:max-changed-lines-exceeded -->',
      dedupeKey: 'max_changed_lines_exceeded',
      title: 'Review skipped ⚠️',
      summary:
        'ReviewRouter did not start a model review for this revision because the PR is larger than the configured safety limit.',
      rows: [
        ['Changed lines', runtime.changedLines.toLocaleString()],
        ['Configured limit', runtime.maxChangedLines.toLocaleString()],
        ['Model calls', '0'],
      ],
      note: 'No Codex tokens were consumed for review. Split the PR or raise REVIEW_ROUTER_MAX_CHANGED_LINES if this repository should review larger changes.',
      statusState: 'failure',
      statusDescription: 'Review skipped: PR exceeds configured safety limit.',
    });
  }

  const statusState =
    runtime.reason === 'github_put_failed' ||
    runtime.reason === 'permission_required'
      ? 'error'
      : 'failure';
  return terminalOutcomeReport({
    inputs,
    kind: CodexOAuthTerminalOutcomeKind.Skipped,
    title: 'Review skipped ⚠️',
    summary: skippedReasonSummary(runtime.reason),
    rows: [
      ['Reason', skippedReasonLabel(runtime.reason)],
      [
        'Model calls',
        runtime.reason === 'stale_queued_secret' ? '0' : 'not started',
      ],
    ],
    note:
      runtime.reason === 'stale_queued_secret'
        ? 'This run restored an older queued Codex auth generation. Re-run the newest workflow after reconnecting Codex if needed.'
        : 'ReviewRouter stopped before publishing review output.',
    statusState,
    statusDescription: `Review skipped: ${skippedReasonLabel(runtime.reason)}.`,
  });
}

type CodexOAuthReviewResultLike = Awaited<
  ReturnType<typeof runCodexOAuthRotatingRuntime>
>;

function buildV2TerminalOutcomeReport(
  inputs: ReturnType<typeof readReviewActionContext>,
  review: CodexOAuthV2ReviewResult
): CodexOAuthTerminalOutcomeReport | null {
  if (review.outcome === CodexOAuthV2ReviewOutcome.Completed) return null;
  if (review.outcome === CodexOAuthV2ReviewOutcome.Cancelled) return null;
  if (review.outcome === CodexOAuthV2ReviewOutcome.Superseded) {
    return terminalOutcomeReport({
      inputs,
      kind: CodexOAuthTerminalOutcomeKind.Stale,
      title: 'Review superseded ⚠️',
      summary:
        'ReviewRouter stopped publishing this result because a newer PR revision exists.',
      rows: [
        ['Reviewed commit', shortSha(inputs.headSha)],
        ['Published findings', '0'],
      ],
      note: 'The newer workflow run should review the current head. This stale result was intentionally not used as approval evidence.',
      statusState: 'failure',
      statusDescription: 'Review superseded by a newer PR revision.',
    });
  }

  if (review.outcome === CodexOAuthV2ReviewOutcome.PublicationStale) {
    return terminalOutcomeReport({
      inputs,
      kind: CodexOAuthTerminalOutcomeKind.PublicationStale,
      title: 'Review result stale ⚠️',
      summary:
        'ReviewRouter did not publish this result because the revision or lifecycle preconditions changed before publication.',
      rows: [
        ['Reviewed commit', shortSha(inputs.headSha)],
        ['Published findings', '0'],
      ],
      note: 'Review evidence was preserved, but this result is not approval evidence. Re-run the current revision.',
      statusState: 'failure',
      statusDescription: 'Review result stale: publication was withheld.',
    });
  }

  if (review.outcome === CodexOAuthV2ReviewOutcome.PublicationNotApplied) {
    return terminalOutcomeReport({
      inputs,
      kind: CodexOAuthTerminalOutcomeKind.PublicationNotApplied,
      title: 'Review not published ⚠️',
      summary:
        'ReviewRouter completed computation but could not apply the publication request safely.',
      rows: [
        ['Reviewed commit', shortSha(inputs.headSha)],
        ['Published findings', '0'],
      ],
      note: 'Review evidence was preserved. No approval was published; rerun the current revision after the publication conflict is resolved.',
      statusState: 'failure',
      statusDescription: 'Review not published: publication conflict.',
    });
  }

  if (review.outcome === CodexOAuthV2ReviewOutcome.PublicationUnavailable) {
    return terminalOutcomeReport({
      inputs,
      kind: CodexOAuthTerminalOutcomeKind.PublicationUnavailable,
      title: 'Review publication delayed ⚠️',
      summary:
        'ReviewRouter completed review computation but could not safely publish while current publication facts were temporarily unavailable.',
      rows: [
        [
          'Unavailable publication fact',
          formatUnavailablePublicationFacts(review.unavailableFacts),
        ],
        ['Published findings', '0'],
      ],
      note: 'Bounded retries were exhausted. Review evidence was preserved, no findings or approval were published, and all revision, lifecycle, and safety gates remained enforced.',
      statusState: 'failure',
      statusDescription:
        'Review publication delayed: current facts unavailable.',
    });
  }

  const laneBusy =
    review.outcome === CodexOAuthV2ReviewOutcome.PartialCompleted &&
    review.reason === CodexOAuthV2TerminalReason.RequiredProviderLaneBusy;
  const revisionUnavailable =
    review.outcome === CodexOAuthV2ReviewOutcome.Failed &&
    review.reason === CodexOAuthV2TerminalReason.RevisionGuardUnavailable;
  const revisionFailed =
    review.outcome === CodexOAuthV2ReviewOutcome.Failed &&
    review.reason === CodexOAuthV2TerminalReason.RevisionGuardFailed;
  const providerCapacity =
    review.outcome === CodexOAuthV2ReviewOutcome.Failed &&
    review.reason === CodexOAuthV2TerminalReason.ProviderCapacityUnavailable;
  const executionFailed =
    review.outcome === CodexOAuthV2ReviewOutcome.Failed &&
    !revisionUnavailable &&
    !revisionFailed &&
    !providerCapacity;
  const delayed = laneBusy || revisionUnavailable;
  return terminalOutcomeReport({
    inputs,
    kind: laneBusy
      ? CodexOAuthTerminalOutcomeKind.LaneBusy
      : revisionUnavailable
        ? CodexOAuthTerminalOutcomeKind.RevisionUnavailable
        : revisionFailed
          ? CodexOAuthTerminalOutcomeKind.RevisionFailed
          : providerCapacity
            ? CodexOAuthTerminalOutcomeKind.ProviderCapacity
            : executionFailed
              ? CodexOAuthTerminalOutcomeKind.Failed
              : CodexOAuthTerminalOutcomeKind.Partial,
    title: delayed
      ? 'Review delayed ⚠️'
      : revisionFailed
        ? 'Review failed ⚠️'
        : providerCapacity
          ? 'Review unavailable ⚠️'
          : executionFailed
            ? 'Review failed ⚠️'
            : 'Review incomplete ⚠️',
    summary: laneBusy
      ? 'ReviewRouter could not complete required coverage because all required provider lanes were busy.'
      : revisionUnavailable
        ? 'ReviewRouter temporarily could not verify the current pull request revision.'
        : revisionFailed
          ? 'ReviewRouter could not verify the current pull request revision.'
          : providerCapacity
            ? 'ReviewRouter could not complete required coverage because provider capacity is temporarily unavailable.'
            : executionFailed
              ? 'ReviewRouter could not complete the review because review execution failed.'
              : 'ReviewRouter completed only partial coverage for this revision.',
    rows: [
      [
        'Outcome',
        revisionFailed
          ? 'failed'
          : providerCapacity
            ? 'not completed'
            : executionFailed
              ? 'failed'
              : 'partial',
      ],
      [
        'Reason',
        laneBusy
          ? 'provider lanes busy'
          : revisionUnavailable
            ? 'repository state temporarily unavailable'
            : revisionFailed
              ? 'repository revision validation failed'
              : providerCapacity
                ? 'provider capacity unavailable'
                : executionFailed
                  ? 'review execution failed'
                  : 'required coverage incomplete',
      ],
    ],
    note: delayed
      ? 'Partial evidence is preserved for retry. This result is not an all-clear.'
      : revisionFailed
        ? 'No approval was published. Check repository access and availability, then rerun the review.'
        : providerCapacity
          ? 'No all-clear was published. Partial evidence is preserved; rerun after provider capacity is available.'
          : executionFailed
            ? 'No approval was published. Inspect the workflow failure and rerun the current revision.'
            : 'Partial findings are withheld or marked incomplete so the result cannot be mistaken for approval.',
    statusState: revisionFailed || executionFailed ? 'error' : 'failure',
    statusDescription: laneBusy
      ? 'Review delayed: provider lanes are busy.'
      : revisionUnavailable
        ? 'Review delayed: repository state is temporarily unavailable.'
        : revisionFailed
          ? 'Review failed: repository revision could not be verified.'
          : providerCapacity
            ? 'Review unavailable: provider capacity is exhausted.'
            : executionFailed
              ? 'Review failed: execution did not complete.'
              : 'Review incomplete: required coverage did not finish.',
  });
}

function v2TerminalFailureCode(
  review: CodexOAuthV2ReviewResult,
  eventName: string
): string | null {
  switch (review.outcome) {
    case CodexOAuthV2ReviewOutcome.Completed:
      return completedV2MergeGateFailureCode(review);
    case CodexOAuthV2ReviewOutcome.Superseded:
      // A dispatched run is not a pull request check and the newer revision
      // has its own run, so failing it is only noise. A pull_request run is
      // the check of its head commit and stays failed, e.g. when only the base
      // moved and no newer run exists.
      return eventName === 'workflow_dispatch'
        ? null
        : 'review_superseded_by_newer_revision';
    case CodexOAuthV2ReviewOutcome.Cancelled:
      return null;
    case CodexOAuthV2ReviewOutcome.PartialCompleted:
      return review.blockingFailure ?? 'required_review_coverage_incomplete';
    case CodexOAuthV2ReviewOutcome.PublicationNotApplied:
    case CodexOAuthV2ReviewOutcome.PublicationStale:
    case CodexOAuthV2ReviewOutcome.PublicationUnavailable:
    case CodexOAuthV2ReviewOutcome.Failed:
      return review.blockingFailure;
  }
}

function formatUnavailablePublicationFacts(
  facts: readonly ReviewPublicationUnavailableFact[]
): string {
  return facts
    .map((fact) => {
      switch (fact) {
        case ReviewPublicationUnavailableFact.Permit:
          return 'permit';
        case ReviewPublicationUnavailableFact.RunControl:
          return 'run control';
        case ReviewPublicationUnavailableFact.MutationAuthority:
          return 'mutation authority';
        case ReviewPublicationUnavailableFact.Revision:
          return 'revision';
        case ReviewPublicationUnavailableFact.Lifecycle:
          return 'lifecycle';
        case ReviewPublicationUnavailableFact.Safety:
          return 'safety';
      }
    })
    .join(', ');
}

function terminalOutcomeReport(input: {
  readonly inputs: ReturnType<typeof readReviewActionContext>;
  readonly kind: CodexOAuthTerminalOutcomeKind;
  readonly marker?: string;
  readonly dedupeKey?: CodexOAuthTerminalOutcomeDedupeKey;
  readonly title: string;
  readonly summary: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly note: string;
  readonly statusState: 'error' | 'failure' | 'pending' | 'success';
  readonly statusDescription: string;
}): CodexOAuthTerminalOutcomeReport {
  const marker =
    input.marker ??
    `<!-- reviewrouter:codex-oauth:terminal:${input.inputs.headSha}:${input.kind} -->`;
  const targetUrl = githubRunUrl(input.inputs);
  const table = [
    '| Field | Value |',
    '|---|---|',
    ...input.rows.map(([field, value]) => `| ${field} | ${value} |`),
  ].join('\n');
  const visible = [
    `## ${input.title}`,
    '',
    input.summary,
    '',
    table,
    '',
    `<sub>${input.note}</sub>`,
  ].join('\n');
  return {
    marker,
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    body: `${marker}\n\n${visible}`,
    stepSummary: visible,
    logLabel: input.kind,
    commitStatus: {
      state: input.statusState,
      description: truncateCommitStatusDescription(input.statusDescription),
      context: 'ReviewRouter',
      ...(targetUrl ? { targetUrl } : {}),
    },
  };
}

function buildCompletedV2TerminalOutcomeCommitStatus(
  inputs: ReturnType<typeof readReviewActionContext>,
  review: Extract<
    CodexOAuthV2ReviewResult,
    { readonly outcome: CodexOAuthV2ReviewOutcome.Completed }
  >
): CodexOAuthTerminalOutcomeCommitStatus {
  const targetUrl = githubRunUrl(inputs);
  const failureCode = completedV2MergeGateFailureCode(review);
  return {
    state: failureCode ? 'failure' : 'success',
    description: completedV2MergeGateStatusDescription(failureCode),
    context: 'ReviewRouter',
    ...(targetUrl ? { targetUrl } : {}),
  };
}

function completedV2MergeGateFailureCode(
  review: Extract<
    CodexOAuthV2ReviewResult,
    { readonly outcome: CodexOAuthV2ReviewOutcome.Completed }
  >
): CodexOAuthV2MergeGateFailureCode | null {
  const conclusion = (
    review as { readonly mergeGateConclusion?: MergeGateConclusion }
  ).mergeGateConclusion;
  switch (conclusion) {
    case MergeGateConclusion.Pass:
      return null;
    case MergeGateConclusion.Fail:
      return CodexOAuthV2MergeGateFailureCode.Failed;
    case MergeGateConclusion.Inconclusive:
      return CodexOAuthV2MergeGateFailureCode.Inconclusive;
    case undefined:
      return CodexOAuthV2MergeGateFailureCode.Missing;
  }
}

function completedV2MergeGateStatusDescription(
  failureCode: CodexOAuthV2MergeGateFailureCode | null
): string {
  switch (failureCode) {
    case null:
      return 'Review completed.';
    case CodexOAuthV2MergeGateFailureCode.Failed:
      return 'Review completed with blocking findings.';
    case CodexOAuthV2MergeGateFailureCode.Inconclusive:
      return 'Review completed with an inconclusive merge gate.';
    case CodexOAuthV2MergeGateFailureCode.Missing:
      return 'Review completed without a merge gate conclusion.';
  }
}

function appendTerminalOutcomeStepSummary(
  report: CodexOAuthTerminalOutcomeReport
): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, `\n${report.stepSummary}\n`, 'utf8');
  } catch (error) {
    core.warning(
      `ReviewRouter could not append ${report.logLabel} step summary: ${safeTerminalOutcomeError(error)}`
    );
  }
}

async function publishTerminalOutcomeReportSafely(
  reporter: CodexOAuthTerminalOutcomeReporterPort,
  report: CodexOAuthTerminalOutcomeReport
): Promise<void> {
  try {
    await reporter.post(report);
    core.info(`ReviewRouter published ${report.logLabel} PR status comment.`);
  } catch (error) {
    core.warning(
      `ReviewRouter could not publish ${report.logLabel} PR status comment: ${safeTerminalOutcomeError(error)}`
    );
  }
}

async function publishCompletedTerminalOutcomeCommitStatus(
  reporter: CodexOAuthTerminalOutcomeReporterPort,
  status: CodexOAuthTerminalOutcomeCommitStatus
): Promise<void> {
  if (!reporter.status) {
    core.warning(
      'ReviewRouter could not publish terminal commit status: reporter status capability unavailable'
    );
    throw new Error('review_action_v2_success_status_publication_failed');
  }
  try {
    await reporter.status(status);
    core.info(`ReviewRouter published ${status.context} commit status.`);
  } catch (error) {
    core.warning(
      `ReviewRouter could not publish terminal commit status: ${safeTerminalOutcomeError(error)}`
    );
    throw new Error('review_action_v2_success_status_publication_failed');
  }
}

async function publishTerminalOutcomeCommitStatusSafely(
  reporter: CodexOAuthTerminalOutcomeReporterPort,
  status: CodexOAuthTerminalOutcomeCommitStatus
): Promise<void> {
  if (!reporter.status) return;
  try {
    await reporter.status(status);
    core.info(`ReviewRouter published ${status.context} commit status.`);
  } catch (error) {
    core.warning(
      `ReviewRouter could not publish terminal commit status: ${safeTerminalOutcomeError(error)}`
    );
  }
}

async function clearTerminalOutcomeReportsSafely(
  reporter: CodexOAuthTerminalOutcomeReporterPort,
  request: CodexOAuthTerminalOutcomeClearRequest
): Promise<void> {
  if (!reporter.clear) return;
  try {
    await reporter.clear(request);
    core.info('ReviewRouter cleared stale terminal PR status comments.');
  } catch (error) {
    core.warning(
      `ReviewRouter could not clear stale terminal PR status comments: ${safeTerminalOutcomeError(error)}`
    );
  }
}

function snapshotCodexOAuthTerminalOutcomeOidcEnv(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const snapshot: NodeJS.ProcessEnv = {};
  if (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    snapshot.ACTIONS_ID_TOKEN_REQUEST_TOKEN =
      env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  }
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    snapshot.ACTIONS_ID_TOKEN_REQUEST_URL = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  }
  return snapshot;
}

function skippedReasonSummary(reason: string): string {
  switch (reason) {
    case 'stale_queued_secret':
      return 'ReviewRouter did not run because this workflow restored an older queued Codex auth generation.';
    case 'permission_required':
      return 'ReviewRouter did not run because the GitHub App needs repository permissions for this action.';
    case 'lease_not_active':
      return 'ReviewRouter did not run because the review lease was no longer active.';
    case 'github_put_failed':
      return 'ReviewRouter refreshed Codex auth but GitHub rejected the encrypted secret writeback.';
    case 'writeback_idempotency_conflict':
      return 'ReviewRouter stopped because another run already wrote a different Codex auth generation for this lease.';
    default:
      return 'ReviewRouter skipped this review before publishing output.';
  }
}

function skippedReasonLabel(reason: string): string {
  return reason.replace(/_/g, ' ');
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

function githubRunUrl(
  inputs: ReturnType<typeof readReviewActionContext>
): string | undefined {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId) return undefined;
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  return `${serverUrl.replace(/\/+$/, '')}/${inputs.repository}/actions/runs/${runId}`;
}

function truncateCommitStatusDescription(value: string): string {
  return value.length <= 140 ? value : `${value.slice(0, 137)}...`;
}

function readCodexOAuthActionInputs() {
  const context = readReviewActionContext();
  const providerInstanceId = readInput('provider-instance-id');
  const workflowSchemaVersion = Number(readInput('workflow-schema-version'));
  if (!providerInstanceId) {
    throw new Error('codex_oauth_provider_instance_id_missing');
  }
  if (!Number.isInteger(workflowSchemaVersion) || workflowSchemaVersion <= 0) {
    throw new Error('codex_oauth_workflow_schema_version_invalid');
  }
  return {
    ...context,
    providerInstanceId,
    workflowSchemaVersion,
  };
}

function readReviewActionContext() {
  const apiUrl = resolveCodexOAuthActionApiUrl();
  if (!apiUrl) throw new Error('codex_oauth_api_url_missing');
  const event = readPullRequestEvent();
  return {
    apiUrl,
    audience: readInput('audience') || 'reviewrouter',
    repository: event.repository,
    pullRequestNumber: event.number,
    headSha: event.headSha,
    headRef: event.headRef,
    eventName: event.eventName,
    workspacePath: process.env.GITHUB_WORKSPACE || process.cwd(),
  };
}

export function resolveCodexOAuthActionApiUrl(
  env: NodeJS.ProcessEnv = process.env
): string {
  return (
    readInputFromEnv('control-plane-url', env) ||
    readInputFromEnv('api-url', env) ||
    readEnvFrom('REVIEWROUTER_CONTROL_PLANE_URL', env) ||
    readEnvFrom('REVIEWROUTER_API_URL', env)
  );
}

export function shouldSkipCodexOAuthSetupPreviewWithoutAuth(input: {
  eventName: string;
  headRef: string;
}): boolean {
  return (
    input.eventName === 'pull_request' &&
    input.headRef === SETUP_PULL_REQUEST_BRANCH &&
    !hasCodexRotatingAuthInput()
  );
}

async function runReviewComputation(input: {
  apiUrl: string;
  audience: string;
  checkoutToken: string;
  codexHome: string;
  codexBinaryPath?: string;
  fetchImpl?: FetchLike;
  providerSecrets: CodexRotatingProviderSecretInputs;
}) {
  const previousCodexHome = process.env.CODEX_HOME;
  const previousCodexBinary = process.env.REVIEWROUTER_CODEX_BINARY;
  const previousCodexHealthCheckMode = process.env.CODEX_HEALTHCHECK_MODE;
  const previousPath = process.env.PATH;
  const previousProgress = process.env.REVIEW_ROUTER_PROGRESS_COMMENTS;
  try {
    process.env.CODEX_HOME = input.codexHome;
    process.env.CODEX_HEALTHCHECK_MODE = 'binary';
    if (input.codexBinaryPath) {
      process.env.REVIEWROUTER_CODEX_BINARY = input.codexBinaryPath;
      const codexBinDir = path.dirname(input.codexBinaryPath);
      process.env.PATH = previousPath
        ? `${codexBinDir}${path.delimiter}${previousPath}`
        : codexBinDir;
    }
    process.env.REVIEW_ROUTER_PROGRESS_COMMENTS = 'never';

    await applyCodexRotatingReviewRuntimeConfig({
      apiUrl: input.apiUrl,
      audience: input.audience,
      fetchImpl: input.fetchImpl,
    });
    process.env.CODEX_HEALTHCHECK_MODE = 'binary';
    applyCodexRotatingProviderSecretInputs(input.providerSecrets);

    const config = ConfigLoader.load();
    const userDryRun = config.dryRun;
    config.dryRun = true;
    const components = await createComponents(config, input.checkoutToken);
    const prNumber = readPullRequestEvent().number;
    let markdown = '';
    const review = await new ReviewOrchestrator(components).execute(
      prNumber,
      (summary) => {
        markdown = summary;
      }
    );

    if (review) {
      core.setOutput('findings_count', review.findings.length);
      core.setOutput(
        'critical_count',
        review.findings.filter((finding) => finding.severity === 'critical')
          .length
      );
      core.setOutput('cost_usd', review.metrics.totalCost.toFixed(4));
      core.setOutput('total_cost', review.metrics.totalCost.toFixed(4));
      core.setOutput('total_tokens', review.metrics.totalTokens);
      if (review.aiAnalysis) {
        core.setOutput('ai_likelihood', review.aiAnalysis.averageLikelihood);
      }
    }

    return {
      skipped: !review,
      userDryRun,
      review: review ?? undefined,
      markdown,
      blockingFailure: review
        ? formatBlockingFindingFailure(
            review,
            ConfigLoader.load().failOnSeverity
          )
        : undefined,
    };
  } finally {
    if (previousCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousCodexHome;
    }
    if (previousProgress === undefined) {
      delete process.env.REVIEW_ROUTER_PROGRESS_COMMENTS;
    } else {
      process.env.REVIEW_ROUTER_PROGRESS_COMMENTS = previousProgress;
    }
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
    if (previousCodexHealthCheckMode === undefined) {
      delete process.env.CODEX_HEALTHCHECK_MODE;
    } else {
      process.env.CODEX_HEALTHCHECK_MODE = previousCodexHealthCheckMode;
    }
    if (previousCodexBinary === undefined) {
      delete process.env.REVIEWROUTER_CODEX_BINARY;
    } else {
      process.env.REVIEWROUTER_CODEX_BINARY = previousCodexBinary;
    }
    clearCodexRotatingProviderSecretEnv();
  }
}

export async function applyCodexRotatingReviewRuntimeConfig(input: {
  apiUrl: string;
  audience: string;
  fetchImpl?: FetchLike;
}): Promise<void> {
  if (process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE === 'static') {
    process.env.REVIEWROUTER_API_URL ||= input.apiUrl;
    process.env.REVIEWROUTER_STATIC_CONFIG_FALLBACK = 'false';
    return;
  }

  process.env.REVIEWROUTER_RUNTIME_CONFIG_MODE = 'oidc';
  process.env.REVIEWROUTER_API_URL = input.apiUrl;
  process.env.REVIEWROUTER_OIDC_AUDIENCE = input.audience;
  process.env.REVIEWROUTER_STATIC_CONFIG_FALLBACK = 'false';

  await applyControlPlaneRuntimeConfig({
    fetchImpl: input.fetchImpl,
    logger: {
      info: core.info,
      warn: (message) => core.warning(message),
    },
  });
}

export async function postReviewAfterAuthClear(input: {
  commentToken: string;
  review: CodexOAuthReviewResult;
}): Promise<void> {
  if (
    input.review.skipped ||
    input.review.userDryRun ||
    !input.review.markdown
  ) {
    return;
  }
  const prNumber = readPullRequestEvent().number;
  const config = ConfigLoader.load();
  const githubClient = new GitHubClient(input.commentToken);
  const poster = new CommentPoster(githubClient, false, config);
  const pr = await new PullRequestLoader(githubClient).load(prNumber);
  if (pr.headSha.toLowerCase() !== input.review.reviewedHeadSha.toLowerCase()) {
    core.warning(
      `Skipping Codex OAuth review publication because PR #${prNumber} advanced from ${input.review.reviewedHeadSha} to ${pr.headSha}`
    );
    return;
  }
  const summaryMetadata = buildReviewSummaryMetadata({
    reviewedHeadSha: input.review.reviewedHeadSha,
    lifecycleMode: config.reviewThreadLifecycle,
  });
  const summaryResult = await poster.postSummary(
    prNumber,
    input.review.markdown,
    true,
    summaryMetadata
  );
  if (summaryResult.skippedStale) {
    return;
  }
  const review = input.review.review;
  if (!review) {
    return;
  }
  await poster.postInline(
    prNumber,
    review.inlineComments,
    pr.files,
    input.review.reviewedHeadSha
  );
}

export function readPullRequestEvent(): {
  repository: string;
  number: number;
  headSha: string;
  headRef: string;
  eventName: string;
} {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    throw new Error('codex_oauth_github_event_path_missing');
  }
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8')) as {
    repository?: { full_name?: unknown };
    inputs?: { pr_number?: unknown; review_head_sha?: unknown };
    pull_request?: {
      number?: unknown;
      head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } };
    };
  };
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const workflowDispatch = eventName === 'workflow_dispatch';
  const repository =
    event.repository?.full_name || process.env.GITHUB_REPOSITORY;
  const rawPrNumber =
    event.pull_request?.number ||
    event.inputs?.pr_number ||
    readEnv('PR_NUMBER');
  const prNumber =
    typeof rawPrNumber === 'number'
      ? rawPrNumber
      : typeof rawPrNumber === 'string' && /^[1-9][0-9]*$/.test(rawPrNumber)
        ? Number(rawPrNumber)
        : null;
  const headRepository =
    event.pull_request?.head?.repo?.full_name ||
    (workflowDispatch ? repository : undefined);
  const headSha =
    event.pull_request?.head?.sha ||
    event.inputs?.review_head_sha ||
    readEnv('REVIEW_HEAD_SHA');
  const headRef = event.pull_request?.head?.ref;
  if (
    typeof repository !== 'string' ||
    typeof headRepository !== 'string' ||
    repository !== headRepository
  ) {
    throw new Error('codex_oauth_pull_request_must_be_same_repository');
  }
  if (typeof prNumber !== 'number' || !Number.isInteger(prNumber)) {
    throw new Error('codex_oauth_pr_number_invalid');
  }
  if (typeof headSha !== 'string' || !/^[a-f0-9]{40}$/i.test(headSha)) {
    throw new Error('codex_oauth_head_sha_invalid');
  }
  return {
    repository,
    number: prNumber,
    headSha,
    headRef: typeof headRef === 'string' ? headRef : '',
    eventName,
  };
}

function readInput(name: string): string {
  const direct = core.getInput(name);
  if (direct) return direct.trim();
  return readInputFromEnv(name, process.env);
}

function readEnv(name: string): string {
  return readEnvFrom(name, process.env);
}

function readInputFromEnv(name: string, env: NodeJS.ProcessEnv): string {
  return (
    env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`]?.trim() ||
    env[`INPUT_${name.toUpperCase().replace(/-/g, '_')}`]?.trim() ||
    ''
  );
}

function readEnvFrom(name: string, env: NodeJS.ProcessEnv): string {
  return env[name]?.trim() || '';
}
