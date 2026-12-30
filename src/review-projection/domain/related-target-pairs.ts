/** Model comparisons are hints. The publication authority must independently
 * validate their source observation, issued context and live target before
 * allowing any related-target effect. */
export type RelatedTargetComparison = Readonly<{
  targetId: string;
  verdict: 'same' | 'different' | 'uncertain';
}>;
export type RelatedTargetSource = Readonly<{
  observationId: string;
  findingIndex: number;
  providerVoteIdentityHash: string;
  sourceFindingId: string;
  comparisons: readonly RelatedTargetComparison[];
}>;
export type RelatedTargetPair = Readonly<{
  observationId: string;
  findingIndex: number;
  targetId: string;
  lineageId: string;
}>;
export type RelatedTargetDecision = Readonly<{
  sourceFindingId: string;
  status: 'new' | 'same' | 'uncertain' | 'ambiguous';
  pairs: readonly RelatedTargetPair[];
}>;

/** Conservative one-to-one matching, with provenance retained after selection.
 * targetSetsByObservation must come from the independently checked issued
 * contexts, never be inferred from the model matrix. */
export function resolveRelatedTargetPairs(
  input: Readonly<{
    selected: readonly Readonly<{
      sourceFindingId: string;
      sourceFindingIds: readonly string[];
    }>[];
    sources: readonly RelatedTargetSource[];
    targetSetsByObservation: ReadonlyMap<string, readonly string[]>;
    targets: readonly Readonly<{ targetId: string; lineageId: string }>[];
    authoritativeObservationIds: readonly string[];
    complete: boolean;
  }>
): readonly RelatedTargetDecision[] {
  const authoritative = new Set(input.authoritativeObservationIds);
  const sourceById = new Map(
    input.sources.map((source) => [source.sourceFindingId, source])
  );
  const targetById = new Map(
    input.targets.map((target) => [target.targetId, target])
  );
  const invalid =
    sourceById.size !== input.sources.length ||
    targetById.size !== input.targets.length ||
    authoritative.size !== input.authoritativeObservationIds.length ||
    new Set(
      input.sources.map(
        (source) => `${source.observationId}\0${source.findingIndex}`
      )
    ).size !== input.sources.length;
  const preliminary = input.selected.map((selected) => {
    const ids = selected.sourceFindingIds;
    if (
      !input.complete ||
      invalid ||
      ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      !ids.includes(selected.sourceFindingId)
    )
      return {
        sourceFindingId: selected.sourceFindingId,
        status: 'uncertain' as const,
        pairs: [],
      };
    const pairs: RelatedTargetPair[] = [];
    let hasSame = false;
    let hasNew = false;
    for (const id of ids) {
      const source = sourceById.get(id);
      const expected =
        source && input.targetSetsByObservation.get(source.observationId);
      if (
        !source ||
        !authoritative.has(source.observationId) ||
        !Number.isSafeInteger(source.findingIndex) ||
        source.findingIndex < 0 ||
        !expected ||
        expected.some(
          (targetId, index) =>
            !targetId || (index > 0 && expected[index - 1] >= targetId)
        ) ||
        source.comparisons.length !== expected.length ||
        source.comparisons.some(
          (item, index) =>
            item.targetId !== expected[index] ||
            !['same', 'different', 'uncertain'].includes(item.verdict)
        )
      )
        return {
          sourceFindingId: selected.sourceFindingId,
          status: 'uncertain' as const,
          pairs: [],
        };
      if (source.comparisons.some((item) => item.verdict === 'uncertain'))
        return {
          sourceFindingId: selected.sourceFindingId,
          status: 'uncertain' as const,
          pairs: [],
        };
      const same = source.comparisons.filter((item) => item.verdict === 'same');
      if (same.length > 1)
        return {
          sourceFindingId: selected.sourceFindingId,
          status: 'ambiguous' as const,
          pairs: [],
        };
      if (same.length === 0) {
        hasNew = true;
        continue;
      }
      const target = targetById.get(same[0].targetId);
      if (!target?.lineageId)
        return {
          sourceFindingId: selected.sourceFindingId,
          status: 'uncertain' as const,
          pairs: [],
        };
      hasSame = true;
      pairs.push({
        observationId: source.observationId,
        findingIndex: source.findingIndex,
        targetId: target.targetId,
        lineageId: target.lineageId,
      });
    }
    if (
      hasSame &&
      (hasNew ||
        new Set(pairs.map((pair) => pair.targetId)).size !== 1 ||
        new Set(ids.map((id) => sourceById.get(id)?.providerVoteIdentityHash))
          .size !== ids.length)
    )
      return {
        sourceFindingId: selected.sourceFindingId,
        status: 'ambiguous' as const,
        pairs: [],
      };
    return {
      sourceFindingId: selected.sourceFindingId,
      status: hasSame ? ('same' as const) : ('new' as const),
      pairs,
    };
  });
  const counts = new Map<string, number>();
  for (const decision of preliminary)
    if (decision.status === 'same') {
      const id = decision.pairs[0].targetId;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  return preliminary.map((decision) =>
    decision.status === 'same' &&
    (counts.get(decision.pairs[0].targetId) ?? 0) > 1
      ? { ...decision, status: 'ambiguous' as const, pairs: [] }
      : decision
  );
}

export type RelatedTargetSourceLedgerEntry = Readonly<{
  observationId: string;
  findingIndex: number;
  sourceFindingId: string;
  status: 'same' | 'new' | 'uncertain' | 'ambiguous' | 'filtered';
  targetId?: string;
  lineageId?: string;
}>;

/** Preserve a reference for every accepted finding, including filtered ones. */
export function buildRelatedTargetSourceLedger(
  input: Readonly<{
    sources: readonly RelatedTargetSource[];
    selected: readonly Readonly<{
      sourceFindingId: string;
      sourceFindingIds: readonly string[];
    }>[];
    decisions: readonly RelatedTargetDecision[];
  }>
): readonly RelatedTargetSourceLedgerEntry[] {
  const decisions = new Map(
    input.decisions.map((decision) => [decision.sourceFindingId, decision])
  );
  if (
    decisions.size !== input.decisions.length ||
    decisions.size !== input.selected.length
  )
    throw new Error('related_target_decisions_invalid');
  const bySource = new Map<string, RelatedTargetDecision>();
  for (const selected of input.selected) {
    const decision = decisions.get(selected.sourceFindingId);
    if (!decision || selected.sourceFindingIds.length === 0)
      throw new Error('related_target_decisions_invalid');
    for (const id of selected.sourceFindingIds) {
      if (bySource.has(id)) throw new Error('related_target_source_duplicate');
      bySource.set(id, decision);
    }
  }
  const entries = input.sources.map(
    (source): RelatedTargetSourceLedgerEntry => {
      const decision = bySource.get(source.sourceFindingId);
      const pair = decision?.pairs.find(
        (value) =>
          value.observationId === source.observationId &&
          value.findingIndex === source.findingIndex
      );
      if (decision?.status === 'same' && !pair)
        throw new Error('related_target_pair_missing');
      return {
        observationId: source.observationId,
        findingIndex: source.findingIndex,
        sourceFindingId: source.sourceFindingId,
        status: decision?.status ?? 'filtered',
        ...(pair ? { targetId: pair.targetId, lineageId: pair.lineageId } : {}),
      };
    }
  );
  if (
    new Set(
      entries.map((entry) => `${entry.observationId}\0${entry.findingIndex}`)
    ).size !== entries.length ||
    new Set(entries.map((entry) => entry.sourceFindingId)).size !==
      entries.length ||
    [...bySource.keys()].some(
      (id) => !entries.some((entry) => entry.sourceFindingId === id)
    )
  )
    throw new Error('related_target_source_duplicate');
  return entries.sort((a, b) =>
    a.observationId < b.observationId
      ? -1
      : a.observationId > b.observationId
        ? 1
        : a.findingIndex - b.findingIndex
  );
}
