import type { RelatedTargetSource } from '../../review-projection/domain/related-target-pairs';
import type { ProviderFailureNotice } from '../../review-execution/domain/provider-failure';
import type { ProviderQuota } from '../../review-execution/domain/provider-quota';
import { createHash } from 'crypto';
import { REVIEW_ROUTER_WEB_ORIGIN } from '../../config/review-router-endpoints';
import type { PRContext, ReviewConfig } from '../../types';
import { PullRequestLoadStatus } from '../../types';
import { trimDiff } from '../../utils/diff';
import { logger } from '../../utils/logger';
import {
  BuildCurrentReviewProjection,
  type BuildCurrentReviewProjectionCommand,
  type CurrentLifecycleInventoryPort,
} from '../../review-projection/application';
import {
  FindingSeverity,
  LifecycleRevalidationVerdict,
  ProjectionCoverageState,
  REVIEW_PROJECTION_ABSOLUTE_LIMITS,
  RevisionFileStatus,
  coverageManifestFileStatusRank,
  type CurrentFindingCandidate,
  type LifecycleRevalidation,
  type LifecycleVerificationContext,
  type ReviewCoverageManifestFile,
  type ReviewProjectionLimits,
  type ReviewComparisonBaseline,
} from '../../review-projection/domain';
import { LegacyReviewProjectionPolicyAdapter } from '../../review-projection/infrastructure/legacy/legacy-review-projection-policy-adapter';
import { riskChangeFromPr } from '../../review-projection/domain/review-risk';
import { reviewerSummarySourceFromPr } from '../../output/reviewer-summary';
import { ReviewExecutionProviderKind } from '../application';
import type {
  AcceptedReviewObservation,
  AcceptedReviewWorkSlotEvidence,
  ReviewProtocolLimits,
  ReviewRunAuthorizationFacts,
  ReviewTaskKind,
} from '../application';
import {
  createReviewPromptCoverageManifest,
  isReviewPromptCoverageComplete,
  ReviewPromptPathCoverageKind,
} from '../domain';
import {
  CurrentReviewProjectionBuilderAdapter,
  type ReviewProjectionCommandFactoryPort,
} from './current-review-projection-builder-adapter';

const productionReviewProjectionPolicyVersion =
  'review-projection-policy.v6-comparison';

export interface ProductionLifecycleVerificationPlan {
  readonly plannedProviderVoteKeys: readonly string[];
  readonly mode: 'report' | 'resolve';
  readonly targetReasonCodes?: Readonly<Record<string, readonly string[]>>;
  readonly witnessesByTargetId: Readonly<
    Record<
      string,
      {
        readonly threadId: string;
        readonly fingerprint: string;
        readonly parentUpdatedAt: string;
        readonly commentStateHash: string;
      }
    >
  >;
  readonly assignedTargetIdsByWorkSlotId: Readonly<
    Record<string, readonly string[]>
  >;
}

export type ProductionWorkAssignmentFacts = {
  readonly workSlotId: string;
  readonly taskKind: ReviewTaskKind;
  readonly providerKind: ReviewExecutionProviderKind;
  readonly providerVoteIdentityHash?: string;
  readonly required: boolean;
  readonly filePaths: readonly string[];
};

export function createProductionReviewProjectionBuilder(input: {
  readonly providerQuota?: () => ProviderQuota | undefined;
  /** Reviewer vote -> requested model, named when a reviewer is skipped. */
  readonly reviewerModels?: ReadonlyMap<string, string>;
  readonly providerFailure?: () => ProviderFailureNotice | undefined;
  readonly authorizationFacts: ReviewRunAuthorizationFacts;
  readonly pr: PRContext;
  readonly config: ReviewConfig;
  readonly protocolLimits: ReviewProtocolLimits;
  readonly assignments: readonly ProductionWorkAssignmentFacts[];
  readonly uncoveredPaths: readonly string[];
  /** Paths an accepted (partial) engine run of this slot never finished. */
  readonly unfinishedPaths?: (workSlotId: string) => readonly string[];
  readonly uncoveredLifecycleTargetIds: readonly string[];
  readonly lifecycleInventory: CurrentLifecycleInventoryPort;
  readonly lifecycleVerification?: ProductionLifecycleVerificationPlan;
  readonly skillsReceipt?: {
    render(
      evidence: readonly AcceptedReviewWorkSlotEvidence[]
    ): string | undefined;
    unavailable(): void;
  };
}) {
  const limits = projectionLimits(input.config, input.protocolLimits);
  const policy = new LegacyReviewProjectionPolicyAdapter(input.config, {
    bannerBaseUrl: REVIEW_ROUTER_WEB_ORIGIN,
    source: reviewerSummarySourceFromPr(input.pr),
    riskChange: riskChangeFromPr(input.pr),
  });
  const projection = new BuildCurrentReviewProjection({
    lifecycleInventory: input.lifecycleInventory,
    findingPolicy: policy,
    lifecyclePolicy: policy,
    presentationPolicy: policy,
    mergeGatePolicy: policy,
    limits,
  });
  return new CurrentReviewProjectionBuilderAdapter(
    projection,
    new ProductionReviewProjectionCommandFactory({
      ...input,
      limits,
    }),
    {
      limits: {
        ...input.protocolLimits,
        maxProjectionBytes: limits.maxProjectionBytes,
      },
      unavailable: () =>
        logger.warn(
          'AI PR description omitted: publication limits leave no optional space.'
        ),
    },
    input.skillsReceipt
      ? {
          ...input.skillsReceipt,
          limits: {
            maxSummaryBytes: limits.maxSummaryBytes,
            maxCheckSummaryBytes: limits.maxCheckSummaryBytes,
            maxProjectionBytes: limits.maxProjectionBytes,
            maxPublicationBodyBytes:
              input.protocolLimits.maxPublicationBodyBytes,
          },
        }
      : undefined
  );
}

