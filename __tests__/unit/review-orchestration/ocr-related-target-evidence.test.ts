import { createHash } from 'node:crypto';
import { attachOcrRelatedTargetEvidence } from '../../../src/review-orchestration/infrastructure/ocr-related-target-evidence';
import type { OcrNativeComment } from '../../../src/review-orchestration/infrastructure/ocr-review-outcome-contract';
import type { ReviewObservationPayload } from '../../../src/review-orchestration/application';

const target = 'rrt_0123456789abcdef';
const context = JSON.stringify({ targets: [{ targetId: target }] });
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const payload = JSON.stringify({
  normalizedFindings: [{ title: 'finding' }],
  payloadVersion: 2,
});
const observation = {
  payloadCanonicalJson: payload,
  payloadHash: digest(payload),
  byteCount: Buffer.byteLength(payload),
  findingCount: 1,
  actualModel: 'test',
  qualityFlags: [],
  transportAttemptCount: 1,
  schemaValidated: true,
  fullyConsumed: true,
} as ReviewObservationPayload;
const comment = (comparisons: unknown) =>
  ({
    path: 'a.ts',
    content: 'finding',
    suggestionCode: null,
    existingCode: null,
    startLine: null,
    endLine: null,
    category: null,
    severity: null,
    relatedTargetComparisons: comparisons,
  }) as OcrNativeComment;
const good = [{ target_id: target, verdict: 'same' }];

describe('OCR related-target evidence', () => {
  it('binds normalized finding indices after skipped native comments to the exact payload', () => {
    const result = attachOcrRelatedTargetEvidence({
      observation,
      contextCanonicalJson: context,
      comments: [comment(undefined), comment(good)],
      skipped: [{ index: 0 }],
    });
    expect(
      JSON.parse(result.payloadCanonicalJson).normalizedFindings[0]
        .relatedTargetComparisons
    ).toEqual([{ targetId: target, verdict: 'same' }]);
    expect(result.relatedTargetComparisons).toEqual([
      { findingIndex: 0, targetId: target, verdict: 'same' },
    ]);
    expect(result.payloadHash).toBe(digest(result.payloadCanonicalJson));
    expect(result.relatedTargetContextHash).toBe(
      digest('rr.related-target-context.v1\0' + context)
    );
  });
  it.each([
    undefined,
    [],
    [{ target_id: target, verdict: 'maybe' }],
    [{ target_id: 'rrt_aaaaaaaaaaaaaaaa', verdict: 'same' }],
    [{ target_id: target, verdict: 'same', extra: true }],
  ])('rejects missing, incomplete, or malformed model matrix', (raw) => {
    expect(() =>
      attachOcrRelatedTargetEvidence({
        observation,
        contextCanonicalJson: context,
        comments: [comment(raw)],
        skipped: [],
      })
    ).toThrow('review_related_target_matrix_invalid');
  });
  it('accepts a complete empty matrix only when no targets exist', () => {
    const result = attachOcrRelatedTargetEvidence({
      observation,
      contextCanonicalJson: '{"targets":[]}',
      comments: [comment(undefined)],
      skipped: [],
    });
    expect(result.relatedTargetComparisons).toEqual([]);
    expect(
      JSON.parse(result.payloadCanonicalJson).normalizedFindings[0]
        .relatedTargetComparisons
    ).toEqual([]);
  });
});
