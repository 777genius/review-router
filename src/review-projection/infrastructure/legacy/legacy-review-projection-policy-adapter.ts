import { repeatsHistoricalClaim } from '../../../github/comment-fingerprint';
import { ConsensusEngine } from '../../../analysis/consensus';
import { Deduplicator } from '../../../analysis/deduplicator';
import { FindingFilter } from '../../../analysis/finding-filter';
import { SynthesisEngine } from '../../../analysis/synthesis';
import {
  ThreadLifecycleAggregator,
  currentFindingMatchesTarget,
  currentFindingTargetSimilarity,
} from '../../../analysis/thread-lifecycle';
import { getBlockingFindingBreakdown } from '../../../output/severity-gate';
import {
  FileChange,
  Finding,
  LifecycleReasonCode,
  LifecycleTarget,
  LifecycleThreadRecord,
  PRContext,
  ProviderResult,
  Review,
  ReviewConfig,
  Severity,
} from '../../../types';
import {
  chooseBestAddedLineForComment,
  mapLinesToPositions,
} from '../../../utils/diff';
import {
  CheckConclusion,
  CurrentFindingCandidate,
  FindingOccurrence,
  FindingOccurrenceState,
  FindingPlacementDecision,
  FindingPlacementKind,
  FindingSeverity,
  LifecycleProjectionDecision,
  LifecycleRevalidationVerdict,
  LifecycleTargetDisposition,
  MergeGateConclusion,
  ProjectionCoverageState,
  RecurrenceLink,
  RevisionFile,
  RevisionFileStatus,
  SelectedCurrentFinding,
} from '../../domain/review-projection';
import { isAnchoredOpenThread } from '../../domain/current-review-projector';
import {
  findingLocationLabel,
  isReviewerSummaryIncomplete,
  limitReviewerPostedMarkdown,
  renderReviewerSummaryMarkdown,
  toReviewerSummaryFinding,
  type ReviewerLifecycleLine,
  type ReviewerSummaryOptions,
} from '../../../output/reviewer-summary';
import {
  CurrentFindingPolicyPort,
  LinkRecurrencesQuery,
  EvaluateMergeGateQuery,
  MergeGateDecision,
  ProjectedReviewPresentation,
  ProjectLifecycleQuery,
  ProjectReviewPresentationQuery,
  ReviewLifecyclePolicyPort,
  ReviewMergeGatePolicyPort,
  ReviewPresentationPolicyPort,
  SelectCurrentFindingsQuery,
} from '../../application/review-projection-ports';

type FindingWithProjectionMetadata = Finding & {
  readonly projectionSourceFindingId: string;
  readonly projectionCategory: string;
  readonly projectionFailureModeHash: string;
  readonly projectionSymbolAnchor?: string;
  readonly projectionTrustedMarker?: string;
  readonly projectionObservationIds: readonly string[];
};

/**
 * Anti-corruption adapter for the current v1 review policies. It owns mapping
 * only; the review-projection domain remains independent of legacy Review types.
 */
