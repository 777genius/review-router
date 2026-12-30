import { assertRelatedTargetCapabilityRequirement } from '../../../src/review-orchestration/infrastructure/related-target-requirement';

test('legacy remains available only when requirement is absent', () => {
  expect(() =>
    assertRelatedTargetCapabilityRequirement(undefined, undefined)
  ).not.toThrow();
  expect(() =>
    assertRelatedTargetCapabilityRequirement('1', undefined)
  ).toThrow('review_related_context_capability_required');
  expect(() =>
    assertRelatedTargetCapabilityRequirement('0', undefined)
  ).toThrow('review_related_context_requirement_invalid');
  expect(() => assertRelatedTargetCapabilityRequirement('', '{}')).toThrow(
    'review_related_context_requirement_invalid'
  );
  expect(() =>
    assertRelatedTargetCapabilityRequirement('1', '{}')
  ).not.toThrow();
});
