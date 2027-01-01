import { mkdtemp, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runAccountGatewayRuntime } from '../../../src/codex-oauth/account-gateway-runtime';
import { prepareAccountGatewayReviewerSession } from '../../../src/codex-oauth/account-gateway-reviewer-session';
import {
  createIsolatedCheckoutWorkspace,
  safeCheckoutRepository,
} from '../../../src/codex-oauth/safe-checkout';
import { parseAdmittedRuntimeConfig } from '../../../src/control-plane/runtime-config';
import {
  parseReviewReviewerPlan,
  reviewerPlanContract,
} from '../../../src/control-plane/generated/review-action-v2/review-reviewer-plan';
import { ReviewActionV2ControlPlaneAdapter } from '../../../src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter';
import { AccountGatewayModelTransport } from '../../../src/review-orchestration/infrastructure/account-gateway-model-transport';
import { PreparedModelDispatch } from '../../../src/review-orchestration/infrastructure/prepared-model-dispatch';
import { canonicalJson } from '../../../src/review-investigation/domain/canonical-json';

jest.mock('../../../src/codex-oauth/auth-input', () => ({
  clearCodexRotatingOidcRequestEnv: jest.fn(),
  clearCodexRotatingProcessAuthEnv: jest.fn(),
  clearCodexRotatingProviderSecretEnv: jest.fn(),
}));
jest.mock('../../../src/codex-oauth/github-actions-oidc', () => ({
  GitHubActionsOidcTokenProvider: jest.fn().mockImplementation(() => ({
    requestToken: jest.fn().mockResolvedValue('synthetic-oidc'),
  })),
}));
jest.mock('../../../src/control-plane/runtime-config', () => ({
  parseAdmittedRuntimeConfig: jest.fn(),
}));
jest.mock(
  '../../../src/control-plane/generated/review-action-v2/review-reviewer-plan',
  () => ({
    parseReviewReviewerPlan: jest.fn(),
    reviewerPlanContract: { runtimeEnvKey: 'REVIEW_ROUTER_REVIEWER_PLAN_JSON' },
  })
);
jest.mock('../../../src/control-plane/review-action-v2-client', () => ({
  ReviewActionV2Client: jest.fn(),
}));
jest.mock(
  '../../../src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter',
  () => ({
    ReviewActionV2ControlPlaneAdapter: jest.fn(),
  })
);
jest.mock(
  '../../../src/review-orchestration/infrastructure/prepared-model-dispatch',
  () => ({
    PreparedModelDispatch: jest
      .fn()
      .mockImplementation((input) => ({ capability: input.capability })),
  })
);
jest.mock(
  '../../../src/review-orchestration/infrastructure/account-gateway-model-transport',
  () => ({
    AccountGatewayModelTransport: jest.fn(),
    createAccountGatewayRunFetch: jest.fn((fetchImpl) => fetchImpl),
  })
);
jest.mock('../../../src/codex-oauth/account-gateway-reviewer-session', () => ({
  prepareAccountGatewayReviewerSession: jest.fn(),
}));
jest.mock('../../../src/codex-oauth/safe-checkout', () => ({
  createIsolatedCheckoutWorkspace: jest.fn(),
  safeCheckoutRepository: jest.fn(),
}));

const reviewers = [
  {
    reviewerId: 'first',
    providerIndex: 0,
    requestedModel: 'model-first',
    providerVoteIdentityHash: 'a'.repeat(64),
    agentProfile: { agentKind: 'ocr' },
  },
  {
    reviewerId: 'second',
    providerIndex: 1,
    requestedModel: 'model-second',
    providerVoteIdentityHash: 'b'.repeat(64),
    agentProfile: { agentKind: 'codex' },
  },
];
const cap = (providerIndex: number, model: string) => ({
  extensionId: 'review-model-dispatch.v2',
  version: 2,
  routeIdentityHash: String(providerIndex + 1).repeat(64),
  transport: 'account_gateway',
  wireProtocol: 'openai-responses',
  outputTokenLimit: 'upstream_request',
  providerIndex,
  model,
  deadline: '2035-01-01T00:00:00.000Z',
  maxRequests: 2,
  maxConcurrentRequests: 1,
  maxRequestBytes: 64000,
  maxResponseBytes: 64000,
  maxOutputTokens: 100,
});
const capabilities = {
  first: cap(0, 'model-first'),
  second: cap(1, 'model-second'),
};
const authorization = {
  authorizationId: 'test-authorization',
  authorizationToken: 'test-token',
  facts: {
    headSha: 'a'.repeat(40),
    pullRequestNumber: 4,
    mergeBaseSha: 'b'.repeat(40),
    providerVoteLanes: reviewers.map((reviewer) => ({
      providerKind: reviewer.agentProfile.agentKind,
      providerVoteIdentityHash: reviewer.providerVoteIdentityHash,
    })),
  },
};