export class LegacyReviewProjectionPolicyAdapter
  implements
    CurrentFindingPolicyPort,
    ReviewLifecyclePolicyPort,
    ReviewPresentationPolicyPort,
    ReviewMergeGatePolicyPort
{
  private readonly consensus: ConsensusEngine;
  private readonly synthesis: SynthesisEngine;

  constructor(
    private readonly config: ReviewConfig,
    private readonly summaryOptions: ReviewerSummaryOptions = {}
  ) {
    this.consensus = new ConsensusEngine({
      minAgreement: Math.max(1, config.inlineMinAgreement),
      minSeverity: 'minor',
      maxComments: config.inlineMaxComments,
    });
    this.synthesis = new SynthesisEngine(config);
  }

  async selectCurrent(
    query: SelectCurrentFindingsQuery
  ): Promise<readonly SelectedCurrentFinding[]> {
    // Provider identities here come from accepted observations. Require every
    // original contributor. Native security is a factual category too; generic
    // correctness has no separate bug-type witness in the accepted contract.
    // Dedup can retain one source's category while
    // replacing its text with another source's explanation.
    const producerClassifiedBugIds = new Set(
      query.findings
        .filter(
          (finding) =>
            (finding.category === 'bug' || finding.category === 'security') &&
            finding.providerIds.length > 0 &&
            finding.providerIds.every((provider) => provider === 'ocr')
        )
        .map((finding) => finding.sourceFindingId)
    );
    const legacyFindings = query.findings.map(toLegacyFinding);
    const deduped = new Deduplicator().dedupe(legacyFindings);
    // Keep insufficiently corroborated findings visible in the summary.
    // Inline placement enforces the threshold separately.
    const consensus = this.consensus.filter(deduped, {
      retainBelowAgreement: true,
    });
    const contributorsFor = (finding: Finding) => {
      const memberIds = new Set(finding.sourceFindingIds);
      return query.findings.filter((candidate) =>
        memberIds.has(candidate.sourceFindingId)
      );
    };
    const filtered = new FindingFilter().filter(consensus, query.diff, {
      allowUnanchoredFindings: true,
      isVerifiedAnchor: (finding) =>
        hasVerifiedLegacyAnchor(finding, contributorsFor(finding)),
      isProducerClassifiedBug: (finding) => {
        const sourceIds = finding.sourceFindingIds ?? [];
        return (
          sourceIds.length > 0 &&
          sourceIds.every((id) => producerClassifiedBugIds.has(id))
        );
      },
    }).findings;

    return filtered.map((finding) => {
      const metadata = finding as FindingWithProjectionMetadata;
      const contributors = contributorsFor(finding);
      const representative =
        contributors.find(
          (candidate) =>
            candidate.sourceFindingId === metadata.projectionSourceFindingId
        ) ?? contributors[0];
      if (!representative) {
        throw new Error('legacy finding policy returned an unknown finding');
      }

      const requiresVerifiedAnchor = contributors.some(
        (candidate) => candidate.anchorVerified !== undefined
      );
      const anchorVerified = hasVerifiedLegacyAnchor(finding, contributors);
      const selected = {
        ...representative,
        sourceFindingId: representative.sourceFindingId,
        sourceFindingIds: sortedUnique(
          contributors.map((candidate) => candidate.sourceFindingId)
        ),
        ...(requiresVerifiedAnchor ? { anchorVerified } : {}),
        severity: toProjectionSeverity(finding.severity),
        title: finding.title,
        message: finding.message,
        ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
        filePath: finding.file,
        ...(finding.startLine !== undefined
          ? { startLine: finding.startLine }
          : {}),
        line: finding.line,
        ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}),
        ...(finding.confidence !== undefined
          ? { confidence: finding.confidence }
          : {}),
        providerIds: sortedUnique(
          contributors.flatMap((candidate) => candidate.providerIds)
        ),
        providerVoteKeys: sortedUnique(
          contributors.flatMap((candidate) => candidate.providerVoteKeys)
        ),
        observationIds: sortedUnique(
          contributors.flatMap((candidate) => candidate.observationIds)
        ),
      };
      if (requiresVerifiedAnchor && !anchorVerified) {
        const {
          startLine: _startLine,
          line: _line,
          endLine: _endLine,
          suggestion: _suggestion,
          ...unanchored
        } = selected;
        return unanchored;
      }
      return selected;
    });
  }

  recurrenceVetoTargetIds(query: {
    readonly findings: readonly CurrentFindingCandidate[];
    readonly inventory: ProjectLifecycleQuery['inventory'];
  }): readonly string[] {
    return query.inventory.targets
      .filter((target) =>
        query.findings.some((finding) =>
          currentFindingMatchesTarget(
            toLegacyFinding(finding),
            toLegacyLifecycleTarget(target)
          )
        )
      )
      .map((target) => target.targetId);
  }

  linkRecurrences(query: LinkRecurrencesQuery): readonly RecurrenceLink[] {
    const pairs = query.inventory.targets
      .filter(isAnchoredOpenThread)
      .flatMap((target) => {
        const legacyTarget = toLegacyLifecycleTarget(target);
        return query.findings.flatMap((finding) => {
          const legacyFinding = toLegacyFinding(finding);
          return currentFindingMatchesTarget(legacyFinding, legacyTarget)
            ? [
                {
                  sourceFindingId: finding.sourceFindingId,
                  targetId: target.targetId,
                  sameSeverity: Number(finding.severity === target.severity),
                  similarity: currentFindingTargetSimilarity(
                    legacyFinding,
                    legacyTarget
                  ),
                },
              ]
            : [];
        });
      })
      .sort(
        (left, right) =>
          // One finding may mention two known problems; its severity tells
          // which one it is mainly about.
          right.sameSeverity - left.sameSeverity ||
          right.similarity - left.similarity ||
          left.targetId.localeCompare(right.targetId) ||
          left.sourceFindingId.localeCompare(right.sourceFindingId)
      );
    const findings = new Set<string>();
    const targets = new Set<string>();
    const links = pairs.flatMap(({ sourceFindingId, targetId }) => {
      if (findings.has(sourceFindingId) || targets.has(targetId)) return [];
      findings.add(sourceFindingId);
      targets.add(targetId);
      return [{ sourceFindingId, targetId }];
    });
    // A GitLab discussion may keep the old head even when the issue is
    // reported on exactly the same line. Never manufacture a current anchor
    // or use this fallback for resolution. Only a unique active lineage and
    // a unique verified finding on that line can stand in for a live link.
    for (const hint of query.priorLineageHints) {
      if (!hint.active || !hint.line || hint.trustedMarker !== hint.lineageId)
        continue;
      const threads = query.inventory.targets.filter(
        (target) => target.trustedMarker === hint.lineageId
      );
      const thread = threads[0];
      if (
        threads.length !== 1 ||
        !thread ||
        targets.has(thread.targetId) ||
        thread.currentLine !== undefined ||
        thread.disposition === LifecycleTargetDisposition.CommandSuppressed ||
        thread.currentPath !== hint.filePath ||
        thread.originalLine !== hint.line
      )
        continue;
      const sameLine = (item: { filePath: string; line?: number }) =>
        item.filePath === hint.filePath && item.line === hint.line;
      const candidates = query.findings.filter(sameLine);
      const candidate = candidates[0];
      if (
        candidates.length !== 1 ||
        !candidate ||
        candidate.anchorVerified !== true ||
        findings.has(candidate.sourceFindingId) ||
        hint.category !== candidate.category ||
        hint.symbolAnchor !== candidate.symbolAnchor ||
        // PriorLineageHint does not store a suggestion, so we cannot prove
        // that a current suggestion was present in the previous finding.
        Boolean(candidate.suggestion?.trim()) ||
        query.priorLineageHints.some(
          (other) => other !== hint && other.active && sameLine(other)
        ) ||
        !repeatsHistoricalClaim(hint.message, candidate.message) ||
        !currentFindingMatchesTarget(
          toLegacyFinding(candidate),
          toLegacyLifecycleTarget(thread)
        )
      )
        continue;
      findings.add(candidate.sourceFindingId);
      targets.add(thread.targetId);
      links.push({
        sourceFindingId: candidate.sourceFindingId,
        targetId: thread.targetId,
      });
    }
    return links;
  }

  async projectLifecycle(
    query: ProjectLifecycleQuery
  ): Promise<readonly LifecycleProjectionDecision[]> {
    const targets = query.inventory.targets
      .filter(
        (target) =>
          target.disposition !== LifecycleTargetDisposition.CommandSuppressed
      )
      .map(toLegacyLifecycleTarget);
    const skipped = query.inventory.targets
      .filter(
        (target) =>
          target.disposition === LifecycleTargetDisposition.CommandSuppressed
      )
      .map((target) =>
        legacyLifecycleRecord(toLegacyLifecycleTarget(target), [
          'command_dismissed',
        ])
      );
    const manualAttention = query.inventory.targets
      .filter(
        (target) => target.disposition === LifecycleTargetDisposition.HumanReply
      )
      .map((target) =>
        legacyLifecycleRecord(toLegacyLifecycleTarget(target), ['human_reply'])
      );
    const providerResults = lifecycleProviderResults(query);
    const lifecycle = new ThreadLifecycleAggregator().aggregate({
      mode:
        this.config.reviewThreadLifecycle === 'resolve' ? 'resolve' : 'report',
      targets,
      plannedProviders: query.lifecycleVerification?.plannedProviderVoteKeys
        ? [...query.lifecycleVerification.plannedProviderVoteKeys]
        : providerResults.map((result) => result.name),
      providerResults,
      currentFindings: query.findings.map(toLegacyFinding),
      initialManualAttention: manualAttention,
      skipped,
      warnings: [...query.inventory.warnings],
      inventoryFailed: !query.inventory.complete,
      config: this.config,
    });

    const decisions = new Map<string, LifecycleProjectionDecision>();
    const collect = (
      records: readonly LifecycleThreadRecord[],
      verdict: LifecycleRevalidationVerdict
    ): void => {
      for (const record of records) {
        decisions.set(record.target.targetId, {
          targetId: record.target.targetId,
          verdict,
          reasonCodes: sortedUnique(record.reasonCodes),
          ...(verdict === LifecycleRevalidationVerdict.StillValid &&
          record.reasonCodes.includes('current_finding_present')
            ? {
                currentSourceFindingIds: sortedUnique(
                  query.findings
                    .filter((finding) =>
                      currentFindingMatchesTarget(
                        toLegacyFinding(finding),
                        record.target
                      )
                    )
                    .flatMap((finding) => finding.sourceFindingIds)
                ),
              }
            : {}),
        });
      }
    };
    collect(
      [...lifecycle.resolvedCandidates, ...lifecycle.resolvedByLifecycle],
      LifecycleRevalidationVerdict.Resolved
    );
    collect(
      lifecycle.previousStillValid,
      LifecycleRevalidationVerdict.StillValid
    );
    collect(
      [
        ...lifecycle.previousUncertain,
        ...lifecycle.mutationSkipped,
        ...lifecycle.manualAttention,
        ...lifecycle.skipped,
      ],
      LifecycleRevalidationVerdict.Uncertain
    );

    for (const targetId of query.recurrenceVetoTargetIds ?? [])
      decisions.set(targetId, {
        targetId,
        verdict: LifecycleRevalidationVerdict.StillValid,
        reasonCodes: ['current_finding_present'],
        currentSourceFindingIds:
          decisions.get(targetId)?.currentSourceFindingIds,
      });
    return Array.from(decisions.values()).sort((left, right) =>
      left.targetId.localeCompare(right.targetId)
    );
  }

  async projectPresentation(
    query: ProjectReviewPresentationQuery
  ): Promise<ProjectedReviewPresentation> {
    const activeOccurrences = query.occurrences.filter(
      (occurrence) =>
        occurrence.state !== FindingOccurrenceState.Resolved &&
        occurrence.state !== FindingOccurrenceState.SuppressedByHuman
    );
    const currentOccurrences = activeOccurrences.filter(isCurrentOccurrence);
    const pendingAgreement = currentOccurrences.filter(
      (occurrence) =>
        !this.hasRequiredInlineAgreement(occurrence.providerVoteKeys)
    ).length;
    const legacyFindings = new Map(
      currentOccurrences.map((occurrence) => [
        occurrence,
        toLegacyFinding(occurrence),
      ])
    );
    const pr = toLegacyPrContext(query);
    const review = this.synthesis.synthesizeWithProviderExecutionSummary(
      [...legacyFindings.values()],
      pr,
      {
        planned: query.providerExecution.plannedProviders,
        succeeded: query.providerExecution.succeededProviders,
      }
    );
    const placements = query.occurrences.map((occurrence) =>
      this.placeOccurrence(
        occurrence,
        review,
        query.revisionFiles,
        legacyFindings.get(occurrence)
      )
    );
    const incomplete = isReviewerSummaryIncomplete({
      incomplete:
        query.coverage.state === ProjectionCoverageState.Partial ||
        query.reviewPresentation?.state === 'incomplete',
      metrics: review.metrics,
    });
    const verification = query.reviewPresentation?.verification;
    const currentContributorIds = new Set(
      currentOccurrences.flatMap((occurrence) => occurrence.sourceFindingIds)
    );
    const currentRiskFindings = (query.sourceFindings ?? [])
      .filter((finding) => currentContributorIds.has(finding.sourceFindingId))
      .map(toLegacyFinding);
    let summaryBody = limitReviewerPostedMarkdown(
      renderReviewerSummaryMarkdown({
        ...this.summaryOptions,
        currentRiskFindings,
        ...(this.summaryOptions.source
          ? {
              source: {
                ...this.summaryOptions.source,
                headSha: query.scope.reviewedHeadSha,
              },
            }
          : {}),
        language: this.config.outputLanguage,
        reviewPresentation: query.reviewPresentation,
        findings: currentOccurrences.map((occurrence) => ({
          ...toReviewerSummaryFinding(toLegacyFinding(occurrence)),
          lineageId: occurrence.lineageId,
          previous:
            query.reviewPresentation?.variant === 'update' &&
            occurrence.state !== FindingOccurrenceState.New,
        })),
        metrics: review.metrics,
        incomplete,
        incompleteCauses: query.incompleteCauses,
        providerQuota: query.providerQuota,
        providerQuotaSkippedReviewers: query.providerQuotaSkippedReviewers,
        providerFailure: query.providerFailure,
        coverage: {
          complete: query.coverage.state === ProjectionCoverageState.Complete,
          totalFiles: query.coverage.totalFiles,
          reviewedFiles: query.coverage.reviewedFiles,
          unreviewedFiles: query.coverage.unreviewedFiles,
          mode: query.coverage.mode,
          limitations: query.coverage.limitations,
          files: query.coverage.files,
        },
        lifecycle: lifecycleLinesForSummary(query.occurrences, query.lifecycle),
        ...(verification
          ? {
              verification: {
                ...verification,
                closureStatuses: (query.lifecycle?.facts ?? []).flatMap(
                  (fact) =>
                    fact.verification?.confirmationState ===
                    'fix_confirmed_thread_open'
                      ? [fact.verification.mutationStatus]
                      : []
                ),
              },
            }
          : {}),
        reviewInfo: {
          headSha: query.scope.reviewedHeadSha,
          baseSha: query.scope.baseSha,
          ...(query.reviewerModels
            ? { reviewerModels: query.reviewerModels }
            : {}),
        },
      })
    );

    if (pendingAgreement > 0) {
      summaryBody = limitReviewerPostedMarkdown(
        [
          `**Reviewer agreement:** ${pendingAgreement} finding(s) have fewer than ${this.config.inlineMinAgreement} independent reviewer votes. They remain visible in this summary, not inline; configured severity checks can still apply.`,
          '',
          summaryBody,
        ].join('\n')
      );
    }

    return {
      summaryBody,
      checkName: 'ReviewRouter',
      checkTitle: incomplete
        ? query.coverage.state === ProjectionCoverageState.Partial
          ? 'Review incomplete - partial coverage'
          : review.metrics.providersUsed > 0 &&
              review.metrics.providersSuccess === 0
            ? 'Review incomplete - no successful providers'
            : 'Review incomplete - unverified previous findings'
        : 'Review completed',
      checkSummary: summaryBody,
      checkConclusion: incomplete ? CheckConclusion.Neutral : undefined,
      placements,
    };
  }

  evaluateMergeGate(query: EvaluateMergeGateQuery): MergeGateDecision {
    const eligible = query.occurrences.filter(isCurrentOccurrence);
    const threshold = query.failOnSeverity;
    const blockingLineageIds = threshold
      ? eligible
          .filter((occurrence) =>
            this.isBlockingOccurrence(occurrence, threshold)
          )
          .map((occurrence) => occurrence.lineageId)
      : [];
    const blockingConfirmedLifecycleTargetIds = threshold
      ? (query.lifecycleVerificationFacts ?? [])
          .filter(
            (fact) =>
              fact.confirmationState === 'confirmed_open' &&
              fact.severity !== 'unknown' &&
              { critical: 3, major: 2, minor: 1 }[fact.severity] >=
                { critical: 3, major: 2, minor: 1 }[threshold]
          )
          .map((fact) => fact.targetId)
      : [];
    const targetBlocking = query.lifecycleVerificationFacts
      ? {
          blockingConfirmedLifecycleTargetIds: sortedUnique(
            blockingConfirmedLifecycleTargetIds
          ),
        }
      : {};
    const incomplete =
      query.coverage.state === ProjectionCoverageState.Partial ||
      !query.lifecycleInventoryComplete;

    if (
      blockingLineageIds.length > 0 ||
      blockingConfirmedLifecycleTargetIds.length > 0
    ) {
      return {
        conclusion: MergeGateConclusion.Fail,
        blockingLineageIds: sortedUnique(blockingLineageIds),
        ...targetBlocking,
        reasonCodes: [
          ...(blockingLineageIds.length ? ['blocking_current_findings'] : []),
          ...(blockingConfirmedLifecycleTargetIds.length
            ? ['blocking_confirmed_lifecycle_targets']
            : []),
          ...(incomplete ? ['partial_coverage'] : []),
        ],
      };
    }
    if (incomplete) {
      return {
        conclusion: MergeGateConclusion.Inconclusive,
        blockingLineageIds: [],
        ...targetBlocking,
        reasonCodes: ['partial_coverage'],
      };
    }
    return {
      conclusion: MergeGateConclusion.Pass,
      blockingLineageIds: [],
      ...targetBlocking,
      reasonCodes: [],
    };
  }

  private hasRequiredInlineAgreement(
    providerVoteKeys: readonly string[]
  ): boolean {
    if (this.config.inlineMinAgreement <= 1) return true;
    const voters = new Set(providerVoteKeys);
    const independentReviewers = [...voters].filter(
      (vote) => vote !== 'static' && vote !== 'ast'
    );
    // Deterministic-only findings are exempt, but static analysis is never
    // an extra model vote when its finding overlaps an AI review.
    if (independentReviewers.length === 0 && voters.size > 0) return true;
    return independentReviewers.length >= this.config.inlineMinAgreement;
  }

  private isBlockingOccurrence(
    occurrence: FindingOccurrence,
    threshold: FindingSeverity
  ): boolean {
    const review = minimalLegacyReview([toLegacyFinding(occurrence)]);
    return (
      getBlockingFindingBreakdown(review, toLegacySeverity(threshold)).total > 0
    );
  }

  private placeOccurrence(
    occurrence: FindingOccurrence,
    review: Review,
    revisionFiles: readonly RevisionFile[],
    sourceFinding: Finding | undefined
  ): FindingPlacementDecision {
    if (!isCurrentOccurrence(occurrence)) {
      return summaryPlacement(occurrence, 'historical lifecycle occurrence');
    }
    if (!this.hasRequiredInlineAgreement(occurrence.providerVoteKeys)) {
      return summaryPlacement(
        occurrence,
        'insufficient independent reviewer agreement for inline publication'
      );
    }
    const revisionFile = findRevisionFile(occurrence.filePath, revisionFiles);
    if (!revisionFile) {
      return summaryPlacement(occurrence, 'file is outside the current diff');
    }
    if (revisionFile.status === RevisionFileStatus.Removed) {
      return summaryPlacement(occurrence, 'file was deleted');
    }
    if (occurrence.anchorVerified === false) {
      return {
        lineageId: occurrence.lineageId,
        kind: FindingPlacementKind.File,
        path: revisionFile.path,
        reason: 'finding has no verified current span',
      };
    }
    const line = occurrence.line ?? occurrence.endLine;
    if (line === undefined) {
      return {
        lineageId: occurrence.lineageId,
        kind: FindingPlacementKind.File,
        path: revisionFile.path,
        reason: 'finding has no current line anchor',
      };
    }
    const inline = review.inlineComments.find(
      (comment) =>
        sourceFinding !== undefined &&
        this.synthesis.sourceFindingForInlineComment(comment) === sourceFinding
    );
    if (!inline) {
      return {
        lineageId: occurrence.lineageId,
        kind: FindingPlacementKind.File,
        path: revisionFile.path,
        reason: 'legacy synthesis did not select inline placement',
      };
    }
    if (occurrence.anchorVerified === true) {
      // §8.2: a verified HEAD span must survive to the final placement
      // verbatim; chooseBestAddedLineForComment may never move it to a
      // neighboring added line. If the full range is not provably placeable
      // in the current diff, degrade to file placement without the
      // committable suggested patch.
      const positions = mapLinesToPositions(revisionFile.patch);
      const rangeStart = occurrence.startLine ?? line;
      const rangeEnd = occurrence.endLine ?? line;
      const low = Math.min(rangeStart, rangeEnd);
      const high = Math.max(rangeStart, rangeEnd);
      let rangePlaceable = positions.has(line);
      for (let current = low; rangePlaceable && current <= high; current += 1) {
        rangePlaceable = positions.has(current);
      }
      if (!rangePlaceable) {
        return {
          lineageId: occurrence.lineageId,
          kind: FindingPlacementKind.File,
          path: revisionFile.path,
          reason:
            'verified span range is not provably placeable in the current diff',
        };
      }
      return {
        lineageId: occurrence.lineageId,
        kind: FindingPlacementKind.Inline,
        path: revisionFile.path,
        ...(rangeStart < rangeEnd ? { startLine: rangeStart } : {}),
        // GitHub's publication line is the end of a multiline range.
        line: rangeEnd,
        endLine: rangeEnd,
        body: inline.body,
      };
    }
    const correctedLine = chooseBestAddedLineForComment(
      revisionFile.patch,
      inline.line,
      inline.body
    );
    if (!mapLinesToPositions(revisionFile.patch).has(correctedLine)) {
      return {
        lineageId: occurrence.lineageId,
        kind: FindingPlacementKind.File,
        path: revisionFile.path,
        reason: 'line is not provably placeable in the current diff',
      };
    }
    return {
      lineageId: occurrence.lineageId,
      kind: FindingPlacementKind.Inline,
      path: revisionFile.path,
      ...(inline.startLine !== undefined
        ? { startLine: inline.startLine }
        : {}),
      line: correctedLine,
      ...(inline.endLine !== undefined ? { endLine: inline.endLine } : {}),
      body: inline.body,
    };
  }
}

