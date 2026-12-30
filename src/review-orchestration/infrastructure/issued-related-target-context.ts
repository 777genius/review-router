import { createHash } from 'node:crypto';
import type { ReviewActionV2Client } from '../../control-plane/review-action-v2-client';
import {
  RelatedTargetContextIssueStatus,
  ReviewActionV2OperationId,
  reviewActionV2PublishedSchemaDigest,
} from '../../control-plane/generated/review-action-v2/review-action-v2';
import { parseReviewLifecycleTargetWitness } from '../../control-plane/generated/review-action-v2/review-lifecycle-assignment-plan';
import { lifecycleVerificationContract } from '../../control-plane/generated/review-action-v2/companion-contracts';
import {
  renderOcrRelatedTargetSuffix,
  type OcrRelatedTarget,
} from '../../control-plane/generated/review-action-v2/review-ocr-related-context-rule';
import { redactSensitiveText } from '../../control-plane/generated/review-action-v2/review-redaction';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../../review-investigation/domain/canonical-json';

const invalid = (): never => {
  throw new Error('review_related_context_invalid');
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
};
const sha = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

/** Read and verify a transient server-issued context; this grants no lease. */
export async function issueRelatedTargetContext(
  client: Pick<ReviewActionV2Client, 'execute'>,
  input: Readonly<{
    authorization: Readonly<{
      authorizationToken: string;
      facts: Readonly<{
        selectedProtocolVersion: string;
        schemaDigest: string;
        headSha: string;
        reviewRevisionHash: string;
      }>;
    }>;
    executionId: string;
    workSlotId: string;
    assignmentHash: string;
    assignedPaths: readonly string[];
  }>
): Promise<
  Readonly<{
    canonicalContext: string;
    contextHash: string;
    targets: readonly OcrRelatedTarget[];
  }>
> {
  const { authorization } = input;
  if (
    authorization.facts.selectedProtocolVersion !== 'review_action_v2' ||
    authorization.facts.schemaDigest !== reviewActionV2PublishedSchemaDigest ||
    !/^[a-f0-9]{40}$/.test(authorization.facts.headSha) ||
    !/^[a-f0-9]{64}$/.test(authorization.facts.reviewRevisionHash) ||
    !/^[a-f0-9]{64}$/.test(input.assignmentHash) ||
    input.assignedPaths.length === 0 ||
    new Set(input.assignedPaths).size !== input.assignedPaths.length
  )
    return invalid();
  const result = await client.execute(
    ReviewActionV2OperationId.ReviewRelatedTargetContextIssueV1,
    {
      authorizationToken: authorization.authorizationToken,
      executionId: input.executionId,
      workSlotId: input.workSlotId,
    },
    { maxAttempts: 1 }
  );
  try {
    if (
      result.status !== RelatedTargetContextIssueStatus.Issued ||
      result.executionId !== input.executionId ||
      result.workSlotId !== input.workSlotId ||
      result.reviewedHeadSha !== authorization.facts.headSha ||
      result.reviewRevisionHash !== authorization.facts.reviewRevisionHash ||
      result.assignmentHash !== input.assignmentHash ||
      typeof result.contextCanonicalJson !== 'string' ||
      typeof result.contextHash !== 'string' ||
      typeof result.targetsCanonicalJson !== 'string' ||
      Buffer.byteLength(result.contextCanonicalJson, 'utf8') > 65_536 ||
      Buffer.byteLength(result.targetsCanonicalJson, 'utf8') > 4_000
    )
      return invalid();
    const root = object(JSON.parse(result.contextCanonicalJson));
    if (
      canonicalJson(root as CanonicalJsonValue) !==
        result.contextCanonicalJson ||
      Object.keys(root).sort().join(',') !==
        'lifecycleStateHash,reviewRevisionHash,reviewedHeadSha,targets,version' ||
      root.version !== 1 ||
      root.reviewedHeadSha !== authorization.facts.headSha ||
      root.reviewRevisionHash !== authorization.facts.reviewRevisionHash ||
      typeof root.lifecycleStateHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(root.lifecycleStateHash) ||
      !Array.isArray(root.targets) ||
      root.targets.length > 8 ||
      sha('rr.related-target-context.v1\0' + result.contextCanonicalJson) !==
        result.contextHash
    )
      return invalid();
    const witnesses = root.targets.map(parseReviewLifecycleTargetWitness);
    const decoded: unknown = JSON.parse(result.targetsCanonicalJson);
    if (
      !Array.isArray(decoded) ||
      decoded.length !== witnesses.length ||
      canonicalJson(decoded as CanonicalJsonValue) !==
        result.targetsCanonicalJson
    )
      return invalid();
    let previous = '';
    const positions = new Set<string>();
    const targets = decoded.map((value, index) => {
      const row = object(value),
        witness = witnesses[index];
      if (
        !witness ||
        Object.keys(row).sort().join(',') !==
          'fingerprint,line,message,parentUpdatedAt,path,targetId,threadStateHash,title' ||
        !/^rrt_[a-f0-9]{16}$/.test(witness.targetId) ||
        witness.targetId <= previous ||
        witness.targetId !==
          `rrt_${sha(`${witness.threadId}\n${witness.parentId}\n${witness.fingerprint}`).slice(0, 16)}` ||
        witness.parentCreatedAt !== witness.parentUpdatedAt ||
        !['no_prior_since_creation', 'before_cut_unobserved'].includes(
          witness.resolutionHistory.state
        ) ||
        witness.currentLine !== null ||
        !witness.currentPath ||
        !input.assignedPaths.includes(witness.currentPath) ||
        !witness.originalLine ||
        row.targetId !== witness.targetId ||
        row.path !== witness.currentPath ||
        row.line !== witness.originalLine ||
        row.fingerprint !== witness.fingerprint ||
        row.threadStateHash !== witness.commentStateHash ||
        row.parentUpdatedAt !== witness.parentUpdatedAt ||
        typeof row.title !== 'string' ||
        typeof row.message !== 'string' ||
        row.title.length > 512 ||
        row.message.length > 1_200 ||
        [witness.currentPath, row.title, row.message].some(
          (text) => redactSensitiveText(text) !== text
        )
      )
        return invalid();
      previous = witness.targetId;
      const position = JSON.stringify([
        witness.currentPath,
        witness.originalLine,
      ]);
      if (positions.has(position)) return invalid();
      positions.add(position);
      const claim = canonicalJson({
        title: row.title,
        message: row.message,
        diffHunk: null,
      });
      if (
        sha(lifecycleVerificationContract.executor + ':claim\0' + claim) !==
        witness.claimHash
      )
        return invalid();
      return Object.freeze(row as unknown as OcrRelatedTarget);
    });
    // Reject reserved prompt delimiters before any data reaches the model.
    renderOcrRelatedTargetSuffix(targets);
    return Object.freeze({
      canonicalContext: result.contextCanonicalJson,
      contextHash: result.contextHash,
      targets: Object.freeze(targets),
    });
  } catch {
    return invalid();
  }
}
