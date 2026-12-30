import { createHash } from 'node:crypto';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../../review-investigation/domain/canonical-json';

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => {
  throw new Error('review_related_target_readback_invalid');
};

/** Independently bind server readback to the prepared manifest, current
 * execution and slot, attached observation ref and canonical payload. */
export function validateRelatedTargetReadback(
  input: Readonly<{
    value: unknown;
    manifestCanonicalJson: string;
    executionId: string;
    workSlotId: string;
    expectedObservationRefId: string;
    maxObservationBytes: number;
    maxObservationFindings: number;
  }>
) {
  let manifest: unknown;
  try {
    manifest = JSON.parse(input.manifestCanonicalJson);
  } catch {
    return invalid();
  }
  const response = input.value;
  if (
    !record(manifest) ||
    (manifest.manifestVersion !== 2 && manifest.manifestVersion !== 3) ||
    typeof manifest.relatedTargetContextCanonicalJson !== 'string' ||
    !record(response) ||
    response.status !== 'accepted' ||
    typeof response.observationId !== 'string' ||
    !response.observationId ||
    response.observationRefId !== input.expectedObservationRefId ||
    response.observationRefId !==
      'obsref:' +
        sha(
          canonicalJson({
            executionId: input.executionId,
            observationId: response.observationId,
            workSlotId: input.workSlotId,
          })
        ) ||
    response.canonicalContext !== manifest.relatedTargetContextCanonicalJson ||
    typeof response.canonicalContext !== 'string' ||
    response.contextHash !==
      sha('rr.related-target-context.v1\0' + response.canonicalContext) ||
    typeof response.payloadCanonicalJson !== 'string' ||
    typeof response.payloadHash !== 'string' ||
    response.payloadHash !== sha(response.payloadCanonicalJson) ||
    typeof response.byteCount !== 'number' ||
    !Number.isSafeInteger(response.byteCount) ||
    response.byteCount < 0 ||
    response.byteCount > input.maxObservationBytes ||
    response.byteCount !==
      Buffer.byteLength(response.payloadCanonicalJson, 'utf8') ||
    typeof response.findingCount !== 'number' ||
    !Number.isSafeInteger(response.findingCount) ||
    response.findingCount < 0 ||
    response.findingCount > input.maxObservationFindings ||
    typeof response.actualModel !== 'string' ||
    !response.actualModel ||
    typeof response.eligibilityPolicyVersion !== 'string' ||
    !response.eligibilityPolicyVersion ||
    !Array.isArray(response.qualityFlags) ||
    response.qualityFlags.length > 256 ||
    new Set(response.qualityFlags).size !== response.qualityFlags.length ||
    response.qualityFlags.some(
      (x) => typeof x !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(x)
    ) ||
    typeof response.transportAttemptCount !== 'number' ||
    !Number.isSafeInteger(response.transportAttemptCount) ||
    response.transportAttemptCount < 1
  )
    return invalid();
  let payload: unknown;
  try {
    payload = JSON.parse(response.payloadCanonicalJson);
  } catch {
    return invalid();
  }
  if (
    !record(payload) ||
    !Array.isArray(payload.normalizedFindings) ||
    payload.normalizedFindings.length !== response.findingCount ||
    canonicalJson(payload as CanonicalJsonValue) !==
      response.payloadCanonicalJson
  )
    return invalid();
  return Object.freeze({
    observationId: response.observationId,
    payloadCanonicalJson: response.payloadCanonicalJson,
    payloadHash: response.payloadHash,
    byteCount: response.byteCount,
    findingCount: response.findingCount,
    actualModel: response.actualModel,
    qualityFlags: Object.freeze([...response.qualityFlags] as string[]),
    transportAttemptCount: response.transportAttemptCount,
    eligibilityPolicyVersion: response.eligibilityPolicyVersion,
    relatedTargetContextHash: response.contextHash as string,
    relatedTargetContextCanonicalJson: response.canonicalContext,
  });
}
