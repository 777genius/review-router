import { runGitLabAccountGatewayRuntime } from '../../src/codex-oauth/gitlab-account-gateway-runtime';
import { parseAdmittedRuntimeConfig } from '../../src/control-plane/runtime-config';
import { readApprovedReviewAgent } from '../../src/control-plane/approved-review-agent';
import { PreparedModelDispatch } from '../../src/review-orchestration/infrastructure/prepared-model-dispatch';
import {
  parseReviewReviewerPlan,
  reviewerPlanContract,
} from '../../src/control-plane/generated/review-action-v2/review-reviewer-plan';
import { ReviewActionV2ControlPlaneAdapter } from '../../src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter';
import { ProductionT0ReviewRunner } from '../../src/review-orchestration/infrastructure/production-t0-review-runner';
import { prepareAccountGatewayReviewerSession } from '../../src/codex-oauth/account-gateway-reviewer-session';
import { AccountGatewayModelTransport } from '../../src/review-orchestration/infrastructure/account-gateway-model-transport';

jest.mock('../../src/control-plane/runtime-config', () => ({
  parseAdmittedRuntimeConfig: jest.fn(),
}));
jest.mock('../../src/control-plane/approved-review-agent', () => ({
  readApprovedReviewAgent: jest.fn(),
}));
jest.mock(
  '../../src/review-orchestration/infrastructure/prepared-model-dispatch',
  () => ({ PreparedModelDispatch: jest.fn() })
);
jest.mock(
  '../../src/control-plane/generated/review-action-v2/review-reviewer-plan',
  () => ({
    parseReviewReviewerPlan: jest.fn(),
    reviewerPlanContract: { runtimeEnvKey: 'PLAN' },
  })
);
jest.mock('../../src/control-plane/review-action-v2-client', () => ({
  ReviewActionV2Client: jest.fn(),
}));
jest.mock(
  '../../src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter',
  () => ({
    ReviewActionV2ControlPlaneAdapter: {
      fromExistingAuthorizationReceipt: jest.fn(),
    },
  })
);
jest.mock(
  '../../src/review-orchestration/infrastructure/gitlab-production-review-source',
  () => ({
    createServerBackedGitLabReviewSourceFactory: jest.fn(
      () => 'source-factory'
    ),
  })
);
jest.mock(
  '../../src/review-orchestration/infrastructure/production-t0-review-runner',
  () => ({ ProductionT0ReviewRunner: jest.fn() })
);
jest.mock('../../src/codex-oauth/account-gateway-reviewer-session', () => ({
  prepareAccountGatewayReviewerSession: jest.fn(),
}));
jest.mock(
  '../../src/review-orchestration/infrastructure/account-gateway-model-transport',
  () => ({ AccountGatewayModelTransport: jest.fn() })
);

const secretKeys = [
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
];
const saved = new Map<string, string | undefined>();
const reviewer = {
  reviewerId: 'primary',
  providerVoteIdentityHash: 'a'.repeat(64),
  agentProfile: { agentKind: 'codex' },
};
const auth = {
  authorizationId: 'run',
  authorizationToken: 'scoped',
  facts: {
    headSha: 'b'.repeat(40),
    pullRequestNumber: 5,
    providerVoteLanes: [
      {
        providerKind: 'codex',
        providerVoteIdentityHash: reviewer.providerVoteIdentityHash,
      },
    ],
  },
};
const input = {
  apiUrl: 'https://reviewrouter.example',
  audience: 'reviewrouter',
  repository: 'team/repository',
  workspacePath: '/tmp/review',
  workflowSchemaVersion: 1,
  receipt: { status: 'authorized' } as never,
  runtimeConfig: {},
  oidc: { getToken: async () => 'parent-only' },
  renewAuthorization: jest.fn(),
  signal: new AbortController().signal,
};

