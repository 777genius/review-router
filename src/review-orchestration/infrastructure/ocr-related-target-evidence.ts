import { createHash } from 'node:crypto';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../../review-investigation/domain/canonical-json';
import type { ReviewObservationPayload } from '../application';
import type { OcrNativeComment } from './ocr-review-outcome-contract';

/** Bind the complete model matrix to the exact normalized finding order. */
export function attachOcrRelatedTargetEvidence(
  input: Readonly<{
    observation: ReviewObservationPayload;
    contextCanonicalJson: string;
    comments: readonly OcrNativeComment[];
    skipped: readonly Readonly<{ index: number }>[];
  }>
): ReviewObservationPayload {
  const invalid = (): never => {
    throw new Error('review_related_target_matrix_invalid');
  };
  const context = JSON.parse(input.contextCanonicalJson) as {
    targets?: unknown;
  };
  if (!Array.isArray(context.targets)) return invalid();
  const targetIds = context.targets.map((target: unknown) => {
    if (!target || typeof target !== 'object' || Array.isArray(target))
      return invalid();
    const id = (target as { targetId?: unknown }).targetId;
    if (typeof id !== 'string' || !/^rrt_[a-f0-9]{16}$/.test(id))
      return invalid();
    return id;
  });
  if (
    targetIds.length > 8 ||
    targetIds.some((id, index) => index > 0 && targetIds[index - 1] >= id)
  )
    return invalid();
  const skipped = new Set(input.skipped.map((item) => item.index));
  if (
    skipped.size !== input.skipped.length ||
    [...skipped].some(
      (index) =>
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= input.comments.length
    )
  )
    return invalid();
  const payload = JSON.parse(input.observation.payloadCanonicalJson) as {
    normalizedFindings?: unknown;
  };
  if (
    !Array.isArray(payload.normalizedFindings) ||
    payload.normalizedFindings.length !==
      input.comments.length - skipped.size ||
    payload.normalizedFindings.length !== input.observation.findingCount
  )
    return invalid();
  const matrix: Array<{
    findingIndex: number;
    targetId: string;
    verdict: 'same' | 'different' | 'uncertain';
  }> = [];
  let findingIndex = 0;
  for (const [commentIndex, comment] of input.comments.entries()) {
    if (skipped.has(commentIndex)) continue;
    // Native JSON omits an empty optional slice, which is complete only when
    // the issued target set is empty.
    const raw =
      comment.relatedTargetComparisons ??
      (targetIds.length === 0 ? [] : undefined);
    if (!Array.isArray(raw) || raw.length !== targetIds.length)
      return invalid();
    const comparisons = raw.map((entry: unknown, index: number) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return invalid();
      const row = entry as Record<string, unknown>;
      if (
        Object.keys(row).sort().join(',') !== 'target_id,verdict' ||
        row.target_id !== targetIds[index] ||
        !['same', 'different', 'uncertain'].includes(String(row.verdict))
      )
        return invalid();
      const verdict = row.verdict as 'same' | 'different' | 'uncertain';
      matrix.push({ findingIndex, targetId: targetIds[index], verdict });
      return { targetId: targetIds[index], verdict };
    });
    const finding = payload.normalizedFindings[findingIndex];
    if (
      !finding ||
      typeof finding !== 'object' ||
      Array.isArray(finding) ||
      Object.hasOwn(finding, 'relatedTargetComparisons')
    )
      return invalid();
    payload.normalizedFindings[findingIndex] = {
      ...finding,
      relatedTargetComparisons: comparisons,
    };
    findingIndex++;
  }
  const canonical = canonicalJson(payload as CanonicalJsonValue);
  const sha = (value: string) =>
    createHash('sha256').update(value, 'utf8').digest('hex');
  return Object.freeze({
    ...input.observation,
    payloadCanonicalJson: canonical,
    payloadHash: sha(canonical),
    byteCount: Buffer.byteLength(canonical, 'utf8'),
    relatedTargetContextHash: sha(
      'rr.related-target-context.v1\0' + input.contextCanonicalJson
    ),
    relatedTargetComparisons: Object.freeze(matrix),
  });
}