describe('GitHub gateway reviewer dispatch wiring', () => {
  let workspace: string;
  const close = jest.fn();
  const checkoutCapability = jest.fn();
  beforeEach(async () => {
    jest.clearAllMocks();
    workspace = await mkdtemp(path.join(os.tmpdir(), 'rr-reviewer-dispatch-'));
    jest.mocked(createIsolatedCheckoutWorkspace).mockResolvedValue(workspace);
    jest.mocked(safeCheckoutRepository).mockResolvedValue(undefined);
    jest.mocked(parseReviewReviewerPlan).mockReturnValue({
      primaryReviewerId: 'first',
      reviewers,
    } as never);
    jest
      .mocked(parseAdmittedRuntimeConfig)
      .mockImplementation((value) => value as never);
    jest.mocked(ReviewActionV2ControlPlaneAdapter).mockImplementation(
      () =>
        ({
          authorize: async () => authorization,
          currentAuthorization: () => authorization,
        }) as never
    );
    close.mockResolvedValue({ httpStatus: 200 });
    checkoutCapability.mockResolvedValue({
      httpStatus: 200,
      value: {
        protocolVersion: 1,
        repository: 'test/repository',
        headSha: 'a'.repeat(40),
        token: 'synthetic',
        expiresAt: '2035-01-01T00:00:00.000Z',
        permissions: { contents: 'read', pullRequests: 'read' },
        runtimeConfig: {
          protocolVersion: 1,
          configVersion: 1,
          runtimeEnv: {
            [reviewerPlanContract.runtimeEnvKey]: '{}',
            REVIEW_ROUTER_MODEL_DISPATCH_CAPABILITIES_JSON:
              canonicalJson(capabilities),
          },
        },
      },
    });
    jest.mocked(AccountGatewayModelTransport).mockImplementation(
      () =>
        ({
          checkoutCapability,
          close,
          cancelInference: jest.fn(),
          setModelDispatch: jest.fn(),
        }) as never
    );
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const input = {
    apiUrl: 'https://test.invalid',
    audience: 'test',
    providerInstanceId: 'test',
    workflowSchemaVersion: 1,
    repository: 'test/repository',
    pullRequestNumber: 4,
    headSha: 'a'.repeat(40),
    workspacePath: '/tmp',
  };

  it('binds each captured capability to its own reviewer transport before review', async () => {
    const controllers: unknown[] = [];
    jest
      .mocked(prepareAccountGatewayReviewerSession)
      .mockImplementation(async (options) => {
        const setModelDispatch = jest.fn((controller) =>
          controllers.push(controller)
        );
        options.configureTransport?.({ setModelDispatch } as never);
        expect(setModelDispatch).toHaveBeenCalledTimes(1);
        expect(
          JSON.parse(
            options.runtimeConfig.runtimeEnv
              .REVIEW_ROUTER_MODEL_DISPATCH_CAPABILITY_JSON!
          )
        ).toEqual(
          capabilities[options.reviewer.reviewerId as keyof typeof capabilities]
        );
        return { reviewer: options.reviewer, modelTransport: {} } as never;
      });
    const run = jest.fn().mockResolvedValue({ outcome: 'completed' });
    const terminalReview = jest.fn();
    const terminalFailure = jest.fn();
    await runAccountGatewayRuntime(input, {
      review: { run } as never,
      terminalReview,
      terminalFailure,
      observeClose: jest.fn(),
      observeRelay: jest.fn(),
      observeReadback: jest.fn(),
    });
    expect(terminalFailure).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(PreparedModelDispatch).toHaveBeenCalledTimes(2);
    expect(controllers).toEqual([
      { capability: capabilities.first },
      { capability: capabilities.second },
    ]);
    expect(controllers[0]).not.toBe(controllers[1]);
    expect(close).toHaveBeenCalledWith('completed');
  });

  it('rejects a mismatched map before checkout or reviewer execution', async () => {
    const result = await checkoutCapability();
    result.value.runtimeConfig.runtimeEnv.REVIEW_ROUTER_MODEL_DISPATCH_CAPABILITIES_JSON =
      canonicalJson({
        first: capabilities.first,
        second: { ...capabilities.second, model: 'wrong' },
      });
    checkoutCapability.mockResolvedValue(result);
    const terminalFailure = jest.fn();
    const run = jest.fn();
    await runAccountGatewayRuntime(input, {
      review: { run } as never,
      terminalReview: jest.fn(),
      terminalFailure,
      observeClose: jest.fn(),
      observeRelay: jest.fn(),
      observeReadback: jest.fn(),
    });
    expect(terminalFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'review_related_model_dispatch_invalid',
      }),
      { authorized: true }
    );
    expect(safeCheckoutRepository).not.toHaveBeenCalled();
    expect(prepareAccountGatewayReviewerSession).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
