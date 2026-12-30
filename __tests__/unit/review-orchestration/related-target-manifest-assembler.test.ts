import { createHash } from 'node:crypto';
import {
  canonicalizeProviderInvocationManifestV2,
  providerInvocationIdentityPreimageV1,
} from '../../../src/control-plane/generated/review-action-v2/provider-invocation-manifest-v2';
import { reviewActionV2PublishedSchemaDigest } from '../../../src/control-plane/generated/review-action-v2/review-action-v2';
import {
  ReviewExecutionProviderKind,
  ReviewTaskKind,
  type PreparedReviewInvocation,
  type ReviewRunAuthorization,
} from '../../../src/review-orchestration/application';
import { GeneratedProviderInvocationManifestAssembler } from '../../../src/review-orchestration/infrastructure/codex-review-invocation-adapter';
import type { ReviewConfig } from '../../../src/types';

const hash = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
const digest = 'a'.repeat(64);
const context = JSON.stringify({ version: 1 });
const authorization = {
  facts: {
    workspaceId: 'workspace',
    repositoryConnectionId: 'connection',
    scmRepositoryIdentityId: 'repository',
    pullRequestNumber: 1,
    producerReleaseId: 'release',
    selectedProtocolVersion: 'review_action_v2',
    schemaDigest: reviewActionV2PublishedSchemaDigest,
    providerVoteLanes: [
      {
        providerKind: ReviewExecutionProviderKind.Ocr,
        providerVoteIdentityHash: digest,
      },
    ],
  },
} as unknown as ReviewRunAuthorization;
const invocation = {
  requestedModel: 'model',
  manifestFacts: {
    taskKindSet: [ReviewTaskKind.FindingDiscovery],
    providerKind: ReviewExecutionProviderKind.Ocr,
    providerCapabilityHash: digest,
    providerRequestEnvelopeHash: digest,
    outputSchemaHash: digest,
    filePatchManifestHash: digest,
    contextManifestHash: digest,
    lifecycleTargetSetHash: digest,
    liveLifecycleStateHash: digest,
    toolPolicyHash: digest,
    executionProfile: 'agentic_unbounded_v1',
    baseTreeHash: null,
    environmentContractHash: digest,
    relatedTargetContextCanonicalJson: context,
  },
} as unknown as PreparedReviewInvocation;
const assembler = (auth = authorization) =>
  new GeneratedProviderInvocationManifestAssembler(
    auth,
    {} as ReviewConfig,
    digest
  );

describe('negotiated related-target invocation manifest', () => {
  it('commits the exact context in the v2 manifest and invocation identity', async () => {
    const result = await assembler().assemble(invocation);
    const wire = JSON.parse(result.manifestCanonicalJson);
    expect(wire.manifestVersion).toBe(2);
    expect(wire.relatedTargetContextCanonicalJson).toBe(context);
    expect(result.manifestKey).toBe(
      hash(canonicalizeProviderInvocationManifestV2(wire))
    );
    expect(result.providerInvocationKey).toBe(
      hash(providerInvocationIdentityPreimageV1(result.manifestKey, digest))
    );
    const changed = await assembler().assemble({
      ...invocation,
      manifestFacts: {
        ...invocation.manifestFacts,
        relatedTargetContextCanonicalJson: '{"version":2}',
      },
    });
    expect(changed.manifestKey).not.toBe(result.manifestKey);
    expect(changed.providerInvocationKey).not.toBe(
      result.providerInvocationKey
    );
  });
  it('preserves v1 for ordinary invocations and rejects an old schema or another task', async () => {
    const { relatedTargetContextCanonicalJson: _, ...facts } =
      invocation.manifestFacts;
    expect(
      JSON.parse(
        (await assembler().assemble({ ...invocation, manifestFacts: facts }))
          .manifestCanonicalJson
      ).manifestVersion
    ).toBe(1);
    const old = {
      ...authorization,
      facts: { ...authorization.facts, schemaDigest: 'b'.repeat(64) },
    };
    await expect(assembler(old).assemble(invocation)).rejects.toThrow(
      'review_related_context_not_negotiated'
    );
    await expect(
      assembler().assemble({
        ...invocation,
        manifestFacts: {
          ...invocation.manifestFacts,
          taskKindSet: [ReviewTaskKind.PrDescription],
        },
      })
    ).rejects.toThrow('review_related_context_not_negotiated');
  });
});
