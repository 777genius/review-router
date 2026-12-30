import { createHash } from 'node:crypto';
import { validateRelatedTargetReadback } from '../../../src/review-orchestration/infrastructure/related-target-readback';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const canonicalContext = '{"targets":[],"version":1}';
const payloadCanonicalJson =
  '{"normalizedFindings":[],"normalizedLifecycleRevalidations":[],"payloadVersion":2}';
const observationId = 'observation-1';
const executionId = 'execution-1';
const workSlotId = 'slot-1';
const observationRefId =
  'obsref:' + sha(JSON.stringify({ executionId, observationId, workSlotId }));
const good = {
  status: 'accepted',
  observationId,
  observationRefId,
  canonicalContext,
  contextHash: sha('rr.related-target-context.v1\0' + canonicalContext),
  payloadCanonicalJson,
  payloadHash: sha(payloadCanonicalJson),
  byteCount: Buffer.byteLength(payloadCanonicalJson),
  findingCount: 0,
  actualModel: 'model',
  qualityFlags: [],
  transportAttemptCount: 1,
  eligibilityPolicyVersion: 'eligibility.v1',
};
const args = {
  value: good,
  executionId,
  workSlotId,
  expectedObservationRefId: observationRefId,
  manifestCanonicalJson: JSON.stringify({
    manifestVersion: 2,
    relatedTargetContextCanonicalJson: canonicalContext,
  }),
  maxObservationBytes: 2000,
  maxObservationFindings: 3,
};

test('accepts a bound server readback', () => {
  expect(validateRelatedTargetReadback(args)).toMatchObject({
    observationId,
    relatedTargetContextCanonicalJson: canonicalContext,
    relatedTargetContextHash: good.contextHash,
  });
});
test('accepts the separately attested V3 Codex manifest with the same context', () => {
  expect(
    validateRelatedTargetReadback({
      ...args,
      manifestCanonicalJson: JSON.stringify({
        manifestVersion: 3,
        relatedTargetContextCanonicalJson: canonicalContext,
      }),
    })
  ).toMatchObject({ observationId });
});
test.each([
  { ...good, observationRefId: 'obsref:other' },
  { ...good, observationId: 'other' },
  { ...good, contextHash: '0'.repeat(64) },
  { ...good, canonicalContext: '{"targets":[],"version":2}' },
  { ...good, payloadHash: '0'.repeat(64) },
  { ...good, findingCount: 1 },
  { ...good, byteCount: 1 },
  { ...good, qualityFlags: ['INVALID FLAG'] },
  { ...good, qualityFlags: ['duplicate', 'duplicate'] },
])('fails closed on mismatched context, identity or payload', (value) => {
  expect(() => validateRelatedTargetReadback({ ...args, value })).toThrow(
    'review_related_target_readback_invalid'
  );
});