function lifecycleLinesForSummary(
  occurrences: readonly FindingOccurrence[],
  lifecycle?: ProjectReviewPresentationQuery['lifecycle']
): ReviewerLifecycleLine[] {
  const lines: ReviewerLifecycleLine[] = [];
  const representedTargetIds = new Set<string>();
  const attentionReasons = new Map(
    (lifecycle?.facts ?? []).map((fact) => [
      fact.targetId,
      fact.reasonCodes.includes('human_reply')
        ? 'human discussion; no automatic resolution'
        : fact.reasonCodes.includes('outside_review_scope')
          ? 'outside review scope; not revalidated'
          : 'resolution not established',
    ])
  );
  for (const occurrence of occurrences) {
    if (
      lifecycle?.facts.some(
        (fact) =>
          fact.lineageId === occurrence.lineageId &&
          fact.verification &&
          fact.verification.confirmationState !== 'unverified'
      )
    )
      continue;
    const kind = lifecycleKindForSummary(occurrence.state);
    if (!kind) {
      continue;
    }
    // Only an actually emitted historical line with an unambiguous lineage
    // join represents a lifecycle target. Current findings are not attention.
    const matchingFacts = (lifecycle?.facts ?? []).filter(
      (fact) =>
        fact.lineageId === occurrence.lineageId &&
        fact.verdict === LifecycleRevalidationVerdict.Uncertain
    );
    const fact = matchingFacts.length === 1 ? matchingFacts[0] : undefined;
    if (fact) representedTargetIds.add(fact.targetId);
    lines.push({
      kind,
      lineageId: occurrence.lineageId,
      title: occurrence.title,
      message: fact
        ? `${occurrence.message} (${attentionReasons.get(fact.targetId)})`
        : occurrence.message,
      locationLabel: findingLocationLabel({
        file: occurrence.filePath,
        line: occurrence.line ?? occurrence.endLine ?? 1,
        ...(occurrence.startLine !== undefined
          ? { startLine: occurrence.startLine }
          : {}),
        ...(occurrence.endLine !== undefined
          ? { endLine: occurrence.endLine }
          : {}),
      }),
    });
  }
  for (const fact of lifecycle?.facts ?? []) {
    if (
      fact.verification &&
      fact.verification.confirmationState !== 'unverified'
    ) {
      const target = lifecycle?.targets.find(
        (candidate) => candidate.targetId === fact.targetId
      );
      if (
        target &&
        fact.verification.confirmationState === 'confirmed_open' &&
        !occurrences.some(
          (occurrence) =>
            occurrence.lineageId === fact.lineageId &&
            isCurrentOccurrence(occurrence)
        )
      )
        lines.push({
          kind: 'active',
          ...(fact.lineageId ? { lineageId: fact.lineageId } : {}),
          title: target.title,
          message: `${target.message} (confirmed still valid)`,
          locationLabel: findingLocationLabel({
            file: target.currentPath ?? target.originalPath,
            line: target.currentLine ?? target.originalLine ?? 1,
          }),
        });
      continue;
    }
    if (
      fact.verdict !== LifecycleRevalidationVerdict.Uncertain ||
      representedTargetIds.has(fact.targetId)
    )
      continue;
    const target = lifecycle?.targets.find(
      (candidate) => candidate.targetId === fact.targetId
    );
    if (!target) continue;
    lines.push({
      kind: 'uncertain',
      ...(fact.lineageId ? { lineageId: fact.lineageId } : {}),
      title: target.title,
      message: `${target.message} (${attentionReasons.get(fact.targetId)})`,
      locationLabel: findingLocationLabel({
        file: target.currentPath ?? target.originalPath,
        line: target.currentLine ?? target.originalLine ?? 1,
      }),
    });
    representedTargetIds.add(fact.targetId);
  }
  return lines;
}