beforeEach(() => {
  for (const key of secretKeys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  jest.clearAllMocks();
  jest.mocked(parseAdmittedRuntimeConfig).mockReturnValue({
    protocolVersion: 1,
    configVersion: 1,
    runtimeEnv: { [reviewerPlanContract.runtimeEnvKey]: '{}' },
  });
  jest.mocked(parseReviewReviewerPlan).mockReturnValue({
    primaryReviewerId: 'primary',
    reviewers: [reviewer],
  } as never);
  jest
    .mocked(ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt)
    .mockReturnValue({ currentAuthorization: () => auth } as never);
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe('protected GitLab account gateway runtime', () => {
  it('runs the existing engine with its captured reviewer and closes the parent gateway', async () => {
    const close = jest.fn().mockResolvedValue({ httpStatus: 200 }),
      cancel = jest.fn(),
      cleanup = jest.fn().mockResolvedValue(undefined);
    jest
      .mocked(AccountGatewayModelTransport)
      .mockImplementation(() => ({ close, cancelInference: cancel }) as never);
    jest
      .mocked(prepareAccountGatewayReviewerSession)
      .mockImplementation(async (options) => {
        options.registerTransport({ cancelInference: cancel } as never);
        options.registerCleanup(cleanup);
        return {
          reviewer,
          modelTransport: { baseUrl: 'http://localhost' },
        } as never;
      });
    const runWithSource = jest.fn().mockResolvedValue({ outcome: 'completed' });
    jest
      .mocked(ProductionT0ReviewRunner)
      .mockImplementation(() => ({ runWithSource }) as never);
    await expect(runGitLabAccountGatewayRuntime(input)).resolves.toEqual({
      outcome: 'completed',
    });
    expect(runWithSource).toHaveBeenCalledWith(
      expect.objectContaining({
        repository: input.repository,
        headSha: auth.facts.headSha,
        accountGateway: expect.objectContaining({
          controlPlane: expect.anything(),
          reviewers: expect.any(Array),
        }),
      })
    );
    expect(JSON.stringify(runWithSource.mock.calls)).not.toContain(
      'parent-only'
    );
    expect(close).toHaveBeenCalledWith('completed');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
  it.each(['close', 'cleanup'])(
    'does not report success when %s is unconfirmed',
    async (failure) => {
      const close = jest
        .fn()
        .mockResolvedValue({ httpStatus: failure === 'close' ? 500 : 200 });
      const cleanup = jest.fn().mockImplementation(async () => {
        if (failure === 'cleanup') throw new Error('cleanup failed');
      });
      jest
        .mocked(AccountGatewayModelTransport)
        .mockImplementation(
          () => ({ close, cancelInference: jest.fn() }) as never
        );
      jest
        .mocked(prepareAccountGatewayReviewerSession)
        .mockImplementation(async (options) => {
          options.registerCleanup(cleanup);
          return { reviewer, modelTransport: {} } as never;
        });
      jest.mocked(ProductionT0ReviewRunner).mockImplementation(
        () =>
          ({
            runWithSource: jest.fn().mockResolvedValue({ outcome: 'completed' }),
          }) as never
      );
      await expect(runGitLabAccountGatewayRuntime(input)).rejects.toThrow(
        'gitlab_review_runtime_cleanup_unconfirmed'
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    }
  );
  it('refuses CI credentials in the engine environment before preparing reviewers', async () => {
    process.env.CI_JOB_TOKEN = 'secret';
    await expect(runGitLabAccountGatewayRuntime(input)).rejects.toThrow(
      'gitlab_review_runtime_secret_environment'
    );
    expect(prepareAccountGatewayReviewerSession).not.toHaveBeenCalled();
  });
  it('requires the GitLab renewal path before preparing reviewers', async () => {
    await expect(
      runGitLabAccountGatewayRuntime({
        ...input,
        renewAuthorization: undefined,
      } as never)
    ).rejects.toThrow('gitlab_review_runtime_input_invalid');
    expect(prepareAccountGatewayReviewerSession).not.toHaveBeenCalled();
  });
  it('rejects a reviewer plan that differs from the admitted provider lanes', async () => {
    jest.mocked(parseReviewReviewerPlan).mockReturnValue({
      primaryReviewerId: 'primary',
      reviewers: [{ ...reviewer, providerVoteIdentityHash: 'wrong' }],
    } as never);
    await expect(runGitLabAccountGatewayRuntime(input)).rejects.toThrow(
      'account_gateway_reviewer_plan_authority_mismatch'
    );
    expect(prepareAccountGatewayReviewerSession).not.toHaveBeenCalled();
  });
  it('runs a captured legacy single-reviewer configuration without reviewer selectors', async () => {
    jest.mocked(parseAdmittedRuntimeConfig).mockReturnValue({
      protocolVersion: 1,
      configVersion: 1,
      runtimeEnv: {
        REVIEW_ROUTER_AGENT_PROFILE_JSON: '{}',
        REVIEW_ROUTER_AGENT_PROFILE_DIGEST: 'digest',
        CODEX_MODEL: 'model',
        REVIEW_ROUTER_MODEL_DISPATCH_CAPABILITY_JSON: '{"version":1}',
      },
    });
    jest
      .mocked(readApprovedReviewAgent)
      .mockReturnValue({ agentKind: 'codex' } as never);
    const close = jest.fn().mockResolvedValue({ httpStatus: 200 });
    jest
      .mocked(AccountGatewayModelTransport)
      .mockImplementation(
        () => ({ close, cancelInference: jest.fn() }) as never
      );
    const setModelDispatch = jest.fn();
    jest
      .mocked(prepareAccountGatewayReviewerSession)
      .mockImplementation(async (options) => {
        options.configureTransport?.({ setModelDispatch } as never);
        return {
          reviewer: options.reviewer,
          modelTransport: { baseUrl: 'http://localhost' },
        } as never;
      });
    const runWithSource = jest.fn().mockResolvedValue({ outcome: 'completed' });
    jest
      .mocked(ProductionT0ReviewRunner)
      .mockImplementation(() => ({ runWithSource }) as never);
    await expect(runGitLabAccountGatewayRuntime(input)).resolves.toEqual({
      outcome: 'completed',
    });
    expect(prepareAccountGatewayReviewerSession).toHaveBeenCalledWith(
      expect.objectContaining({ legacy: true })
    );
    expect(PreparedModelDispatch).toHaveBeenCalled();
    expect(setModelDispatch).toHaveBeenCalledTimes(1);
    const gateway = runWithSource.mock.calls[0][0].accountGateway;
    expect(gateway).not.toHaveProperty('reviewerPlan');
    expect(gateway).not.toHaveProperty('reviewers');
    expect(close).toHaveBeenCalledWith('completed');
  });
});
