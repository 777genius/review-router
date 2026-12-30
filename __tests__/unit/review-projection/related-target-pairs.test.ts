import {
  buildRelatedTargetSourceLedger,
  resolveRelatedTargetPairs,
  type RelatedTargetSource,
} from '../../../src/review-projection/domain/related-target-pairs';
const source = (
  id: string,
  observationId: string,
  findingIndex: number,
  a: 'same' | 'different' | 'uncertain',
  b: 'same' | 'different' | 'uncertain' = 'different'
): RelatedTargetSource => ({
  sourceFindingId: id,
  observationId,
  findingIndex,
  providerVoteIdentityHash: observationId,
  comparisons: [
    { targetId: 'a', verdict: a },
    { targetId: 'b', verdict: b },
  ],
});
const run = (
  sources: RelatedTargetSource[],
  selected = sources.map((s) => ({
    sourceFindingId: s.sourceFindingId,
    sourceFindingIds: [s.sourceFindingId],
  })),
  complete = true
) =>
  resolveRelatedTargetPairs({
    sources,
    selected,
    complete,
    targetSetsByObservation: new Map(
      sources.map((s) => [s.observationId, ['a', 'b']])
    ),
    authoritativeObservationIds: [
      ...new Set(sources.map((s) => s.observationId)),
    ],
    targets: [
      { targetId: 'a', lineageId: 'line-a' },
      { targetId: 'b', lineageId: 'line-b' },
    ],
  });
test('preserves source provenance for a unique same pair', () => {
  expect(run([source('f', 'obs', 3, 'same')])).toEqual([
    {
      sourceFindingId: 'f',
      status: 'same',
      pairs: [
        {
          observationId: 'obs',
          findingIndex: 3,
          targetId: 'a',
          lineageId: 'line-a',
        },
      ],
    },
  ]);
});
test('fails closed on incomplete coverage, uncertain or malformed matrices', () => {
  const s = source('f', 'obs', 0, 'same');
  expect(run([s], undefined, false)[0].status).toBe('uncertain');
  expect(run([{ ...s, comparisons: [s.comparisons[0]] }])[0].status).toBe(
    'uncertain'
  );
  expect(
    run([{ ...s, comparisons: [...s.comparisons].reverse() }])[0].status
  ).toBe('uncertain');
  expect(run([source('f', 'obs', 0, 'same', 'uncertain')])[0].status).toBe(
    'uncertain'
  );
});
test('retains merged source references and rejects ambiguous pairs', () => {
  const a = source('f1', 'o1', 2, 'same');
  const b = source('f2', 'o2', 4, 'same');
  const merged = run(
    [a, b],
    [{ sourceFindingId: 'f1', sourceFindingIds: ['f1', 'f2'] }]
  );
  expect(merged[0].pairs.map((p) => [p.observationId, p.findingIndex])).toEqual(
    [
      ['o1', 2],
      ['o2', 4],
    ]
  );
  expect(run([a, b]).map((d) => d.status)).toEqual(['ambiguous', 'ambiguous']);
  expect(run([source('f', 'o', 0, 'different')])[0].status).toBe('new');
});

test('does not merge two same findings from the same reviewer vote', () => {
  const a = source('f1', 'o1', 0, 'same');
  const b = {
    ...source('f2', 'o2', 0, 'same'),
    providerVoteIdentityHash: a.providerVoteIdentityHash,
  };
  const decisions = run(
    [a, b],
    [{ sourceFindingId: 'f1', sourceFindingIds: ['f1', 'f2'] }]
  );
  expect(decisions[0].status).toBe('ambiguous');
});

test('records selected and filtered sources in deterministic order', () => {
  const a = source('f1', 'o2', 2, 'same');
  const b = source('f2', 'o1', 0, 'different');
  const selected = [{ sourceFindingId: 'f1', sourceFindingIds: ['f1'] }];
  expect(
    buildRelatedTargetSourceLedger({
      sources: [a, b],
      selected,
      decisions: run([a, b], selected),
    })
  ).toEqual([
    {
      observationId: 'o1',
      findingIndex: 0,
      sourceFindingId: 'f2',
      status: 'filtered',
    },
    {
      observationId: 'o2',
      findingIndex: 2,
      sourceFindingId: 'f1',
      status: 'same',
      targetId: 'a',
      lineageId: 'line-a',
    },
  ]);
});
