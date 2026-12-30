/** Select a single admitted lane only after checking the complete frozen roster. */
export function selectRelatedTargetLaneCapability(
  input: Readonly<{
    value: unknown;
    expectedReviewers: readonly Readonly<{
      providerVoteIdentityHash: string;
      agentKind: string;
      binarySha256: string;
    }>[];
    authorizedVotes: readonly Readonly<{
      providerVoteIdentityHash: string;
      providerKind: string;
    }>[];
    currentVote: string;
    extensionId: string;
    canonicalizerDigest: string;
    schemaDigest: string;
    producerReleaseId: string;
  }>
): Record<string, unknown> {
  const deny = (): never => {
    throw new Error('review_related_context_capability_invalid');
  };
  const value = input.value;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return deny();
  const root = value as Record<string, unknown>;
  if (
    Object.keys(root).sort().join(',') !== 'lanes,version' ||
    root.version !== 2 ||
    !Array.isArray(root.lanes) ||
    root.lanes.length < 2 ||
    root.lanes.length !== input.expectedReviewers.length ||
    root.lanes.length !== input.authorizedVotes.length
  )
    return deny();
  const byVote = new Map(
    input.expectedReviewers.map((reviewer) => [
      reviewer.providerVoteIdentityHash,
      reviewer,
    ])
  );
  const authByVote = new Map(
    input.authorizedVotes.map((lane) => [lane.providerVoteIdentityHash, lane])
  );
  if (
    byVote.size !== input.expectedReviewers.length ||
    authByVote.size !== input.authorizedVotes.length
  )
    return deny();
  let previous = '';
  let selected: Record<string, unknown> | undefined;
  for (const item of root.lanes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return deny();
    const lane = item as Record<string, unknown>;
    if (
      Object.keys(lane).sort().join(',') !==
        'binarySha256,canonicalizerDigest,extensionId,producerReleaseId,providerVoteIdentityHash,schemaDigest' ||
      typeof lane.providerVoteIdentityHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(lane.providerVoteIdentityHash) ||
      lane.providerVoteIdentityHash <= previous
    )
      return deny();
    previous = lane.providerVoteIdentityHash;
    const reviewer = byVote.get(previous),
      authorized = authByVote.get(previous);
    if (
      !reviewer ||
      reviewer.agentKind !== 'ocr' ||
      !authorized ||
      authorized.providerKind !== 'ocr' ||
      lane.binarySha256 !== reviewer.binarySha256 ||
      lane.extensionId !== input.extensionId ||
      lane.canonicalizerDigest !== input.canonicalizerDigest ||
      lane.schemaDigest !== input.schemaDigest ||
      lane.producerReleaseId !== input.producerReleaseId
    )
      return deny();
    if (previous === input.currentVote) selected = lane;
  }
  if (!selected) return deny();
  return selected;
}

export type RelatedTargetLaneV3Reviewer = Readonly<{
  providerVoteIdentityHash: string;
  agentKind: string;
  profileRef: string;
  packageVersion: string;
  binarySha256: string;
}>;
export type RelatedTargetLaneV3Contract = Readonly<{
  capabilityContract: string;
  capabilityDigest: string;
  manifestVersion: number;
  manifestExtensionId: string;
  manifestCanonicalizerDigest: string;
}>;

/** V3 binds an independently attested semantic contract to every OCR/Codex lane. */
export function selectRelatedTargetLaneCapabilityV3(
  input: Readonly<{
    value: unknown;
    expectedReviewers: readonly RelatedTargetLaneV3Reviewer[];
    authorizedVotes: readonly Readonly<{
      providerVoteIdentityHash: string;
      providerKind: string;
    }>[];
    expectedContracts: Readonly<Record<string, RelatedTargetLaneV3Contract>>;
    currentVote: string;
    schemaDigest: string;
    producerReleaseId: string;
  }>
): Readonly<{
  reviewer: RelatedTargetLaneV3Reviewer;
  contract: RelatedTargetLaneV3Contract;
}> {
  const deny = (): never => {
    throw new Error('review_related_context_capability_invalid');
  };
  if (
    !input.value ||
    typeof input.value !== 'object' ||
    Array.isArray(input.value)
  )
    return deny();
  const root = input.value as Record<string, unknown>;
  if (
    Object.keys(root).sort().join(',') !==
      'lanes,producerReleaseId,schemaDigest,version' ||
    root.version !== 3 ||
    root.schemaDigest !== input.schemaDigest ||
    root.producerReleaseId !== input.producerReleaseId ||
    !Array.isArray(root.lanes) ||
    root.lanes.length < 1 ||
    root.lanes.length !== input.expectedReviewers.length ||
    root.lanes.length !== input.authorizedVotes.length
  )
    return deny();
  const reviewers = new Map(
    input.expectedReviewers.map((item) => [item.providerVoteIdentityHash, item])
  );
  const authorized = new Map(
    input.authorizedVotes.map((item) => [item.providerVoteIdentityHash, item])
  );
  if (
    reviewers.size !== input.expectedReviewers.length ||
    authorized.size !== input.authorizedVotes.length
  )
    return deny();
  let previous = '';
  let selected:
    | ReturnType<typeof selectRelatedTargetLaneCapabilityV3>
    | undefined;
  for (const item of root.lanes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return deny();
    const lane = item as Record<string, unknown>;
    if (
      Object.keys(lane).sort().join(',') !==
        'agentKind,binarySha256,capabilityContract,capabilityDigest,manifestCanonicalizerDigest,manifestExtensionId,manifestVersion,packageVersion,profileRef,providerVoteIdentityHash' ||
      typeof lane.providerVoteIdentityHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(lane.providerVoteIdentityHash) ||
      lane.providerVoteIdentityHash <= previous
    )
      return deny();
    previous = lane.providerVoteIdentityHash;
    const reviewer = reviewers.get(previous),
      vote = authorized.get(previous);
    const contract = reviewer && input.expectedContracts[reviewer.agentKind];
    if (
      !reviewer ||
      !vote ||
      !contract ||
      vote.providerKind !== reviewer.agentKind ||
      lane.agentKind !== reviewer.agentKind ||
      lane.profileRef !== reviewer.profileRef ||
      lane.packageVersion !== reviewer.packageVersion ||
      lane.binarySha256 !== reviewer.binarySha256 ||
      lane.capabilityContract !== contract.capabilityContract ||
      lane.capabilityDigest !== contract.capabilityDigest ||
      lane.manifestVersion !== contract.manifestVersion ||
      lane.manifestExtensionId !== contract.manifestExtensionId ||
      lane.manifestCanonicalizerDigest !== contract.manifestCanonicalizerDigest
    )
      return deny();
    if (previous === input.currentVote) selected = { reviewer, contract };
  }
  return selected ?? deny();
}