class ProductionReviewProjectionCommandFactory implements ReviewProjectionCommandFactoryPort {
  constructor(
    private readonly input: {
      readonly providerQuota?: () => ProviderQuota | undefined;
      readonly reviewerModels?: ReadonlyMap<string, string>;
      readonly providerFailure?: () => ProviderFailureNotice | undefined;
      readonly authorizationFacts: ReviewRunAuthorizationFacts;
      readonly pr: PRContext;
      readonly config: ReviewConfig;
      readonly assignments: readonly ProductionWorkAssignmentFacts[];
      readonly uncoveredPaths: readonly string[];
      readonly unfinishedPaths?: (workSlotId: string) => readonly string[];
      readonly uncoveredLifecycleTargetIds: readonly string[];
      readonly limits: ReviewProjectionLimits;
      readonly lifecycleVerification?: ProductionLifecycleVerificationPlan;
    }
  ) {}

  async create(input: {
    readonly comparisonBaseline?: ReviewComparisonBaseline | null;
    readonly acceptedEvidence: readonly AcceptedReviewWorkSlotEvidence[];
    readonly exhaustedWorkSlotIds: readonly string[];
    readonly exhaustedWorkSlotReasons?: ReadonlyMap<string, string>;
    readonly reviewRevisionHash: string;
    readonly providerQuotaSkippedVotes?: ReadonlyMap<string, ProviderQuota>;
    /** Ordered fallback around the accepted reviewer: failed and unused votes. */
    readonly fallbackReviewers?: Readonly<{
      failedVotes: ReadonlySet<string>;
      unusedVotes: ReadonlySet<string>;
    }>;
  }): Promise<BuildCurrentReviewProjectionCommand> {
    const skipped =
      input.providerQuotaSkippedVotes ?? new Map<string, ProviderQuota>();
    const fallback = input.fallbackReviewers;
    // A quota-skipped reviewer, or one that failed before the accepted
    // fallback reviewer, still counts as a failed provider, but its work no
    // longer decides required coverage. A fallback reviewer that was never
    // needed is not part of this review at all.
    const assignments = this.input.assignments
      .filter(
        (assignment) =>
          !fallback?.unusedVotes.has(assignment.providerVoteIdentityHash ?? '')
      )
      .map((assignment) =>
        skipped.has(assignment.providerVoteIdentityHash ?? '') ||
        fallback?.failedVotes.has(assignment.providerVoteIdentityHash ?? '')
          ? { ...assignment, required: false }
          : assignment
      );
    const evidence = validateAcceptedEvidence({
      assignments,
      evidence: input.acceptedEvidence,
      reviewRevisionHash: input.reviewRevisionHash,
    });
    const authoritativeObservationIds = Object.freeze(
      [...evidence.values()]
        .map(({ observation }) => observation.observationId)
        .sort(compareCodeUnits)
    );
    const lifecycleVerification: LifecycleVerificationContext | undefined = this
      .input.lifecycleVerification
      ? {
          plannedProviderVoteKeys:
            this.input.lifecycleVerification.plannedProviderVoteKeys,
          mode: this.input.lifecycleVerification.mode,
          resolveConfidence:
            this.input.config.reviewThreadLifecycleResolveConfidence,
          targetReasonCodes: this.input.lifecycleVerification.targetReasonCodes,
          observations: [...evidence.entries()].flatMap(
            ([workSlotId, { observation }]) => {
              const plan = this.input.lifecycleVerification!;
              const assigned = plan.assignedTargetIdsByWorkSlotId[workSlotId];
              if (
                !assigned ||
                !plan.plannedProviderVoteKeys.includes(
                  observation.providerVoteIdentityHash
                )
              )
                return [];
              return parseObservation(
                observation.payloadCanonicalJson
              ).normalizedLifecycleRevalidations.map((raw) => {
                const value = toRevalidation(observation, raw);
                const witness = plan.witnessesByTargetId[value.targetId];
                if (
                  !assigned.includes(value.targetId) ||
                  !witness ||
                  value.fingerprint !== witness.fingerprint
                )
                  throw new Error(
                    'review_action_v2_verification_assignment_invalid'
                  );
                return {
                  targetId: value.targetId,
                  threadId: witness.threadId,
                  fingerprint: witness.fingerprint,
                  threadStateHash: witness.commentStateHash,
                  parentCommentUpdatedAt: witness.parentUpdatedAt,
                  reviewedHeadSha: this.input.authorizationFacts.headSha,
                  providerVoteKey: value.providerVoteKey,
                  observationId: observation.observationId,
                  verdict: value.verdict,
                  confidence: value.confidence,
                  reasonCodes: ['accepted_verification'],
                };
              });
            }
          ),
        }
      : undefined;
    const findings: CurrentFindingCandidate[] = [];
    const relatedTargetSources: RelatedTargetSource[] = [];
    const relatedTargetSets = new Map<string, readonly string[]>();
    let unboundFindingCount = 0;
    const revalidations: LifecycleRevalidation[] = [];
    for (const [workSlotId, { observation }] of evidence.entries()) {
      if (
        this.input.lifecycleVerification &&
        assignments.find((assignment) => assignment.workSlotId === workSlotId)
          ?.taskKind !== 'finding_discovery'
      )
        continue;
      const payload = parseObservation(observation.payloadCanonicalJson);
      const contextJson =
        evidence.get(workSlotId)?.relatedTargetContextCanonicalJson;
      let targetIds: readonly string[] | undefined;
      if (contextJson !== undefined) {
        if (
          observation.relatedTargetContextHash !==
          sha256('rr.related-target-context.v1\0' + contextJson)
        )
          throw new Error('review_related_target_context_identity_mismatch');
        const context: unknown = JSON.parse(contextJson);
        if (
          !isRecord(context) ||
          context.version !== 1 ||
          context.reviewedHeadSha !== this.input.authorizationFacts.headSha ||
          context.reviewRevisionHash !== input.reviewRevisionHash ||
          !Array.isArray(context.targets) ||
          context.targets.length > 8
        )
          throw new Error('review_related_target_context_invalid');
        targetIds = context.targets.map((item: unknown) => {
          if (
            !isRecord(item) ||
            typeof item.targetId !== 'string' ||
            !/^rrt_[a-f0-9]{16}$/.test(item.targetId)
          )
            throw new Error('review_related_target_context_invalid');
          return item.targetId;
        });
        if (
          targetIds.some(
            (id, index) => index > 0 && targetIds![index - 1] >= id
          )
        )
          throw new Error('review_related_target_context_invalid');
        relatedTargetSets.set(observation.observationId, targetIds);
      }
      payload.normalizedFindings.forEach((finding, index) => {
        const candidate = toFinding(observation, finding, index);
        findings.push(candidate);
        if (!targetIds) {
          unboundFindingCount++;
          return;
        }
        if (!Array.isArray(finding.relatedTargetComparisons))
          throw new Error('review_related_target_matrix_invalid');
        const comparisons = finding.relatedTargetComparisons.map(
          (value: unknown): RelatedTargetSource['comparisons'][number] => {
            if (
              !isRecord(value) ||
              typeof value.targetId !== 'string' ||
              (value.verdict !== 'same' &&
                value.verdict !== 'different' &&
                value.verdict !== 'uncertain') ||
              Object.keys(value).sort().join(',') !== 'targetId,verdict'
            )
              throw new Error('review_related_target_matrix_invalid');
            return { targetId: value.targetId, verdict: value.verdict };
          }
        );
        relatedTargetSources.push({
          observationId: observation.observationId,
          findingIndex: index,
          providerVoteIdentityHash: observation.providerVoteIdentityHash,
          sourceFindingId: candidate.sourceFindingId,
          comparisons,
        });
      });
      for (const revalidation of payload.normalizedLifecycleRevalidations) {
        revalidations.push(toRevalidation(observation, revalidation));
      }
    }

    if (relatedTargetSets.size > 0 && unboundFindingCount > 0)
      throw new Error('review_related_target_unbound_observation');

    const requiredAssignments = assignments.filter(
      (assignment) =>
        assignment.required &&
        (!this.input.lifecycleVerification ||
          assignment.taskKind === 'finding_discovery')
    );
    const requiredWorkSlotIds = new Set(
      requiredAssignments.map((assignment) => assignment.workSlotId)
    );
    const requiredExhaustedWorkSlotIds = input.exhaustedWorkSlotIds.filter(
      (workSlotId) => requiredWorkSlotIds.has(workSlotId)
    );
    const reviewedFiles = new Set<string>();
    const policyExcludedFiles = new Set<string>();
    const coverageLimitations: string[] = [];
    const observationIncompleteCauses = new Set<string>();
    // Files a stopped engine run never finished stay unreviewed even though
    // its slot produced accepted (partial) evidence.
    const requiredUnfinished = new Set<string>();
    const unfinishedPaths = (workSlotId: string): ReadonlySet<string> =>
      new Set(
        (this.input.unfinishedPaths?.(workSlotId) ?? []).map(
          normalizeManifestPath
        )
      );
    const manifestByPath = new Map<
      string,
      { entry: ReviewCoverageManifestFile; required: boolean }
    >();
    const recordManifestFile = (
      entry: ReviewCoverageManifestFile,
      required: boolean
    ) => {
      const key = normalizeManifestPath(entry.path);
      const existing = manifestByPath.get(key);
      if (!existing) {
        manifestByPath.set(key, { entry, required });
        return;
      }
      if (required !== existing.required) {
        if (required) manifestByPath.set(key, { entry, required });
        return;
      }
      const rank = coverageManifestFileStatusRank(entry.status);
      const existingRank = coverageManifestFileStatusRank(
        existing.entry.status
      );
      // Required work slots keep their weakest coverage so a required gap can
      // never be erased by a stronger view from another lane; optional lanes
      // keep their strongest coverage.
      if (required ? rank < existingRank : rank > existingRank) {
        manifestByPath.set(key, { entry, required });
      }
    };
    const exhaustedWorkSlots = new Set(input.exhaustedWorkSlotIds);
    for (const assignment of assignments) {
      if (
        this.input.lifecycleVerification &&
        assignment.taskKind !== 'finding_discovery'
      )
        continue;
      const accepted = evidence.get(assignment.workSlotId);
      if (!accepted) {
        if (assignment.required) {
          for (const path of assignment.filePaths) {
            recordManifestFile(
              {
                path,
                status: 'unreviewed',
                reason: exhaustedWorkSlots.has(assignment.workSlotId)
                  ? 'the review did not finish for this file'
                  : 'no review result was available for this file',
              },
              true
            );
          }
        }
        continue;
      }
      const unfinished = unfinishedPaths(assignment.workSlotId);
      for (const path of accepted.coverageManifest.paths) {
        recordManifestFile(
          unfinished.has(normalizeManifestPath(path.path))
            ? {
                path: path.path,
                status: 'unreviewed',
                reason: 'the review did not finish this file',
              }
            : promptCoverageToManifestFile(path),
          assignment.required
        );
      }
    }
    for (const path of this.input.uncoveredPaths) {
      recordManifestFile(
        {
          path,
          status: 'unreviewed',
          reason: 'no review work slot covered this file',
        },
        false
      );
    }
    for (const file of this.input.pr.files) {
      recordManifestFile(
        {
          path: file.filename,
          status: 'unreviewed',
          reason: 'no review work slot covered this file',
        },
        false
      );
    }
    for (const assignment of requiredAssignments) {
      const accepted = evidence.get(assignment.workSlotId);
      if (!accepted) {
        coverageLimitations.push(
          `coverage_manifest_missing:${assignment.workSlotId}`
        );
        continue;
      }
      const manifest = accepted.coverageManifest;
      if (
        accepted.observation.qualityFlags.includes(
          'context_inspection_incomplete'
        )
      ) {
        coverageLimitations.push(
          `work_slot_context_inspection_incomplete:${assignment.workSlotId}`
        );
        for (const cause of [
          'review_main_incomplete',
          'review_round_incomplete',
          'review_phase_incomplete',
        ]) {
          if (accepted.observation.qualityFlags.includes(cause)) {
            observationIncompleteCauses.add(cause);
          }
        }
        if (
          accepted.observation.qualityFlags.includes('unverified_native_span')
        ) {
          coverageLimitations.push(
            'Quoted code could not be verified against a unique span in the reviewed file. Affected findings remain at file level without inline anchors or suggested patches.'
          );
        }
      }
      if (
        accepted.observation.qualityFlags.includes('investigation_inconclusive')
      ) {
        coverageLimitations.push(
          `work_slot_investigation_inconclusive:${assignment.workSlotId}`
        );
      }
      const unfinished = unfinishedPaths(assignment.workSlotId);
      if (unfinished.size > 0)
        coverageLimitations.push(
          `work_slot_unfinished_paths:${assignment.workSlotId}`
        );
      for (const path of unfinished) requiredUnfinished.add(path);
      for (const path of manifest.paths) {
        if (unfinished.has(normalizeManifestPath(path.path))) continue;
        if (path.kind === ReviewPromptPathCoverageKind.FullPatch) {
          reviewedFiles.add(path.path);
        } else if (path.kind === ReviewPromptPathCoverageKind.PolicyExcluded) {
          policyExcludedFiles.add(path.path);
        } else {
          coverageLimitations.push(`path_coverage:${path.path}:${path.kind}`);
        }
      }
      if (!isReviewPromptCoverageComplete(manifest)) {
        coverageLimitations.push(
          `work_slot_coverage_incomplete:${assignment.workSlotId}`
        );
      }
    }
    // Like the manifest, a required gap wins: another lane that finished the
    // same file does not make it reviewed.
    for (const path of [...reviewedFiles])
      if (requiredUnfinished.has(normalizeManifestPath(path)))
        reviewedFiles.delete(path);
    const completeLoad =
      this.input.pr.loadCompleteness?.status !==
      PullRequestLoadStatus.Truncated;
    const complete =
      requiredExhaustedWorkSlotIds.length === 0 &&
      completeLoad &&
      this.input.uncoveredPaths.length === 0 &&
      (this.input.lifecycleVerification !== undefined ||
        this.input.uncoveredLifecycleTargetIds.length === 0) &&
      requiredAssignments.every((assignment) =>
        evidence.has(assignment.workSlotId)
      ) &&
      coverageLimitations.length === 0;
    const limitations = [
      ...(!completeLoad
        ? (this.input.pr.loadCompleteness?.omissions ?? []).map(
            (omission) => `pull_request_load:${omission.reason}`
          )
        : []),
      ...requiredExhaustedWorkSlotIds.map((id) => `work_slot_exhausted:${id}`),
      ...this.input.uncoveredPaths.map((path) => `work_slot_uncovered:${path}`),
      ...(this.input.lifecycleVerification
        ? []
        : this.input.uncoveredLifecycleTargetIds
      ).map((targetId) => `lifecycle_target_uncovered:${targetId}`),
      ...coverageLimitations,
    ].sort();
    const incompleteCauses = Object.freeze(
      [
        ...new Set([
          ...requiredExhaustedWorkSlotIds
            .map((workSlotId) =>
              input.exhaustedWorkSlotReasons?.get(workSlotId)
            )
            .filter((reason): reason is string => reason !== undefined),
          ...observationIncompleteCauses,
        ]),
      ].sort()
    );
    const providerExecution = providerExecutionSummary(
      assignments.filter(
        (assignment) => assignment.taskKind === 'finding_discovery'
      ),
      evidence
    );
    const manifestFiles = Object.freeze(
      [...manifestByPath.values()]
        .map(({ entry }) => entry)
        .sort((left, right) => compareCodeUnits(left.path, right.path))
    );
    const comparisonBaseline =
      input.comparisonBaseline?.sourceReviewedHeadSha !==
      this.input.authorizationFacts.headSha
        ? input.comparisonBaseline
        : null;

    const providerQuota = this.input.providerQuota?.();
    const providerFailure = this.input.providerFailure?.();
    const reviewerModels = Object.freeze(
      [
        ...new Set(
          assignments
            .filter(
              (assignment) =>
                assignment.taskKind === 'finding_discovery' &&
                evidence.has(assignment.workSlotId)
            )
            .flatMap((assignment) => {
              const model = this.input.reviewerModels?.get(
                assignment.providerVoteIdentityHash ?? ''
              );
              return model ? [model] : [];
            })
        ),
      ].sort(compareCodeUnits)
    );
    return Object.freeze({
      projectionPolicyVersion: this.input.lifecycleVerification
        ? 'review-projection-policy.v7-lifecycle-verification'
        : productionReviewProjectionPolicyVersion,
      ...(lifecycleVerification ? { lifecycleVerification } : {}),
      authoritativeObservationIds,
      scope: {
        scmRepositoryIdentityId:
          this.input.authorizationFacts.scmRepositoryIdentityId,
        pullRequestNumber: this.input.authorizationFacts.pullRequestNumber,
        baseSha: this.input.authorizationFacts.baseSha,
        reviewedHeadSha: this.input.authorizationFacts.headSha,
        reviewRevisionHash: input.reviewRevisionHash,
      },
      presentation: {
        title: this.input.pr.title,
        author: this.input.pr.author,
        additions: this.input.pr.additions,
        deletions: this.input.pr.deletions,
      },
      providerExecution,
      incompleteCauses,
      ...(providerQuota ? { providerQuota } : {}),
      ...(skipped.size
        ? {
            providerQuotaSkippedReviewers: [...skipped].map(
              ([vote, quota]) => ({
                model: this.input.reviewerModels?.get(vote) ?? vote,
                providerQuota: quota,
              })
            ),
          }
        : {}),
      ...(providerFailure ? { providerFailure } : {}),
      ...(reviewerModels.length ? { reviewerModels } : {}),
      ...(relatedTargetSets.size > 0
        ? {
            relatedTarget: {
              sources: relatedTargetSources,
              targetSetsByObservation: relatedTargetSets,
            },
          }
        : {}),
      currentFindings: Object.freeze(
        findings.sort((left, right) =>
          compareCodeUnits(left.sourceFindingId, right.sourceFindingId)
        )
      ),
      comparisonBaseline,
      priorLineageHints:
        comparisonBaseline?.priorLineageHints ?? Object.freeze([]),
      lifecycleRevalidations: Object.freeze(
        revalidations.sort((left, right) =>
          compareCodeUnits(left.targetId, right.targetId)
        )
      ),
      coverage: {
        state: complete
          ? ProjectionCoverageState.Complete
          : ProjectionCoverageState.Partial,
        mode: 'full' as const,
        totalFiles: this.input.pr.files.length,
        reviewedFiles: reviewedFiles.size,
        unreviewedFiles: Math.max(
          0,
          this.input.pr.files.length -
            reviewedFiles.size -
            policyExcludedFiles.size
        ),
        limitations: Object.freeze(limitations),
        files: manifestFiles,
      },
      revisionFiles: Object.freeze(
        this.input.pr.files.map((file) => ({
          path: file.filename,
          ...(file.previousFilename
            ? { previousPath: file.previousFilename }
            : {}),
          status: toRevisionFileStatus(file.status),
          ...(file.patch ? { patch: file.patch } : {}),
        }))
      ),
      diff: trimDiff(this.input.pr.diff, this.input.limits.maxDiffBytes),
      ...(toFailOnSeverity(this.input.config.failOnSeverity)
        ? { failOnSeverity: toFailOnSeverity(this.input.config.failOnSeverity) }
        : {}),
    });
  }
}

