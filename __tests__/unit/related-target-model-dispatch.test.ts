import { canonicalJson } from '../../src/review-investigation/domain/canonical-json';
import { parseRelatedTargetModelDispatchMap } from '../../src/codex-oauth/related-target-model-dispatch';
const cap = (providerIndex: number, model: string) => ({
  extensionId: 'review-model-dispatch.v2',
  version: 2,
  routeIdentityHash: 'a'.repeat(64),
  transport: 'account_gateway',
  wireProtocol: 'openai-responses',
  outputTokenLimit: 'upstream_request',
  providerIndex,
  model,
  deadline: '2030-01-01T00:00:00.000Z',
  maxRequests: 2,
  maxConcurrentRequests: 1,
  maxRequestBytes: 64000,
  maxResponseBytes: 64000,
  maxOutputTokens: 100,
});
const reviewers = [
  { reviewerId: 'r1', providerIndex: 0, requestedModel: 'model1' },
  { reviewerId: 'r2', providerIndex: 1, requestedModel: 'model2' },
];
const map = { r1: cap(0, 'model1'), r2: cap(1, 'model2') };
test('selects each reviewer capability from the complete frozen roster', () => {
  const selected = parseRelatedTargetModelDispatchMap({
    raw: canonicalJson(map),
    reviewers,
  });
  expect(selected.get('r1')).toEqual(map.r1);
  expect(selected.get('r2')).toEqual(map.r2);
});
test.each([
  undefined,
  JSON.stringify(map),
  canonicalJson({ r1: map.r1 }),
  canonicalJson({ ...map, r3: map.r1 }),
  canonicalJson({ r1: map.r1, r2: { ...map.r2, providerIndex: 0 } }),
  canonicalJson({ r1: map.r1, r2: { ...map.r2, model: 'wrong' } }),
  canonicalJson({
    r1: map.r1,
    r2: { ...map.r2, transport: 'runner_local_responses' },
  }),
])('refuses missing, noncanonical or changed per-lane capability', (raw) => {
  expect(() => parseRelatedTargetModelDispatchMap({ raw, reviewers })).toThrow(
    'review_related_model_dispatch_invalid'
  );
});
