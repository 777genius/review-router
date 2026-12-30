import {
  parseReviewModelDispatchCapability,
  type ReviewModelDispatchCapability,
} from '../control-plane/generated/review-action-v2/review-model-dispatch-contract';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../review-investigation/domain/canonical-json';

export const RELATED_TARGET_MODEL_DISPATCH_MAP_ENV =
  'REVIEW_ROUTER_MODEL_DISPATCH_CAPABILITIES_JSON';

/** Only the checkout-issued canonical map can authorize each reviewer's relay. */
export function parseRelatedTargetModelDispatchMap(
  input: Readonly<{
    raw: string | undefined;
    reviewers: readonly Readonly<{
      reviewerId: string;
      providerIndex: number;
      requestedModel: string;
    }>[];
  }>
): ReadonlyMap<string, ReviewModelDispatchCapability> {
  const deny = (): never => {
    throw new Error('review_related_model_dispatch_invalid');
  };
  if (!input.raw || input.reviewers.length < 1) return deny();
  let value: unknown;
  try {
    value = JSON.parse(input.raw);
  } catch {
    return deny();
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    canonicalJson(value as CanonicalJsonValue) !== input.raw
  )
    return deny();
  const expected = new Set(
    input.reviewers.map((reviewer) => reviewer.reviewerId)
  );
  const map = value as Record<string, unknown>;
  if (
    expected.size !== input.reviewers.length ||
    Object.keys(map).length !== expected.size ||
    Object.keys(map).some((id) => !expected.has(id))
  )
    return deny();
  const result = new Map<string, ReviewModelDispatchCapability>();
  for (const reviewer of input.reviewers) {
    if (!Object.hasOwn(map, reviewer.reviewerId)) return deny();
    let capability: ReviewModelDispatchCapability;
    try {
      capability = parseReviewModelDispatchCapability(map[reviewer.reviewerId]);
    } catch {
      return deny();
    }
    if (
      capability.transport !== 'account_gateway' ||
      capability.providerIndex !== reviewer.providerIndex ||
      (capability.model !== reviewer.requestedModel &&
        capability.configuredModel !== reviewer.requestedModel)
    )
      return deny();
    result.set(reviewer.reviewerId, capability);
  }
  return result;
}
