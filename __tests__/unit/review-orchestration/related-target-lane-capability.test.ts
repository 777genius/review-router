import {
  selectRelatedTargetLaneCapability,
  selectRelatedTargetLaneCapabilityV3,
} from '../../../src/review-orchestration/infrastructure/related-target-lane-capability';

const votes = ['a'.repeat(64), 'b'.repeat(64)];
const common = {
  extensionId: 'context.v1',
  canonicalizerDigest: 'c'.repeat(64),
  schemaDigest: 'd'.repeat(64),
  producerReleaseId: 'release',
  binarySha256: 'e'.repeat(64),
};
const lanes = votes.map((providerVoteIdentityHash) => ({
  providerVoteIdentityHash,
  ...common,
}));
const args = {
  value: { version: 2, lanes },
  currentVote: votes[1],
  expectedReviewers: votes.map((providerVoteIdentityHash) => ({
    providerVoteIdentityHash,
    agentKind: 'ocr',
    binarySha256: common.binarySha256,
  })),
  authorizedVotes: votes.map((providerVoteIdentityHash) => ({
    providerVoteIdentityHash,
    providerKind: 'ocr',
  })),
  extensionId: common.extensionId,
  canonicalizerDigest: common.canonicalizerDigest,
  schemaDigest: common.schemaDigest,
  producerReleaseId: common.producerReleaseId,
};
test('selects the exact captured lane after checking the entire roster', () => {
  expect(selectRelatedTargetLaneCapability(args)).toEqual(lanes[1]);
});
test.each([
  { ...args, value: { version: 2, lanes: [...lanes].reverse() } },
  { ...args, value: { version: 2, lanes: [lanes[0], lanes[0]] } },
  {
    ...args,
    value: {
      version: 2,
      lanes: [lanes[0], { ...lanes[1], binarySha256: 'f'.repeat(64) }],
    },
  },
  {
    ...args,
    value: {
      version: 2,
      lanes: [{ ...lanes[0], schemaDigest: 'f'.repeat(64) }, lanes[1]],
    },
  },
  { ...args, currentVote: 'f'.repeat(64) },
  { ...args, authorizedVotes: [args.authorizedVotes[0]] },
  {
    ...args,
    expectedReviewers: [
      args.expectedReviewers[0],
      { ...args.expectedReviewers[1], agentKind: 'codex' },
    ],
  },
])('rejects incomplete, unsorted, mixed or changed frozen roster', (bad) => {
  expect(() => selectRelatedTargetLaneCapability(bad)).toThrow(
    'review_related_context_capability_invalid'
  );
});

describe('V3 independently attested mixed reviewer lanes', () => {
  const ocr = {
    providerVoteIdentityHash: '1'.repeat(64),
    agentKind: 'ocr',
    profileRef: 'ocr-profile',
    packageVersion: 'rr7',
    binarySha256: 'a'.repeat(64),
  };
  const codex = {
    providerVoteIdentityHash: '2'.repeat(64),
    agentKind: 'codex',
    profileRef: 'codex-profile',
    packageVersion: 'codex1',
    binarySha256: 'b'.repeat(64),
  };
  const contracts = {
    ocr: {
      capabilityContract: 'ocr-related-target.v1',
      capabilityDigest: 'c'.repeat(64),
      manifestVersion: 2,
      manifestExtensionId: 'related-target-context.v1',
      manifestCanonicalizerDigest: 'd'.repeat(64),
    },
    codex: {
      capabilityContract: 'codex-related-target.v1',
      capabilityDigest: 'e'.repeat(64),
      manifestVersion: 3,
      manifestExtensionId: 'related-target-codex-context.v1',
      manifestCanonicalizerDigest: 'f'.repeat(64),
    },
  };
  const root = {
    version: 3,
    schemaDigest: '9'.repeat(64),
    producerReleaseId: 'release',
    lanes: [
      { ...ocr, ...contracts.ocr },
      { ...codex, ...contracts.codex },
    ],
  };
  const input = {
    value: root,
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
    expectedContracts: contracts,
    currentVote: codex.providerVoteIdentityHash,
    schemaDigest: root.schemaDigest,
    producerReleaseId: root.producerReleaseId,
  };
  it('selects a Codex lane only after authenticating the complete mixed roster', () => {
    expect(selectRelatedTargetLaneCapabilityV3(input)).toEqual({
      reviewer: codex,
      contract: contracts.codex,
    });
  });
  it.each([
    { ...root, lanes: [...root.lanes].reverse() },
    {
      ...root,
      lanes: [
        root.lanes[0],
        { ...root.lanes[1], binarySha256: '0'.repeat(64) },
      ],
    },
    {
      ...root,
      lanes: [
        { ...root.lanes[0], capabilityDigest: '0'.repeat(64) },
        root.lanes[1],
      ],
    },
    {
      ...root,
      lanes: [root.lanes[0], { ...root.lanes[1], manifestVersion: 2 }],
    },
    { ...root, producerReleaseId: 'other' },
  ])('rejects changed lane, contract, order or producer', (value) => {
    expect(() =>
      selectRelatedTargetLaneCapabilityV3({ ...input, value })
    ).toThrow('review_related_context_capability_invalid');
  });
});
