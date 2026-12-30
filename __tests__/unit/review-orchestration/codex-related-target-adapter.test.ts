import { createHash } from 'node:crypto';
import {
  CodexReviewInvocationAdapter,
  GeneratedProviderInvocationManifestAssembler,
} from '../../../src/review-orchestration/infrastructure/codex-review-invocation-adapter';
import type { ReviewRunAuthorization } from '../../../src/review-orchestration/application';
import { reviewActionV2PublishedSchemaDigest } from '../../../src/control-plane/generated/review-action-v2/review-action-v2';
import {
  ReviewExecutionProviderKind,
  ReviewTaskKind,
} from '../../../src/review-orchestration/application';
import { PromptBuilder } from '../../../src/analysis/llm/prompt-builder';
import { DEFAULT_CONFIG } from '../../../src/config/defaults';
import type { ReviewConfig } from '../../../src/types';
import type { CodexProvider } from '../../../src/providers/codex';
import { buildCodexRelatedReviewOutputSchema } from '../../../src/control-plane/generated/review-action-v2/review-codex-related-output-schema';
import {
  createPreparedProviderInvocation,
  ProviderKind,
} from '../../../src/providers/prepared-invocation';
import { canonicalJson } from '../../../src/context-gateway/context-gateway-contract';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const targetId = 'rrt_0000000000000001';
const target = {
  targetId,
  path: 'src/a.ts',
  line: 1,
  title: 'Old issue',
  message: 'Still unsafe',
  fingerprint: 'a'.repeat(64),
  threadStateHash: 'b'.repeat(64),
  parentUpdatedAt: '2026-01-01T00:00:00Z',
};
const context = canonicalJson({
  version: 1,
  reviewedHeadSha: '3'.repeat(40),
  reviewRevisionHash: 'd'.repeat(64),
  lifecycleStateHash: 'e'.repeat(64),
  targets: [{ targetId }],
});
const contextHash = sha('rr.related-target-context.v1\0' + context);
const authorization: ReviewRunAuthorization = {
  authorizationId: 'authorization-1',
  authorizationToken: 'authorization.token',
  producerReleaseId: 'release-1',
  protocolLimitsProfileId: 'limits-1',
  operationalSloProfileId: 'slo-1',
  mutationEpoch: '1',
  expiresAt: '2026-07-24T00:00:00.000Z',
  limits: {
    maxWorkSlots: 10,
    maxAttemptsPerSlot: 3,
    maxObservationBytes: 100_000,
    maxObservationFindings: 100,
    maxProjectionBytes: 200_000,
    maxProjectionFindings: 100,
    maxPublicationOperations: 100,
    maxPublicationChunks: 20,
    maxPublicationBodyBytes: 200_000,
    maxRequestBatchSize: 20,
    maxLeaseDurationMs: 60_000,
    maxResultReportDurationMs: 60_000,
    maxReconciliationDurationMs: 60_000,
  },
  facts: {
    workspaceId: 'workspace-1',
    repositoryConnectionId: 'connection-1',
    scmRepositoryIdentityId: 'repository-1',
    pullRequestNumber: 252,
    sourceRunId: 'run-1',
    sourceRunAttempt: '1',
    baseSha: '1'.repeat(40),
    mergeBaseSha: '2'.repeat(40),
    headSha: '3'.repeat(40),
    reviewRevisionHash: sha('revision'),
    trustDomain: 'github-actions',
    producerReleaseId: 'release-1',
    selectedProtocolVersion: 'review-action-v2',
    schemaDigest: reviewActionV2PublishedSchemaDigest,
    providerVoteLanes: [
      {
        providerKind: ReviewExecutionProviderKind.Codex,
        providerVoteIdentityHash: 'f'.repeat(64),
      },
      {
        providerKind: ReviewExecutionProviderKind.Codex,
        providerVoteIdentityHash: 'c'.repeat(64),
      },
    ],
  },
};

const workSlot = {
  workSlotId: 'slot-1',
  taskKind: ReviewTaskKind.FindingDiscovery,
  providerKind: ReviewExecutionProviderKind.Codex,
  providerVoteIdentityHash: 'c'.repeat(64),
  shardKey: 'a',
  required: true,
  attemptBudget: 1,
  retryPolicyVersion: 'v1',
};
const assignment = {
  workSlot,
  reviewRevisionHash: 'd'.repeat(64),
  mergeBaseSha: '2'.repeat(40),
  lifecycleTargets: [],
  liveLifecycleStateHash: 'e'.repeat(64),
  context: {
    number: 1,
    title: 'PR',
    body: '',
    author: 'test',
    draft: false,
    labels: [],
    files: [
      {
        filename: 'src/a.ts',
        status: 'modified' as const,
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1 @@\n-old\n+new',
      },
    ],
    diff: '',
    additions: 1,
    deletions: 0,
    baseSha: '1'.repeat(40),
    headSha: '3'.repeat(40),
  },
};
const lease = {
  leaseId: 'lease-1',
  attemptId: 'attempt-1',
  leaseCapability: 'lease.capability',
  fencingToken: '1',
  expiresAt: '2126-01-01T00:00:00Z',
  resultReportUntil: '2126-01-01T01:00:00Z',
  renewalCeilingReached: false,
};