function lifecycleKindForSummary(
  state: FindingOccurrenceState
): ReviewerLifecycleLine['kind'] | null {
  switch (state) {
    case FindingOccurrenceState.Resolved:
      return 'resolved';
    case FindingOccurrenceState.CarriedUnverified:
      return 'carried';
    case FindingOccurrenceState.Uncertain:
      return 'uncertain';
    case FindingOccurrenceState.SuppressedByHuman:
      return 'suppressed';
    default:
      return null;
  }
}

function hasVerifiedLegacyAnchor(
  finding: Finding,
  contributors: readonly CurrentFindingCandidate[]
): boolean {
  // Dedup can union nearby ranges. Require every source to prove the exact
  // resulting span, and require the suggestion to come from a proven source.
  return (
    contributors.length > 0 &&
    contributors.length === finding.sourceFindingIds?.length &&
    finding.startLine !== undefined &&
    finding.endLine !== undefined &&
    contributors.every(
      (candidate) =>
        candidate.anchorVerified === true &&
        candidate.filePath === finding.file &&
        candidate.startLine === finding.startLine &&
        candidate.endLine === finding.endLine
    ) &&
    (!finding.suggestion ||
      contributors.some(
        (candidate) => candidate.suggestion === finding.suggestion
      ))
  );
}

