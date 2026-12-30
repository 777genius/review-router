import { relatedTargetCodexContextExtensionV1 } from '../../../src/control-plane/generated/review-action-v2/provider-invocation-manifest-v3';
import { relatedTargetAgentCapabilityDigestsV1 } from '../../../src/control-plane/generated/review-action-v2/review-related-target-capability-digests';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { relatedTargetContextExtensionV1 } from '../../../src/control-plane/generated/review-action-v2/provider-invocation-manifest-v2';
import { reviewActionV2PublishedSchemaDigest } from '../../../src/control-plane/generated/review-action-v2/review-action-v2';
import type { ReviewActionV2Client } from '../../../src/control-plane/review-action-v2-client';
import type { ReviewRunAuthorization } from '../../../src/review-orchestration/application';
import { createRelatedTargetContextReader } from '../../../src/review-orchestration/infrastructure/related-target-capability';

const fixture = JSON.parse(
  readFileSync(
    path.join(__dirname, '../../fixtures/r01-issued-cross.synthetic.json'),
    'utf8'
  )
);
const binarySha256 = 'c'.repeat(64);
const producerReleaseId = 'test-producer';
const authorization = {
  ...fixture.authorization,
  authorizationToken: 'fixture.header.payload.signature',
  producerReleaseId,
  facts: {
    ...fixture.authorization.facts,
    producerReleaseId,
    schemaDigest: reviewActionV2PublishedSchemaDigest,
  },
} as ReviewRunAuthorization;
const capability = {
  ...relatedTargetContextExtensionV1,
  schemaDigest: reviewActionV2PublishedSchemaDigest,
  producerReleaseId,
  binarySha256,
};
const execute = jest.fn();
const client = { execute } as unknown as Pick<ReviewActionV2Client, 'execute'>;
const args = {
  capabilityJson: JSON.stringify(capability),
  authorization,
  binarySha256,
  assignmentHash: fixture.assignmentHash as string,
  client,
};

describe('admitted related-target capability', () => {
  beforeEach(() => execute.mockReset());
  it('does not activate without an admitted capability', () => {
    expect(
      createRelatedTargetContextReader({ ...args, capabilityJson: undefined })
    ).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });
  it('selects an attested OCR lane and uses the final combined assignment', async () => {
    const votes = ['a'.repeat(64), 'b'.repeat(64)];
    const lanes = votes.map((providerVoteIdentityHash) => ({
      providerVoteIdentityHash,
      ...capability,
    }));
    const finalHash = 'e'.repeat(64);
    const read = createRelatedTargetContextReader({
      ...args,
      capabilityJson: JSON.stringify({ version: 2, lanes }),
      currentVote: votes[1],
      expectedReviewers: votes.map((providerVoteIdentityHash) => ({
        providerVoteIdentityHash,
        agentKind: 'ocr',
        binarySha256,
      })),
      authorizedVotes: votes.map((providerVoteIdentityHash) => ({
        providerVoteIdentityHash,
        providerKind: 'ocr',
      })),
      assignmentHash: () => finalHash,
    });
    execute.mockResolvedValue({ ...fixture.result, assignmentHash: finalHash });
    await expect(
      read!({
        executionId: fixture.executionId,
        workSlotId: fixture.workSlotId,
        assignedPaths: fixture.assignedPaths,
      })
    ).resolves.toMatchObject({ contextHash: fixture.result.contextHash });
  });

  it('negotiates each V3 mixed lane against the complete frozen plan', async () => {
    const ocr = {
      providerVoteIdentityHash: 'a'.repeat(64),
      agentKind: 'ocr',
      binarySha256,
      profileRef: 'ocr-profile',
      packageVersion: 'rr7',
    };
    const codex = {
      providerVoteIdentityHash: 'b'.repeat(64),
      agentKind: 'codex',
      binarySha256: 'f'.repeat(64),
      profileRef: 'codex-profile',
      packageVersion: 'codex1',
    };
    const root = {
      version: 3,
      schemaDigest: reviewActionV2PublishedSchemaDigest,
      producerReleaseId,
      lanes: [
        {
          ...ocr,
          capabilityContract: 'ocr-related-target.v1',
          capabilityDigest: relatedTargetAgentCapabilityDigestsV1.ocr,
          manifestVersion: 2,
          manifestExtensionId: relatedTargetContextExtensionV1.extensionId,
          manifestCanonicalizerDigest:
            relatedTargetContextExtensionV1.canonicalizerDigest,
        },
        {
          ...codex,
          capabilityContract: 'codex-related-target.v1',
          capabilityDigest: relatedTargetAgentCapabilityDigestsV1.codex,
          manifestVersion: 3,
          manifestExtensionId: relatedTargetCodexContextExtensionV1.extensionId,
          manifestCanonicalizerDigest:
            relatedTargetCodexContextExtensionV1.canonicalizerDigest,
        },
      ],
    };
    const common = {
      ...args,
      capabilityJson: JSON.stringify(root),
      expectedReviewers: [ocr, codex],
      authorizedVotes: [
        {
          providerVoteIdentityHash: ocr.providerVoteIdentityHash,
          providerKind: 'ocr',
        },
        {
          providerVoteIdentityHash: codex.providerVoteIdentityHash,
          providerKind: 'codex',
        },
      ],
    };
    execute.mockResolvedValue(fixture.result);
    for (const lane of [ocr, codex] as const) {
      const reader = createRelatedTargetContextReader({
        ...common,
        currentVote: lane.providerVoteIdentityHash,
        agentKind: lane.agentKind as 'ocr' | 'codex',
        binarySha256: lane.binarySha256,
      });
      await expect(
        reader!({
          executionId: fixture.executionId,
          workSlotId: fixture.workSlotId,
          assignedPaths: fixture.assignedPaths,
        })
      ).resolves.toMatchObject({ contextHash: fixture.result.contextHash });
    }
    const changed = {
      ...root,
      lanes: [
        root.lanes[0],
        { ...root.lanes[1], capabilityDigest: '0'.repeat(64) },
      ],
    };
    expect(() =>
      createRelatedTargetContextReader({
        ...common,
        capabilityJson: JSON.stringify(changed),
        currentVote: ocr.providerVoteIdentityHash,
        agentKind: 'ocr',
      })
    ).toThrow('review_related_context_capability_invalid');
  });

  it('uses the exact execution, assignment and authorized producer when admitted', async () => {
    execute.mockResolvedValue(fixture.result);
    const read = createRelatedTargetContextReader(args);
    expect(read).toBeDefined();
    const result = await read!({
      executionId: fixture.executionId,
      workSlotId: fixture.workSlotId,
      assignedPaths: fixture.assignedPaths,
    });
    expect(result.targets).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][1]).toEqual({
      authorizationToken: authorization.authorizationToken,
      executionId: fixture.executionId,
      workSlotId: fixture.workSlotId,
    });
  });
  it.each([
    { ...capability, producerReleaseId: 'other' },
    { ...capability, binarySha256: 'd'.repeat(64) },
    { ...capability, schemaDigest: 'e'.repeat(64) },
    { ...capability, canonicalizerDigest: 'f'.repeat(64) },
    { ...capability, extra: true },
  ])(
    'rejects a capability which does not match the admitted producer',
    (bad) => {
      expect(() =>
        createRelatedTargetContextReader({
          ...args,
          capabilityJson: JSON.stringify(bad),
        })
      ).toThrow('review_related_context_capability_invalid');
      expect(execute).not.toHaveBeenCalled();
    }
  );
});