function validateAcceptedEvidence(input: {
  readonly assignments: readonly ProductionWorkAssignmentFacts[];
  readonly evidence: readonly AcceptedReviewWorkSlotEvidence[];
  readonly reviewRevisionHash: string;
}): ReadonlyMap<string, AcceptedReviewWorkSlotEvidence> {
  const assignments = new Map(
    input.assignments.map((assignment) => [assignment.workSlotId, assignment])
  );
  const evidence = new Map<string, AcceptedReviewWorkSlotEvidence>();
  for (const accepted of input.evidence) {
    const { coverageManifest: manifest, workSlotId } = accepted;
    const assignment = assignments.get(workSlotId);
    if (
      manifest.workSlotId !== workSlotId ||
      !assignment ||
      accepted.observation.providerKind !== assignment.providerKind ||
      (assignment.providerVoteIdentityHash !== undefined &&
        accepted.observation.providerVoteIdentityHash !==
          assignment.providerVoteIdentityHash) ||
      evidence.has(workSlotId)
    ) {
      throw new Error('review_projection_coverage_manifest_scope_invalid');
    }
    const rebuilt = createReviewPromptCoverageManifest({
      workSlotId: manifest.workSlotId,
      reviewRevisionHash: input.reviewRevisionHash,
      assignedPaths: [...assignment.filePaths].sort(),
      pathCoverage: manifest.paths,
    });
    if (
      manifest.reviewRevisionHash !== input.reviewRevisionHash ||
      rebuilt.coverageHash !== manifest.coverageHash
    ) {
      throw new Error('review_projection_coverage_manifest_hash_invalid');
    }
    evidence.set(workSlotId, accepted);
  }
  return evidence;
}