function toLegacyFinding(
  finding: CurrentFindingCandidate | SelectedCurrentFinding | FindingOccurrence
): FindingWithProjectionMetadata {
  const occurrence = 'lineageId' in finding ? finding : undefined;
  const sourceFindingId =
    'sourceFindingId' in finding
      ? finding.sourceFindingId
      : (occurrence?.sourceFindingIds[0] ??
        occurrence?.lineageId ??
        'historical');
  return {
    file: 'filePath' in finding ? finding.filePath : '',
    ...(finding.startLine !== undefined
      ? { startLine: finding.startLine }
      : {}),
    line:
      finding.line ??
      finding.endLine ??
      (finding.anchorVerified === false ? 0 : 1),
    ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}),
    severity: toLegacySeverity(finding.severity),
    title: finding.title,
    message: finding.message,
    ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
    provider: 'providerIds' in finding ? finding.providerIds[0] : undefined,
    providers: 'providerIds' in finding ? [...finding.providerIds] : undefined,
    providerVoteKeys: [...finding.providerVoteKeys],
    confidence: 'confidence' in finding ? finding.confidence : undefined,
    category: finding.category,
    sourceFindingIds:
      'sourceFindingIds' in finding
        ? [...finding.sourceFindingIds]
        : [sourceFindingId],
    projectionSourceFindingId: sourceFindingId,
    projectionCategory: finding.category,
    projectionFailureModeHash: finding.normalizedFailureModeHash,
    ...(finding.symbolAnchor
      ? { projectionSymbolAnchor: finding.symbolAnchor }
      : {}),
    ...(finding.trustedMarker
      ? { projectionTrustedMarker: finding.trustedMarker }
      : {}),
    projectionObservationIds: [...finding.observationIds],
  };
}

