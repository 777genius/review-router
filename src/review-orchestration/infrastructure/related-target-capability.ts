import {
  selectRelatedTargetLaneCapability,
  selectRelatedTargetLaneCapabilityV3,
} from './related-target-lane-capability';
import { relatedTargetCodexContextExtensionV1 } from '../../control-plane/generated/review-action-v2/provider-invocation-manifest-v3';
import { relatedTargetAgentCapabilityDigestsV1 } from '../../control-plane/generated/review-action-v2/review-related-target-capability-digests';
import { assertRelatedTargetCapabilityRequirement } from './related-target-requirement';
import { relatedTargetContextExtensionV1 } from '../../control-plane/generated/review-action-v2/provider-invocation-manifest-v2';
import { reviewActionV2PublishedSchemaDigest } from '../../control-plane/generated/review-action-v2/review-action-v2';
import type { ReviewActionV2Client } from '../../control-plane/review-action-v2-client';
import type { ReviewRunAuthorization } from '../application';
import { issueRelatedTargetContext } from './issued-related-target-context';
import type { OcrReviewInvocationOptions } from './ocr-review-invocation-adapter';

/** Sent only in an admitted server snapshot after the producer is qualified. */
export const RELATED_TARGET_CAPABILITY_ENV =
  'REVIEW_ROUTER_RELATED_TARGET_CONTEXT_CAPABILITY_JSON';

export function createRelatedTargetContextReader(
  input: Readonly<{
    capabilityJson: string | undefined;
    required?: string;
    authorization: ReviewRunAuthorization;
    binarySha256: string;
    assignmentHash: string | (() => string);
    currentVote?: string;
    agentKind?: 'ocr' | 'codex';
    expectedReviewers?: readonly Readonly<{
      providerVoteIdentityHash: string;
      agentKind: string;
      binarySha256: string;
      profileRef?: string;
      packageVersion?: string;
    }>[];
    authorizedVotes?: readonly Readonly<{
      providerVoteIdentityHash: string;
      providerKind: string;
    }>[];
    client: Pick<ReviewActionV2Client, 'execute'>;
  }>
): OcrReviewInvocationOptions['relatedTargetContext'] {
  assertRelatedTargetCapabilityRequirement(
    input.required,
    input.capabilityJson
  );
  if (input.capabilityJson === undefined) return undefined;
  const invalid = (): never => {
    throw new Error('review_related_context_capability_invalid');
  };
  let value: unknown;
  try {
    value = JSON.parse(input.capabilityJson);
  } catch {
    return invalid();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalid();
  const parsed = value as Record<string, unknown>;
  if (parsed.version === 3) {
    if (
      !input.currentVote ||
      !input.agentKind ||
      !input.expectedReviewers ||
      !input.authorizedVotes ||
      input.expectedReviewers.some(
        (item) => !item.profileRef || !item.packageVersion
      )
    )
      return invalid();
    const selected = selectRelatedTargetLaneCapabilityV3({
      value: parsed,
      currentVote: input.currentVote,
      expectedReviewers: input.expectedReviewers.map((item) => ({
        ...item,
        profileRef: item.profileRef!,
        packageVersion: item.packageVersion!,
      })),
      authorizedVotes: input.authorizedVotes,
      schemaDigest: reviewActionV2PublishedSchemaDigest,
      producerReleaseId: input.authorization.facts.producerReleaseId,
      expectedContracts: {
        ocr: {
          capabilityContract: 'ocr-related-target.v1',
          capabilityDigest: relatedTargetAgentCapabilityDigestsV1.ocr,
          manifestVersion: 2,
          manifestExtensionId: relatedTargetContextExtensionV1.extensionId,
          manifestCanonicalizerDigest:
            relatedTargetContextExtensionV1.canonicalizerDigest,
        },
        codex: {
          capabilityContract: 'codex-related-target.v1',
          capabilityDigest: relatedTargetAgentCapabilityDigestsV1.codex,
          manifestVersion: 3,
          manifestExtensionId: relatedTargetCodexContextExtensionV1.extensionId,
          manifestCanonicalizerDigest:
            relatedTargetCodexContextExtensionV1.canonicalizerDigest,
        },
      },
    });
    if (
      selected.reviewer.agentKind !== input.agentKind ||
      selected.reviewer.binarySha256 !== input.binarySha256 ||
      input.authorization.facts.schemaDigest !==
        reviewActionV2PublishedSchemaDigest ||
      input.authorization.producerReleaseId !==
        input.authorization.facts.producerReleaseId ||
      input.authorization.facts.selectedProtocolVersion !== 'review_action_v2'
    )
      return invalid();
    return ({ executionId, workSlotId, assignedPaths }) => {
      const assignmentHash =
        typeof input.assignmentHash === 'function'
          ? input.assignmentHash()
          : input.assignmentHash;
      if (!/^[a-f0-9]{64}$/.test(assignmentHash)) return invalid();
      return issueRelatedTargetContext(input.client, {
        authorization: input.authorization,
        executionId,
        workSlotId,
        assignmentHash,
        assignedPaths,
      });
    };
  }
  const capability =
    parsed.version === 2
      ? (() => {
          if (
            !input.currentVote ||
            !input.expectedReviewers ||
            !input.authorizedVotes
          )
            return invalid();
          const selected = selectRelatedTargetLaneCapability({
            value: parsed,
            currentVote: input.currentVote,
            expectedReviewers: input.expectedReviewers,
            authorizedVotes: input.authorizedVotes,
            extensionId: relatedTargetContextExtensionV1.extensionId,
            canonicalizerDigest:
              relatedTargetContextExtensionV1.canonicalizerDigest,
            schemaDigest: reviewActionV2PublishedSchemaDigest,
            producerReleaseId: input.authorization.facts.producerReleaseId,
          });
          const { providerVoteIdentityHash: _vote, ...rest } = selected;
          return rest;
        })()
      : parsed;
  if (
    parsed.version !== 2 &&
    input.expectedReviewers &&
    input.expectedReviewers.length !== 1
  )
    return invalid();
  if (
    Object.keys(capability).sort().join(',') !==
      'binarySha256,canonicalizerDigest,extensionId,producerReleaseId,schemaDigest' ||
    capability.extensionId !== relatedTargetContextExtensionV1.extensionId ||
    capability.canonicalizerDigest !==
      relatedTargetContextExtensionV1.canonicalizerDigest ||
    capability.schemaDigest !== reviewActionV2PublishedSchemaDigest ||
    capability.schemaDigest !== input.authorization.facts.schemaDigest ||
    capability.producerReleaseId !==
      input.authorization.facts.producerReleaseId ||
    input.authorization.producerReleaseId !==
      input.authorization.facts.producerReleaseId ||
    capability.binarySha256 !== input.binarySha256 ||
    input.authorization.facts.selectedProtocolVersion !== 'review_action_v2' ||
    !/^[a-f0-9]{64}$/.test(input.binarySha256) ||
    (typeof input.assignmentHash === 'string' &&
      !/^[a-f0-9]{64}$/.test(input.assignmentHash))
  )
    return invalid();
  return ({ executionId, workSlotId, assignedPaths }) => {
    const assignmentHash =
      typeof input.assignmentHash === 'function'
        ? input.assignmentHash()
        : input.assignmentHash;
    if (!/^[a-f0-9]{64}$/.test(assignmentHash)) return invalid();
    return issueRelatedTargetContext(input.client, {
      authorization: input.authorization,
      executionId,
      workSlotId,
      assignmentHash,
      assignedPaths,
    });
  };
}
