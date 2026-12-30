import {
  buildReviewFindingsSchema,
  parseReviewOutputStrict,
} from '../../../src/providers/review-output';

const ids = ['rrt_0000000000000001', 'rrt_0000000000000002'];
const finding = {
  file: 'src/a.ts',
  line: 3,
  severity: 'major',
  title: 'bug',
  message: 'breaks',
  related_target_comparisons: [
    { target_id: ids[0], verdict: 'same' },
    { target_id: ids[1], verdict: 'different' },
  ],
};
const output = (row: unknown) =>
  JSON.stringify({ findings: [row], revalidations: [] });

describe('Codex related-target output', () => {
  it('retains the complete ordered matrix as untrusted evidence', () => {
    expect(
      parseReviewOutputStrict(output(finding), 'Codex', ids).findings[0]
        .relatedTargetComparisons
    ).toEqual([
      { targetId: ids[0], verdict: 'same' },
      { targetId: ids[1], verdict: 'different' },
    ]);
    const schema = buildReviewFindingsSchema(ids) as {
      properties: { findings: { items: { required: string[] } } };
    };
    expect(schema.properties.findings.items.required).toContain(
      'related_target_comparisons'
    );
  });
  it('rejects missing, reordered, foreign and invalid comparisons', () => {
    for (const comparisons of [
      undefined,
      [
        finding.related_target_comparisons[1],
        finding.related_target_comparisons[0],
      ],
      [{ target_id: ids[0], verdict: 'same' }],
      [
        { target_id: ids[0], verdict: 'same' },
        { target_id: ids[1], verdict: 'yes' },
      ],
    ]) {
      expect(() =>
        parseReviewOutputStrict(
          output({ ...finding, related_target_comparisons: comparisons }),
          'Codex',
          ids
        )
      ).toThrow('review_related_target_matrix_invalid');
    }
  });
  it('rejects unnegotiated lifecycle output and non-object results', () => {
    expect(() =>
      parseReviewOutputStrict(JSON.stringify([finding]), 'Codex', ids)
    ).toThrow('review_related_target_output_invalid');
    expect(() =>
      parseReviewOutputStrict(
        JSON.stringify({
          findings: [finding],
          revalidations: [{ targetId: ids[0] }],
        }),
        'Codex',
        ids
      )
    ).toThrow('review_related_target_output_invalid');
  });
  it('requires an explicit empty matrix for an empty target set and preserves legacy output', () => {
    expect(() => parseReviewOutputStrict(output(finding), 'Codex', [])).toThrow(
      'review_related_target_matrix_invalid'
    );
    expect(
      parseReviewOutputStrict(
        output({ ...finding, related_target_comparisons: [] }),
        'Codex',
        []
      ).findings[0].relatedTargetComparisons
    ).toEqual([]);
    expect(
      parseReviewOutputStrict(output(finding), 'Codex').findings[0]
        .relatedTargetComparisons
    ).toBeUndefined();
  });
});