function lifecycleProviderResults(
  query: ProjectLifecycleQuery
): ProviderResult[] {
  const byProvider = new Map<string, typeof query.revalidations>();
  for (const revalidation of query.revalidations) {
    const existing = byProvider.get(revalidation.providerVoteKey) ?? [];
    byProvider.set(revalidation.providerVoteKey, [...existing, revalidation]);
  }
  return Array.from(byProvider.entries()).map(([provider, revalidations]) => ({
    name: provider,
    status: 'success',
    durationSeconds: 0,
    lifecycleAssignedTargetIds: revalidations.map(
      (revalidation) => revalidation.targetId
    ),
    result: {
      content: '',
      revalidations: revalidations.map((revalidation) => ({
        targetId: revalidation.targetId,
        ...(revalidation.fingerprint
          ? { fingerprint: revalidation.fingerprint }
          : {}),
        ...(revalidation.evidence
          ? { evidence: revalidation.evidence.map((item) => ({ ...item })) }
          : {}),
        verdict: revalidation.verdict,
        ...(revalidation.confidence !== undefined
          ? { confidence: revalidation.confidence }
          : {}),
        ...(revalidation.rationale
          ? { rationale: revalidation.rationale }
          : {}),
      })),
    },
  }));
}

function toLegacyLifecycleTarget(
  target: ProjectLifecycleQuery['inventory']['targets'][number]
): LifecycleTarget {
  return {
    targetId: target.targetId,
    threadId: target.threadId,
    fingerprint: target.trustedMarker,
    severity: target.severity,
    title: target.title,
    message: target.message,
    originalPath: target.originalPath,
    ...(target.currentPath ? { currentPath: target.currentPath } : {}),
    ...(target.originalLine !== undefined
      ? { originalLine: target.originalLine }
      : {}),
    ...(target.currentLine !== undefined
      ? { currentLine: target.currentLine }
      : {}),
    parentCommentId: target.targetId,
    parentCommentUpdatedAt: target.parentCommentUpdatedAt,
    threadCommentCount: target.threadCommentCount,
    viewerCanResolve: target.viewerCanResolve,
    hasHumanReply: target.disposition === LifecycleTargetDisposition.HumanReply,
    trustedAuthor: true,
  };
}