function providerExecutionSummary(
  assignments: readonly ProductionWorkAssignmentFacts[],
  evidence: ReadonlyMap<string, AcceptedReviewWorkSlotEvidence>
) {
  const byProvider = new Map<string, ProductionWorkAssignmentFacts[]>();
  for (const assignment of assignments) {
    const vote = assignment.providerVoteIdentityHash ?? assignment.providerKind;
    const providerAssignments = byProvider.get(vote) ?? [];
    providerAssignments.push(assignment);
    byProvider.set(vote, providerAssignments);
  }
  const succeededProviders = [...byProvider.values()].filter(
    (providerAssignments) => {
      const required = providerAssignments.filter(
        (assignment) => assignment.required
      );
      const completionSet =
        required.length > 0 ? required : providerAssignments;
      return completionSet.every((assignment) =>
        evidence.has(assignment.workSlotId)
      );
    }
  ).length;
  return Object.freeze({
    plannedProviders: byProvider.size,
    succeededProviders,
  });
}

type NormalizedObservation = {
  readonly normalizedFindings: readonly Record<string, unknown>[];
  readonly normalizedLifecycleRevalidations: readonly Record<string, unknown>[];
};

function parseObservation(value: string): NormalizedObservation {
  const parsed = JSON.parse(value) as Record<string, unknown>;
  if (
    parsed.payloadVersion !== 2 ||
    !Array.isArray(parsed.normalizedFindings) ||
    !Array.isArray(parsed.normalizedLifecycleRevalidations) ||
    parsed.normalizedFindings.some((item) => !isRecord(item)) ||
    parsed.normalizedLifecycleRevalidations.some((item) => !isRecord(item))
  ) {
    throw new Error('review_action_v2_observation_payload_invalid');
  }
  return {
    normalizedFindings: parsed.normalizedFindings as Record<string, unknown>[],
    normalizedLifecycleRevalidations:
      parsed.normalizedLifecycleRevalidations as Record<string, unknown>[],
  };
}