describe('Codex server-issued related target', () => {
  it('binds exact prompt/schema and preserves complete comparison evidence', async () => {
    const prepare = jest.fn(
      async (
        prompt: string,
        timeoutMs: number,
        _policy: unknown,
        _gateway: unknown,
        ids: readonly string[],
        suffix: string
      ) =>
        createPreparedProviderInvocation({
          providerKind: ProviderKind.CodexCli,
          providerName: 'codex/test',
          requestedModel: 'model-1',
          timeoutMs,
          request: {
            prompt: prompt + suffix,
            outputSchema: buildCodexRelatedReviewOutputSchema(ids),
          },
        })
    );
    const execute = jest.fn(async () => ({
      content: '',
      actualModel: 'model-1',
      findings: [
        {
          file: 'src/a.ts',
          line: 1,
          severity: 'major' as const,
          title: 'New claim',
          message: 'Unsafe',
          relatedTargetComparisons: [{ targetId, verdict: 'same' as const }],
        },
      ],
      revalidations: [],
    }));
    const provider = {
      prepareInvocation: prepare,
      executePreparedInvocation: execute,
      describePreparedEnvironmentContract: () => ({}),
    } as unknown as CodexProvider;
    const issue = jest.fn(async () => ({
      canonicalContext: context,
      contextHash,
      targets: [target],
    }));
    const adapter = new CodexReviewInvocationAdapter(
      provider,
      new PromptBuilder(DEFAULT_CONFIG as ReviewConfig),
      [assignment],
      10000,
      false,
      undefined,
      false,
      'xhigh',
      undefined,
      undefined,
      undefined,
      {
        issue,
        profile: {
          profileRef: 'codex-default',
          binarySha256: 'c'.repeat(64),
          packageVersion: '0.147.0',
        },
      }
    );
    const invocation = await adapter.prepare({
      workSlot,
      attemptOrdinal: 1,
      executionId: 'execution-1',
    });
    const admission = invocation.relatedTargetAdmission!;
    const semantic = JSON.parse(admission.semanticPreimage);
    const request = JSON.parse(admission.ruleText);
    expect(semantic).toMatchObject({
      contract: 'codex-semantic-identity.v1',
      assignedPaths: ['src/a.ts'],
      contextHash,
      promptHash: sha(request.prompt),
      outputSchemaHash: sha(canonicalJson(request.outputSchema)),
    });
    expect(invocation.manifestFacts.providerRequestEnvelopeHash).toBe(
      sha(admission.semanticPreimage)
    );
    expect(request.prompt).toContain(
      '[ReviewRouter related-target-context.v1]'
    );
    const assembler = new GeneratedProviderInvocationManifestAssembler(
      authorization,
      DEFAULT_CONFIG as ReviewConfig,
      '9'.repeat(64)
    );
    const assembled = await assembler.assemble(invocation);
    expect(JSON.parse(assembled.manifestCanonicalJson).manifestVersion).toBe(3);
    expect(assembled.providerVoteIdentityHash).toBe('c'.repeat(64));
    await expect(
      assembler.assemble({
        ...invocation,
        providerVoteIdentityHash: 'a'.repeat(64),
      })
    ).rejects.toThrow('review_action_v2_provider_vote_lane_missing');
    const { providerVoteIdentityHash: _ignored, ...missingVote } = invocation;
    await expect(assembler.assemble(missingVote)).rejects.toThrow(
      'review_action_v2_provider_vote_lane_missing'
    );
    const observation = await adapter.execute({
      invocation,
      manifest: {
        manifestCanonicalJson: '{}',
        manifestKey: 'a'.repeat(64),
        providerInvocationKey: 'b'.repeat(64),
        providerVoteIdentityHash: 'c'.repeat(64),
      },
      lease,
      sourceExecutionId: 'execution-1',
      sourceReviewRevisionHash: 'd'.repeat(64),
      signal: new AbortController().signal,
    });
    expect(observation.relatedTargetContextHash).toBe(contextHash);
    expect(observation.relatedTargetComparisons).toEqual([
      { findingIndex: 0, targetId, verdict: 'same' },
    ]);
    expect(
      JSON.parse(observation.payloadCanonicalJson).normalizedFindings[0]
        .relatedTargetComparisons
    ).toEqual([{ targetId, verdict: 'same' }]);
  });
  it.each([ReviewTaskKind.LifecycleRevalidation, ReviewTaskKind.PrDescription])(
    'does not request discovery context for independent %s work',
    async (kind) => {
      const slot = { ...workSlot, taskKind: kind };
      const issue = jest.fn(async () => ({
        canonicalContext: context,
        contextHash,
        targets: [target],
      }));
      const provider = {
        prepareInvocation: jest.fn(async (prompt: string, timeoutMs: number) =>
          createPreparedProviderInvocation({
            providerKind: ProviderKind.CodexCli,
            providerName: 'codex/test',
            requestedModel: 'model-1',
            timeoutMs,
            request: { prompt, outputSchema: { type: 'object' } },
          })
        ),
        describePreparedEnvironmentContract: () => ({}),
      } as unknown as CodexProvider;
      const adapter = new CodexReviewInvocationAdapter(
        provider,
        new PromptBuilder(DEFAULT_CONFIG as ReviewConfig),
        [{ ...assignment, workSlot: slot }],
        10000,
        false,
        undefined,
        false,
        'xhigh',
        undefined,
        undefined,
        undefined,
        {
          issue,
          profile: {
            profileRef: 'codex-default',
            binarySha256: 'c'.repeat(64),
            packageVersion: '0.147.0',
          },
        }
      );
      const invocation = await adapter.prepare({
        workSlot: slot,
        attemptOrdinal: 1,
        executionId: 'execution-1',
      });
      expect(issue).not.toHaveBeenCalled();
      expect(
        invocation.manifestFacts.relatedTargetContextCanonicalJson
      ).toBeUndefined();
      expect(invocation.relatedTargetAdmission).toBeUndefined();
    }
  );
});
