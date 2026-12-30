/** The server owns the admitted runtime environment. */
export const RELATED_TARGET_REQUIRED_ENV =
  'REVIEW_ROUTER_RELATED_TARGET_CONTEXT_REQUIRED';

export function assertRelatedTargetCapabilityRequirement(
  required: string | undefined,
  capability: string | undefined
): void {
  if (required !== undefined && required !== '1')
    throw new Error('review_related_context_requirement_invalid');
  if (required === '1' && capability === undefined)
    throw new Error('review_related_context_capability_required');
}