function legacyLifecycleRecord(
  target: LifecycleTarget,
  reasonCodes: LifecycleReasonCode[]
): LifecycleThreadRecord {
  return { target, reasonCodes };
}

function toLegacyPrContext(query: ProjectReviewPresentationQuery): PRContext {
  return {
    number: query.scope.pullRequestNumber,
    title: query.presentation.title,
    body: '',
    author: query.presentation.author,
    draft: false,
    labels: [],
    files: query.revisionFiles.map(toLegacyFileChange),
    diff: query.revisionFiles
      .map((file) => file.patch ?? '')
      .filter(Boolean)
      .join('\n'),
    additions: query.presentation.additions,
    deletions: query.presentation.deletions,
    baseSha: query.scope.baseSha,
    headSha: query.scope.reviewedHeadSha,
  };
}

function toLegacyFileChange(file: RevisionFile): FileChange {
  return {
    filename: file.path,
    status: file.status,
    additions: 0,
    deletions: 0,
    changes: 0,
    ...(file.patch ? { patch: file.patch } : {}),
    ...(file.previousPath ? { previousFilename: file.previousPath } : {}),
  };
}

function minimalLegacyReview(findings: Finding[]): Review {
  return {
    summary: '',
    findings,
    inlineComments: [],
    actionItems: [],
    metrics: {
      totalFindings: findings.length,
      critical: findings.filter((finding) => finding.severity === 'critical')
        .length,
      major: findings.filter((finding) => finding.severity === 'major').length,
      minor: findings.filter((finding) => finding.severity === 'minor').length,
      providersUsed: 0,
      providersSuccess: 0,
      providersFailed: 0,
      totalTokens: 0,
      totalCost: 0,
      durationSeconds: 0,
    },
  };
}

function findRevisionFile(
  path: string,
  revisionFiles: readonly RevisionFile[]
): RevisionFile | undefined {
  const normalized = normalizePath(path);
  return revisionFiles.find(
    (file) =>
      normalizePath(file.path) === normalized ||
      (file.previousPath && normalizePath(file.previousPath) === normalized)
  );
}

function summaryPlacement(
  occurrence: FindingOccurrence,
  reason: string
): FindingPlacementDecision {
  return {
    lineageId: occurrence.lineageId,
    kind: FindingPlacementKind.Summary,
    path: occurrence.filePath,
    reason,
  };
}

function isCurrentOccurrence(occurrence: FindingOccurrence): boolean {
  return (
    occurrence.state === FindingOccurrenceState.New ||
    occurrence.state === FindingOccurrenceState.Reconfirmed ||
    occurrence.state === FindingOccurrenceState.Changed
  );
}

function toProjectionSeverity(severity: Severity): FindingSeverity {
  return severity as FindingSeverity;
}

function toLegacySeverity(severity: FindingSeverity): Severity {
  return severity as Severity;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function sortedUnique(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((left, right) =>
    left.localeCompare(right)
  );
}