function toFinding(
  observation: AcceptedReviewObservation,
  value: Record<string, unknown>,
  index: number
): CurrentFindingCandidate {
  const category = optionalString(value.category) ?? 'correctness';
  const title = requireString(value.title, 'finding_title');
  const message = requireString(value.message, 'finding_message');
  const filePath = requireString(value.path, 'finding_file');
  const normalizedFailureModeHash = requireDigest(
    value.normalizedFailureModeHash,
    'finding_failure_mode_hash'
  );
  const startLine = optionalPositiveInteger(value.startLine);
  const endLine = optionalPositiveInteger(value.endLine);
  // §8.2: the OCR normalizer emits a start/end span only for spans verified
  // against the authorized HEAD content. Such an anchor must survive to the
  // final placement verbatim; mark it so the projection never re-anchors it.
  const anchorVerified =
    observation.providerKind === ReviewExecutionProviderKind.Ocr &&
    startLine !== undefined &&
    endLine !== undefined;
  return Object.freeze({
    sourceFindingId: deterministicId('finding', [
      observation.observationId,
      String(index),
    ]),
    category,
    normalizedFailureModeHash,
    ...(observation.providerKind === ReviewExecutionProviderKind.Ocr
      ? { anchorVerified }
      : {}),
    severity: toFindingSeverity(value.severity),
    title,
    message,
    ...(optionalString(value.suggestion)
      ? { suggestion: optionalString(value.suggestion) }
      : {}),
    filePath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(startLine !== undefined ? { line: startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(optionalConfidence(value.placementConfidence) !== undefined
      ? { confidence: optionalConfidence(value.placementConfidence) }
      : {}),
    providerIds: Object.freeze([observation.providerKind]),
    providerVoteKeys: Object.freeze([observation.providerVoteIdentityHash]),
    observationIds: Object.freeze([observation.observationId]),
  });
}

function toRevalidation(
  observation: AcceptedReviewObservation,
  value: Record<string, unknown>
): LifecycleRevalidation {
  const verdict = requireString(value.verdict, 'revalidation_verdict');
  if (
    !Object.values(LifecycleRevalidationVerdict).includes(
      verdict as LifecycleRevalidationVerdict
    )
  ) {
    throw new Error('review_action_v2_revalidation_verdict_invalid');
  }
  if (value.fingerprint != null && typeof value.fingerprint !== 'string') {
    throw new Error('review_action_v2_revalidation_fingerprint_invalid');
  }
  const evidence = Array.isArray(value.evidence)
    ? value.evidence
        .filter(isRecord)
        .filter(
          (item) =>
            typeof item.path === 'string' && typeof item.reason === 'string'
        )
        .map((item) =>
          Object.freeze({
            path: item.path as string,
            reason: item.reason as string,
            ...(optionalPositiveInteger(item.startLine) !== undefined
              ? { startLine: optionalPositiveInteger(item.startLine) }
              : {}),
            ...(optionalPositiveInteger(item.endLine) !== undefined
              ? { endLine: optionalPositiveInteger(item.endLine) }
              : {}),
          })
        )
    : [];
  return Object.freeze({
    evidence: Object.freeze(evidence),
    ...(optionalString(value.fingerprint)
      ? { fingerprint: optionalString(value.fingerprint) }
      : {}),
    targetId: requireString(value.targetId, 'revalidation_target_id'),
    providerVoteKey: observation.providerVoteIdentityHash,
    verdict: verdict as LifecycleRevalidationVerdict,
    ...(optionalConfidence(value.confidence) !== undefined
      ? { confidence: optionalConfidence(value.confidence) }
      : {}),
    ...(optionalString(value.rationale)
      ? { rationale: optionalString(value.rationale) }
      : {}),
  });
}

function projectionLimits(
  config: ReviewConfig,
  protocol: ReviewProtocolLimits
): ReviewProjectionLimits {
  const absolute = REVIEW_PROJECTION_ABSOLUTE_LIMITS;
  return Object.freeze({
    maxProjectionBytes: Math.min(
      protocol.maxProjectionBytes,
      absolute.maxProjectionBytes
    ),
    maxFindings: Math.min(protocol.maxProjectionFindings, absolute.maxFindings),
    maxReferencesPerFinding: absolute.maxReferencesPerFinding,
    maxLineageHints: absolute.maxLineageHints,
    maxLifecycleTargets: Math.min(
      config.reviewThreadLifecycleMaxTargets ?? absolute.maxLifecycleTargets,
      absolute.maxLifecycleTargets
    ),
    maxRevisionFiles: absolute.maxRevisionFiles,
    maxDiffBytes: Math.min(config.diffMaxBytes, absolute.maxDiffBytes),
    maxSummaryBytes: Math.min(
      protocol.maxPublicationBodyBytes,
      absolute.maxSummaryBytes
    ),
    maxCheckSummaryBytes: Math.min(
      protocol.maxPublicationBodyBytes,
      absolute.maxCheckSummaryBytes
    ),
    maxInlineComments: Math.min(
      config.inlineMaxComments,
      protocol.maxPublicationOperations,
      absolute.maxInlineComments
    ),
    maxInlineCommentsPerChunk: Math.min(
      protocol.maxRequestBatchSize,
      absolute.maxInlineCommentsPerChunk
    ),
    maxInlineChunks: Math.min(
      protocol.maxPublicationChunks,
      absolute.maxInlineChunks
    ),
    maxInlineCommentBodyBytes: absolute.maxInlineCommentBodyBytes,
    maxStringBytes: absolute.maxStringBytes,
  });
}

function toRevisionFileStatus(value: string): RevisionFileStatus {
  switch (value) {
    case 'added':
      return RevisionFileStatus.Added;
    case 'removed':
      return RevisionFileStatus.Removed;
    case 'renamed':
      return RevisionFileStatus.Renamed;
    default:
      return RevisionFileStatus.Modified;
  }
}

function toFindingSeverity(value: unknown): FindingSeverity {
  switch (value) {
    case 'critical':
      return FindingSeverity.Critical;
    case 'major':
      return FindingSeverity.Major;
    case 'minor':
      return FindingSeverity.Minor;
    default:
      throw new Error('review_action_v2_finding_severity_invalid');
  }
}

function toFailOnSeverity(value: ReviewConfig['failOnSeverity']) {
  switch (value) {
    case 'critical':
      return FindingSeverity.Critical;
    case 'major':
      return FindingSeverity.Major;
    case 'minor':
      return FindingSeverity.Minor;
    default:
      return undefined;
  }
}

function optionalPositiveInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? (value as number)
    : undefined;
}

function optionalConfidence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requireString(value: unknown, field: string): string {
  const parsed = optionalString(value);
  if (!parsed) throw new Error(`review_action_v2_${field}_invalid`);
  return parsed;
}

function requireDigest(value: unknown, field: string): string {
  const parsed = requireString(value, field);
  if (!/^[a-f0-9]{64}$/u.test(parsed)) {
    throw new Error(`review_action_v2_${field}_invalid`);
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deterministicId(namespace: string, parts: readonly string[]): string {
  return `rr:${namespace}:${sha256(parts.join('\0')).slice(0, 40)}`;
}

export function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function promptCoverageToManifestFile(path: {
  readonly path: string;
  readonly kind: ReviewPromptPathCoverageKind;
}): ReviewCoverageManifestFile {
  switch (path.kind) {
    case ReviewPromptPathCoverageKind.FullPatch:
      return { path: path.path, status: 'full' };
    case ReviewPromptPathCoverageKind.PolicyExcluded:
      return {
        path: path.path,
        status: 'skipped',
        reason: 'excluded by review policy',
      };
    case ReviewPromptPathCoverageKind.SummaryOnly:
      return {
        path: path.path,
        status: 'compacted',
        reason: 'summary-only content in prompt',
      };
    case ReviewPromptPathCoverageKind.TrustedRead:
      // TrustedRead facts are rejected by createReviewPromptCoverageManifest
      // today; the mapping keeps the union exhaustive.
      return {
        path: path.path,
        status: 'compacted',
        reason: 'trusted read without full patch',
      };
    case ReviewPromptPathCoverageKind.Trimmed:
      return {
        path: path.path,
        status: 'metadata-only',
        reason: 'diff trimmed in prompt',
      };
    case ReviewPromptPathCoverageKind.MetadataOnly:
      return {
        path: path.path,
        status: 'metadata-only',
        reason: 'metadata-only content in prompt',
      };
    case ReviewPromptPathCoverageKind.Unavailable:
      return {
        path: path.path,
        status: 'unreviewed',
        reason: 'file content unavailable',
      };
  }
}

function normalizeManifestPath(path: string): string {
  return path.startsWith('./') ? path.slice(2) : path;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
