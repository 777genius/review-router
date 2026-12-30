import { createHash } from 'node:crypto';
import { confirmedProviderFailure } from '../../../src/review-execution/domain/provider-failure';
import { DEFAULT_CONFIG } from '../../../src/config/defaults';
import type { TargetWitness } from '../../../src/finding-revalidation';
import { lifecycleVerificationDescriptorDigest } from '../../../src/control-plane/generated/review-action-v2/companion-contracts';
import {
  ReviewSkillsReceiptCollector,
  REVIEW_SKILLS_RECEIPT_UNAVAILABLE,
} from '../../../src/review-skills/review-skills-receipt';
import { createCapturedReviewSkills } from '../../../src/control-plane/generated/review-action-v2/review-skills-contract';
import {
  createMaterializedReviewSkills,
  LEGACY_REVIEW_SKILLS,
} from '../../../src/review-skills/review-skills';
import { CurrentReviewProjectionBuilderAdapter } from '../../../src/review-orchestration/infrastructure/current-review-projection-builder-adapter';
import { acceptOcrManagedReviewResult } from '../../../src/review-orchestration/infrastructure/ocr-review-managed-run';
import type { OcrNativeComment } from '../../../src/review-orchestration/infrastructure/ocr-review-outcome-contract';
import { normalizeReviewObservation } from '../../../src/review-orchestration/infrastructure/review-observation-normalizer';
import { mapLinesToPositions } from '../../../src/utils/diff';
import {
  ReviewExecutionProviderKind,
  ReviewTaskKind,
  RestoredReviewExecutionState,
  RestoredReviewWorkSlotState,
  type RestoredReviewExecution,
} from '../../../src/review-orchestration/application';
import {
  createStableReviewWorkPlan,
  createReviewPromptCoverageManifest,
  ReviewPromptPathCoverageKind,
} from '../../../src/review-orchestration/domain';
import { createProductionReviewProjectionBuilder } from '../../../src/review-orchestration/infrastructure/production-review-projection';
import { restoreProductionLifecycleVerification } from '../../../src/review-orchestration/infrastructure/restored-lifecycle-invocations';
import { lifecycleHash } from '../../../src/review-orchestration/infrastructure/lifecycle-verification-invocation';
import {
  CheckConclusion,
  FindingSeverity,
  LifecycleTargetDisposition,
} from '../../../src/review-projection/domain';

describe('production review projection coverage', () => {
  it('counts exact reviewer votes of one engine and preserves a failed required reviewer in the denominator', async () => {
    const assignments = [
      {
        ...assignment('first', true),
        providerVoteIdentityHash: 'a'.repeat(64),
      },
      {
        ...assignment('second', true),
        providerVoteIdentityHash: 'b'.repeat(64),
      },
    ];
    const evidence = assignments.map((assigned) => {
      const accepted = acceptedEvidence(
        assigned.workSlotId,
        fullCoverageManifest(assigned.workSlotId)
      );
      return {
        ...accepted,
        observation: {
          ...accepted.observation,
          providerVoteIdentityHash: assigned.providerVoteIdentityHash,
        },
      };
    });
    const builder = projectionBuilder(assignments);
    const complete = await builder.build({
      acceptedEvidence: evidence,
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    expect(
      JSON.parse(complete.projectionEnvelopeCanonicalJson).publishing.summary
        .body
    ).toContain('2/2');
    const completeSummary = JSON.parse(complete.projectionEnvelopeCanonicalJson)
      .publishing.summary.body;
    expect(completeSummary).toContain('<picture>');
    expect(completeSummary).toContain(
      'https://reviewrouter.org/review-banner/v1.svg?'
    );
    expect(completeSummary).toContain('merge=1&amp;security=unknown');
    expect(completeSummary.match(/<img /g)).toHaveLength(1);
    const partial = await builder.build({
      acceptedEvidence: [evidence[0]],
      exhaustedWorkSlotIds: ['second'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    expect(partial.coverageComplete).toBe(false);
    expect(
      JSON.parse(partial.projectionEnvelopeCanonicalJson).publishing.summary
        .body
    ).toContain('1/2');
    expect(
      JSON.parse(partial.projectionEnvelopeCanonicalJson).publishing.summary
        .body
    ).toContain('merge=unknown&amp;security=unknown');
    await expect(
      builder.build({
        acceptedEvidence: [
          {
            ...evidence[0],
            observation: {
              ...evidence[0].observation,
              providerVoteIdentityHash: assignments[1].providerVoteIdentityHash,
            },
          },
        ],
        exhaustedWorkSlotIds: ['second'],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      })
    ).rejects.toThrow('review_projection_coverage_manifest_scope_invalid');
  });

  it('assesses security from admitted contributors after managed finding aggregation', async () => {
    const first = {
      ...assignment('first', true),
      providerKind: ReviewExecutionProviderKind.Ocr,
      providerVoteIdentityHash: 'a'.repeat(64),
    };
    const second = {
      ...assignment('second', true),
      providerKind: ReviewExecutionProviderKind.Ocr,
      providerVoteIdentityHash: 'b'.repeat(64),
    };
    const builder = projectionBuilder([first, second], { pr: collidingPr() });
    const built = await builder.build({
      acceptedEvidence: [
        spanEvidence(
          'first',
          first.providerKind,
          first.providerVoteIdentityHash
        ),
        spanEvidence(
          'second',
          second.providerKind,
          second.providerVoteIdentityHash,
          {
            category: 'security',
            severity: 'minor',
          }
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(built.projectionEnvelopeCanonicalJson);
    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].severity).toBe('major');
    expect(envelope.publishing.summary.body).toContain('security=3');
  });

  it('completes coverage without a quota-skipped reviewer and names it in the summary', async () => {
    const quota = {
      provider: 'openrouter' as const,
      limit: 1000,
      remaining: 0 as const,
      resetAt: '2026-11-18T00:00:00.000Z',
    };
    const assignments = [
      {
        ...assignment('first', true),
        providerVoteIdentityHash: 'a'.repeat(64),
      },
      {
        ...assignment('second', true),
        providerVoteIdentityHash: 'b'.repeat(64),
      },
    ];
    const accepted = acceptedEvidence('first', fullCoverageManifest('first'));
    const built = await projectionBuilder(assignments, {
      providerQuota: () => quota,
      reviewerModels: new Map([
        ['b'.repeat(64), 'nvidia/nemotron-3-ultra-550b-a55b:free'],
      ]),
    }).build({
      acceptedEvidence: [
        {
          ...accepted,
          observation: {
            ...accepted.observation,
            providerVoteIdentityHash: 'a'.repeat(64),
          },
        },
      ],
      exhaustedWorkSlotIds: ['second'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      providerQuotaSkippedVotes: new Map([['b'.repeat(64), quota]]),
    });
    expect(built.coverageComplete).toBe(true);
    const summary = JSON.parse(built.projectionEnvelopeCanonicalJson).publishing
      .summary.body;
    expect(summary).toContain(
      'Reviewer `nvidia/nemotron-3-ultra-550b-a55b:free` was skipped: OpenRouter request quota exhausted (0 of 1000 requests remaining). Try again after 2026-11-18 00:00 UTC.'
    );
    expect(summary).toContain('1/2');
    expect(summary).not.toContain('Review incomplete');
  });

  it('completes an ordered fallback on the reviewer that finished', async () => {
    const vote = (letter: string) => letter.repeat(64);
    const assignments = [
      { ...assignment('first', true), providerVoteIdentityHash: vote('a') },
      { ...assignment('second', true), providerVoteIdentityHash: vote('b') },
      { ...assignment('third', true), providerVoteIdentityHash: vote('c') },
    ];
    const accepted = acceptedEvidence('second', fullCoverageManifest('second'));
    const built = await projectionBuilder(assignments).build({
      acceptedEvidence: [
        {
          ...accepted,
          observation: {
            ...accepted.observation,
            providerVoteIdentityHash: vote('b'),
          },
        },
      ],
      exhaustedWorkSlotIds: ['first', 'third'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      fallbackReviewers: {
        failedVotes: new Set([vote('a')]),
        unusedVotes: new Set([vote('c')]),
      },
    });
    expect(built.coverageComplete).toBe(true);
    const summary = JSON.parse(built.projectionEnvelopeCanonicalJson).publishing
      .summary.body;
    // The failed first reviewer stays counted; the unused third is not.
    expect(summary).toContain('1/2');
    expect(summary).not.toContain('Review incomplete');
  });

  it('enforces inline quorum in the final artifact while reporting solo findings', async () => {
    const first = {
      ...assignment('first', true),
      providerKind: ReviewExecutionProviderKind.Ocr,
      providerVoteIdentityHash: 'a'.repeat(64),
    };
    const second = {
      ...assignment('second', true),
      providerKind: ReviewExecutionProviderKind.Ocr,
      providerVoteIdentityHash: 'b'.repeat(64),
    };
    const builder = projectionBuilder([first, second], {
      pr: collidingPr(),
      config: {
        ...DEFAULT_CONFIG,
        inlineMinAgreement: 2,
        failOnSeverity: 'major',
      },
    });
    const firstFinding = spanEvidence(
      'first',
      ReviewExecutionProviderKind.Ocr,
      first.providerVoteIdentityHash
    );
    const emptySecond = acceptedEvidence(
      'second',
      fullCoverageManifest('second')
    );
    const noSecondFinding = {
      ...emptySecond,
      observation: {
        ...emptySecond.observation,
        providerKind: ReviewExecutionProviderKind.Ocr,
        providerVoteIdentityHash: second.providerVoteIdentityHash,
      },
    };
    const solo = await builder.build({
      acceptedEvidence: [firstFinding, noSecondFinding],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const soloEnvelope = JSON.parse(solo.projectionEnvelopeCanonicalJson);
    expect(soloEnvelope.coverage.state).toBe('complete');
    expect(soloEnvelope.occurrences).toHaveLength(1);
    expect(soloEnvelope.occurrences[0].placement.kind).toBe('summary');
    expect(soloEnvelope.publishing.inlineReviewChunks).toHaveLength(0);
    expect(soloEnvelope.publishing.summary.allClear).toBe(false);
    expect(soloEnvelope.publishing.summary.body).toContain(
      '**Reviewer agreement:** 1'
    );
    expect(soloEnvelope.publishing.summary.body).toContain(
      'Wrong return value'
    );
    expect(soloEnvelope.mergeGate.conclusion).toBe('fail');

    const both = await builder.build({
      acceptedEvidence: [
        firstFinding,
        spanEvidence(
          'second',
          ReviewExecutionProviderKind.Ocr,
          second.providerVoteIdentityHash
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const confirmed = JSON.parse(both.projectionEnvelopeCanonicalJson);
    expect(confirmed.coverage.state).toBe('complete');
    expect(confirmed.occurrences).toHaveLength(1);
    expect(confirmed.occurrences[0].providerVoteKeys).toHaveLength(2);
    expect(confirmed.occurrences[0].placement.kind).toBe('inline');
    expect(confirmed.publishing.inlineReviewChunks).toHaveLength(1);
    expect(confirmed.publishing.summary.body).not.toContain(
      '**Reviewer agreement:**'
    );
  });

  it('publishes confirmed quota reset only for incomplete coverage', async () => {
    const builder = projectionBuilder([assignment('slot', true)], {
      providerQuota: () => ({
        provider: 'openrouter',
        limit: 1000,
        remaining: 0,
        resetAt: '2026-11-05T00:00:00.000Z',
      }),
    });
    const partial = await builder.build({
      acceptedEvidence: [],
      exhaustedWorkSlotIds: ['slot'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const partialSummary = JSON.parse(partial.projectionEnvelopeCanonicalJson)
      .publishing.summary.body;
    expect(partialSummary).toContain(
      'OpenRouter request quota exhausted (0 of 1000 requests remaining). Try again after 2026-11-05 00:00 UTC.'
    );
    expect(partial.coverageComplete).toBe(false);
    const complete = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('slot', fullCoverageManifest('slot')),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    expect(
      JSON.parse(complete.projectionEnvelopeCanonicalJson).publishing.summary
        .body
    ).not.toContain('quota exhausted');
  });

  it.each(['upstream_failure', 'relay_unknown'])(
    'explains an unknown request outcome without inventing its cause: %s',
    async (code) => {
      const builder = projectionBuilder([assignment('slot', true)], {
        providerFailure: () =>
          confirmedProviderFailure({ code, effect: 'effect_unknown' }),
      });
      const partial = await builder.build({
        acceptedEvidence: [],
        exhaustedWorkSlotIds: ['slot'],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const summary = JSON.parse(partial.projectionEnvelopeCanonicalJson)
        .publishing.summary.body;
      if (code === 'upstream_failure') {
        expect(summary).toContain(
          'The review provider did not return a usable result.'
        );
        expect(summary).toContain('The request outcome is unknown.');
        expect(summary).toContain(
          'This review is incomplete and does not approve the changes.'
        );
      } else {
        expect(summary).toContain(
          'The review service could not confirm the result.'
        );
        expect(summary).not.toContain('upstream failure');
      }
      expect(summary).toContain(
        'ReviewRouter did not retry automatically to avoid duplicate work.'
      );
      expect(summary).toContain(
        'The earlier request may still be running after this run finishes.'
      );
      expect(summary).toContain('Starting a new review may repeat that work.');
      expect(summary).not.toContain(
        'Wait for this run to finish, then start a new review.'
      );
      expect(summary).not.toContain('retries were exhausted');
      const complete = await builder.build({
        acceptedEvidence: [
          acceptedEvidence('slot', fullCoverageManifest('slot')),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      expect(
        JSON.parse(complete.projectionEnvelopeCanonicalJson).publishing.summary
          .body
      ).not.toContain('The review provider did not return a usable result.');
    }
  );

  it('retains quota reset when complete file coverage still has unverified lifecycle findings', async () => {
    const inventory = completeLifecycleInventory();
    inventory.loadCurrent.mockResolvedValue({
      ...(await inventory.loadCurrent()),
      targets: [
        {
          targetId: 'old-caller',
          threadId: 'thread-old',
          trustedMarker: 'a'.repeat(24),
          title: 'Previous caller finding',
          message: 'The previous caller is outside the current diff.',
          severity: FindingSeverity.Major,
          originalPath: '.github/workflows/old-caller.yml',
          parentCommentUpdatedAt: '2026-07-22T00:00:00Z',
          threadCommentCount: 1,
          threadStateHash: 'a'.repeat(64),
          disposition: LifecycleTargetDisposition.Active,
          viewerCanResolve: true,
        },
      ],
    });
    const providerQuota = jest.fn(() => ({
      provider: 'openrouter' as const,
      limit: 1000,
      remaining: 0 as const,
      resetAt: '2026-11-05T00:00:00.000Z',
    }));
    const builder = projectionBuilder([assignment('required-slot', true)], {
      lifecycleInventory: inventory,
      providerQuota,
    });
    const result = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot',
          fullCoverageManifest('required-slot')
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage.state).toBe('complete');
    expect(envelope.publishing.summary.body).toContain(
      '<!-- reviewrouter:review-status:incomplete -->'
    );
    expect(envelope.publishing.lifecycle[0]).toMatchObject({
      verdict: 'uncertain',
      mutationEligible: false,
    });
    expect(envelope.publishing.summary.body).toContain(
      'OpenRouter request quota exhausted (0 of 1000 requests remaining). Try again after 2026-11-05 00:00 UTC.'
    );
    expect(providerQuota).toHaveBeenCalledTimes(1);
  });

  it('freezes a private-safe receipt into the real canonical publication before hashing', async () => {
    const collector = new ReviewSkillsReceiptCollector();
    const skills = createMaterializedReviewSkills(
      createCapturedReviewSkills({
        baseSha: pr.baseSha,
        gitSources: [],
        webSkills: [
          {
            skillId: 'PRIVATE_ID',
            revisionId: 'PRIVATE_REVISION',
            sourceWorkspaceId: 'PRIVATE_WORKSPACE',
            name: 'PRIVATE_NAME',
            description: 'PRIVATE_DESCRIPTION',
            instructions: 'PRIVATE_BODY',
            includePaths: ['**'],
            excludePaths: [],
          },
        ],
      }),
      []
    );
    const evidence = acceptedEvidence('slot', fullCoverageManifest('slot'));
    const command = {
      acceptedEvidence: [evidence],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    };
    const core = await projectionBuilder([assignment('slot', true)]).build(
      command
    );
    collector.record({
      providerInvocationKey: evidence.observation.providerInvocationKey,
      payloadHash: evidence.observation.payloadHash,
      paths: ['src/a.ts'],
    });
    const withReceipt = await projectionBuilder([assignment('slot', true)], {
      skillsReceipt: {
        render: (acceptedEvidence) =>
          collector.render({
            skills,
            changedPaths: ['src/a.ts'],
            acceptedEvidence,
          }),
        unavailable: jest.fn(),
      },
    }).build(command);
    const envelope = JSON.parse(withReceipt.projectionEnvelopeCanonicalJson);
    expect(envelope.publishing.summary.body).toContain(
      'Instructions supplied with accepted review evidence from this run: 1'
    );
    expect(envelope.publishing.check.summary).toContain(
      '<summary>Review skills</summary>'
    );
    expect(withReceipt.operationsCanonicalJson).toContain('Captured identity:');
    expect(withReceipt.projectionHash).not.toBe(core.projectionHash);
    expect(withReceipt.artifactHash).not.toBe(core.artifactHash);
    expect(withReceipt.projectionEnvelopeCanonicalJson).not.toContain(
      'PRIVATE_'
    );
    for (const input of [
      LEGACY_REVIEW_SKILLS,
      createMaterializedReviewSkills(
        createCapturedReviewSkills({
          baseSha: pr.baseSha,
          webSkills: [],
          gitSources: [],
        }),
        []
      ),
    ]) {
      const unchanged = await projectionBuilder([assignment('slot', true)], {
        skillsReceipt: {
          render: (acceptedEvidence) =>
            collector.render({
              skills: input,
              changedPaths: ['src/a.ts'],
              acceptedEvidence,
            }),
          unavailable: jest.fn(),
        },
      }).build(command);
      expect(unchanged).toEqual(core);
    }
  });

  it.each(['summary', 'check', 'projection', 'operations'] as const)(
    'falls back atomically when the %s byte budget cannot hold a full receipt',
    async (limit) => {
      const command = {
        acceptedEvidence: [
          acceptedEvidence('slot', fullCoverageManifest('slot')),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      };
      const core = await projectionBuilder([assignment('slot', true)]).build(
        command
      );
      const envelope = JSON.parse(core.projectionEnvelopeCanonicalJson);
      const unavailable = jest.fn();
      const limits = {
        maxSummaryBytes: 65_000,
        maxCheckSummaryBytes: 65_000,
        maxProjectionBytes: 200_000,
        maxPublicationBodyBytes: 200_000,
      };
      const property = {
        summary: 'maxSummaryBytes',
        check: 'maxCheckSummaryBytes',
        projection: 'maxProjectionBytes',
        operations: 'maxPublicationBodyBytes',
      }[limit] as keyof typeof limits;
      const originalSize = Buffer.byteLength(
        limit === 'summary'
          ? envelope.publishing.summary.body
          : limit === 'check'
            ? envelope.publishing.check.summary
            : limit === 'projection'
              ? core.projectionEnvelopeCanonicalJson
              : core.operationsCanonicalJson
      );
      limits[property] =
        originalSize +
        (limit === 'projection' || limit === 'operations' ? 500 : 100);
      const build = () =>
        new CurrentReviewProjectionBuilderAdapter(
          {
            execute: async () => ({
              envelope,
              canonicalJson: core.projectionEnvelopeCanonicalJson,
              projectionHash: core.projectionHash,
              findingCount: core.findingCount,
            }),
          } as never,
          {
            create: async () => ({
              scope: {
                reviewRevisionHash: authorizationFacts.reviewRevisionHash,
              },
            }),
          } as never,
          undefined,
          { render: () => 'RECEIPT_SENTINEL'.repeat(500), limits, unavailable }
        ).build(command);
      const compact = await build();
      expect(compact.operationsCanonicalJson).toContain(
        REVIEW_SKILLS_RECEIPT_UNAVAILABLE
      );
      expect(compact.operationsCanonicalJson).not.toContain('RECEIPT_SENTINEL');
      expect(unavailable).not.toHaveBeenCalled();
      limits[property] = originalSize;
      const unchanged = await build();
      expect(unchanged.operationsCanonicalJson).toBe(
        core.operationsCanonicalJson
      );
      expect(unchanged.projectionHash).toBe(core.projectionHash);
      expect(unavailable).toHaveBeenCalledTimes(1);
    }
  );
  it.each([
    { kind: 'concrete', eligible: true, mode: 'resolve' as const },
    { kind: 'concrete', eligible: false, mode: 'report' as const },
    { kind: 'concrete', eligible: false, mode: 'off' as const },
    { kind: 'missing evidence', eligible: false, mode: 'resolve' as const },
    { kind: 'wrong fingerprint', eligible: false, mode: 'resolve' as const },
  ])(
    'preserves $kind lifecycle evidence in $mode mode through the real factory without relaxing resolution policy',
    async ({ kind, eligible, mode }) => {
      const lineageId = `rrl_${'a'.repeat(32)}`;
      const inventory = completeLifecycleInventory();
      inventory.loadCurrent.mockResolvedValue({
        ...(await inventory.loadCurrent()),
        targets: [
          {
            targetId: 'target',
            threadId: 'thread',
            trustedMarker: lineageId,
            title: 'Prior bug',
            message: 'Original full explanation.',
            severity: FindingSeverity.Major,
            originalPath: 'src/a.ts',
            currentPath: 'src/a.ts',
            currentLine: 1,
            parentCommentUpdatedAt: '2026-10-22T00:00:00.000Z',
            threadCommentCount: 1,
            threadStateHash: 'a'.repeat(64),
            disposition: LifecycleTargetDisposition.Active,
            viewerCanResolve: true,
          },
        ],
      });
      const builder = createProductionReviewProjectionBuilder({
        authorizationFacts,
        pr,
        config: { ...DEFAULT_CONFIG, reviewThreadLifecycle: mode },
        protocolLimits,
        assignments: [assignment('required-slot', true)],
        uncoveredPaths: [],
        uncoveredLifecycleTargetIds: [],
        lifecycleInventory: inventory,
      });
      const baseline = {
        schemaVersion: 'comparison_baseline.v1' as const,
        sourceReviewedHeadSha: '2'.repeat(40),
        sourceReviewRevisionHash: 'a'.repeat(64),
        sourceExecutionGeneration: '1',
        snapshotVersion: 1,
        projectionPolicyVersion:
          'review-projection-policy.v6-comparison' as const,
        projectionEnvelopeVersion: 'review_projection.v1' as const,
        appliedResolutions: [],
        priorLineageHints: [
          {
            lineageId,
            category: 'correctness',
            normalizedFailureModeHash: 'a'.repeat(64),
            severity: FindingSeverity.Major,
            title: 'Prior bug',
            message: 'Original full explanation.',
            filePath: 'src/a.ts',
            line: 1,
            firstSeenHeadSha: '1'.repeat(40),
            lastSeenHeadSha: '2'.repeat(40),
            active: true,
          },
        ],
      };
      const result = await builder.build({
        comparisonBaseline: baseline,
        acceptedEvidence: [
          acceptedEvidence(
            'required-slot',
            fullCoverageManifest('required-slot'),
            [],
            [],
            [
              {
                targetId: 'target',
                fingerprint:
                  kind === 'wrong fingerprint' ? 'b'.repeat(24) : lineageId,
                verdict: 'resolved',
                confidence: 1,
                rationale: 'Current code removes the unsafe return.',
                evidence:
                  kind === 'missing evidence'
                    ? []
                    : [
                        {
                          path: 'src/a.ts',
                          startLine: 1,
                          endLine: 1,
                          reason: 'Current code removes the unsafe return.',
                        },
                      ],
              },
            ]
          ),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
      expect(envelope.coverage.state).toBe('complete');
      expect(envelope.publishing.lifecycle[0]).toMatchObject({
        verdict: eligible ? 'resolved' : 'uncertain',
        mutationEligible: eligible,
      });
      expect(envelope.snapshot.lineageHints[0].active).toBe(true);
      expect(envelope.publishing.summary.body).toContain(
        '0 new · 0 resolved · 0 confirmed open · 1 previous issue not verified'
      );
    }
  );
  it.each([
    {
      sourceHead: '2'.repeat(40),
      withHint: false,
      expectedUpdate: true,
      expectedOccurrences: 0,
    },
    {
      sourceHead: '2'.repeat(40),
      withHint: true,
      expectedUpdate: true,
      expectedOccurrences: 1,
    },
    {
      sourceHead: '3'.repeat(40),
      withHint: true,
      expectedUpdate: false,
      expectedOccurrences: 0,
    },
  ])(
    'uses only a distinct-head authoritative baseline ($withHint hints, $expectedUpdate update)',
    async ({ sourceHead, withHint, expectedUpdate, expectedOccurrences }) => {
      const inventory = completeLifecycleInventory();
      const builder = createProductionReviewProjectionBuilder({
        authorizationFacts,
        pr,
        config: DEFAULT_CONFIG,
        protocolLimits,
        assignments: [assignment('required-slot', true)],
        uncoveredPaths: [],
        uncoveredLifecycleTargetIds: [],
        lifecycleInventory: inventory,
      });
      const baseline = {
        schemaVersion: 'comparison_baseline.v1' as const,
        sourceReviewedHeadSha: sourceHead,
        sourceReviewRevisionHash: 'a'.repeat(64),
        sourceExecutionGeneration: '1',
        snapshotVersion: 1,
        projectionPolicyVersion: 'review-projection-policy.v5-t0' as const,
        projectionEnvelopeVersion: 'review_projection.v1' as const,
        appliedResolutions: withHint
          ? [
              {
                lineageId: `rrl_${'a'.repeat(32)}`,
                targetId: `rrt_${'a'.repeat(16)}`,
                threadId: 'thread',
                markerFingerprint: `rrl_${'a'.repeat(32)}`,
                resolvedAt: '2026-10-22T01:00:00.000Z',
              },
            ]
          : [],
        priorLineageHints: withHint
          ? [
              {
                lineageId: `rrl_${'a'.repeat(32)}`,
                category: 'correctness',
                normalizedFailureModeHash: 'a'.repeat(64),
                severity: FindingSeverity.Major,
                title: 'Original summary-only bug',
                message: 'Full original explanation.',
                filePath: 'src/a.ts',
                line: 1,
                firstSeenHeadSha: sourceHead,
                lastSeenHeadSha: sourceHead,
                active: true,
              },
            ]
          : [],
      };
      const result = await builder.build({
        comparisonBaseline: baseline,
        acceptedEvidence: [
          acceptedEvidence(
            'required-slot',
            fullCoverageManifest('required-slot')
          ),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
      expect(envelope.occurrences).toHaveLength(expectedOccurrences);
      expect(
        envelope.publishing.summary.body.includes('## Review updated')
      ).toBe(expectedUpdate);
      expect(inventory.loadCurrent).toHaveBeenCalledWith(
        expect.objectContaining({
          priorLineageHints: expectedUpdate ? baseline.priorLineageHints : [],
          appliedResolutions: expectedUpdate
            ? baseline.appliedResolutions
            : undefined,
        })
      );
      if (expectedOccurrences) {
        expect(envelope.publishing.summary.body).toContain(
          '0 new · 0 resolved · 0 confirmed open · 1 previous issue not verified'
        );
        expect(envelope.publishing.summary.body).toContain(
          'Original summary-only bug'
        );
        expect(envelope.snapshot.lineageHints[0].active).toBe(true);
      }
    }
  );
  it.each([2, 3])(
    'adds optional description only when publication budget %s permits it',
    async (maxPublicationOperations) => {
      const inventory = completeLifecycleInventory();
      const builder = createProductionReviewProjectionBuilder({
        authorizationFacts,
        pr,
        config: DEFAULT_CONFIG,
        protocolLimits: { ...protocolLimits, maxPublicationOperations },
        assignments: [assignment('required-slot', true)],
        uncoveredPaths: [],
        uncoveredLifecycleTargetIds: [],
        lifecycleInventory: inventory,
      });
      const description = {
        generatedMarkdown: '## Summary\nKeep ownership checks.',
        generationProvenance: {
          leaseId: 'description-lease',
          providerIndex: 0 as const,
          requestedModel: 'gpt-5.6-sol',
          actualModel: 'gpt-5.6-sol',
          providerRequestEnvelopeHash: 'a'.repeat(64),
        },
      };
      const result = await builder.build({
        acceptedEvidence: [
          acceptedEvidence(
            'required-slot',
            fullCoverageManifest('required-slot')
          ),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
        prDescription: description,
      });
      const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
      expect(envelope.publishing.prDescription).toEqual(
        maxPublicationOperations === 3 ? description : undefined
      );
      expect(envelope.coverage.state).toBe('complete');
      expect(envelope.authoritativeObservationIds).toEqual([
        'observation-required-slot',
      ]);
      expect(result.publicationOperationCount).toBe(maxPublicationOperations);
      expect(result.coverageComplete).toBe(true);
      expect(inventory.loadCurrent).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    LifecycleTargetDisposition.Active,
    LifecycleTargetDisposition.HumanReply,
  ])(
    'retains off-diff %s history on a same-head rerun without failing current coverage',
    async (disposition) => {
      const target = {
        targetId: 'old-caller',
        threadId: 'thread-old',
        trustedMarker: 'a'.repeat(24),
        title: 'Old caller lifecycle finding',
        message: 'The obsolete caller used the wrong runtime.',
        severity: FindingSeverity.Major,
        originalPath: '.github/workflows/reviewrouter-codex.yml',
        parentCommentUpdatedAt: '2026-07-22T00:00:00Z',
        threadCommentCount: 1,
        threadStateHash: 'a'.repeat(64),
        disposition,
        viewerCanResolve: true,
      };
      const inventory = completeLifecycleInventory();
      const load = jest
        .spyOn(inventory, 'loadCurrent')
        .mockImplementation(async () => ({
          inventoryVersion: 'review_lifecycle_inventory.v1',
          loadedForHeadSha: authorizationFacts.headSha,
          lifecycleStateHash: 'state',
          commandLedgerWatermark: 'ledger',
          complete: true,
          warnings: [],
          targets: [target],
        }));
      const builder = createProductionReviewProjectionBuilder({
        authorizationFacts,
        pr,
        config: DEFAULT_CONFIG,
        protocolLimits,
        assignments: [assignment('required-slot', true)],
        uncoveredPaths: [],
        uncoveredLifecycleTargetIds: [],
        lifecycleInventory: inventory,
      });
      const result = await builder.build({
        comparisonBaseline: {
          schemaVersion: 'comparison_baseline.v1',
          sourceReviewedHeadSha: authorizationFacts.headSha,
          sourceReviewRevisionHash: authorizationFacts.reviewRevisionHash,
          sourceExecutionGeneration: '1',
          snapshotVersion: 1,
          projectionPolicyVersion: 'review-projection-policy.v5-t0',
          projectionEnvelopeVersion: 'review_projection.v1',
          priorLineageHints: [],
          appliedResolutions: [],
        },
        acceptedEvidence: [
          acceptedEvidence(
            'required-slot',
            fullCoverageManifest('required-slot')
          ),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
      expect(load).toHaveBeenCalledTimes(1);
      expect(envelope.coverage.state).toBe('complete');
      expect(envelope.occurrences).toEqual([]);
      expect(envelope.publishing.summary.allClear).toBe(false);
      expect(envelope.publishing.check.title).toBe(
        'Review incomplete - unverified previous findings'
      );
      expect(envelope.publishing.check.conclusion).toBe('neutral');
      expect(envelope.publishing.summary.body).toContain(target.title);
      expect(envelope.publishing.summary.body).toContain(target.originalPath);
      expect(envelope.publishing.summary.body).toContain(
        disposition === LifecycleTargetDisposition.HumanReply
          ? 'human discussion'
          : 'outside review scope'
      );
      expect(envelope.publishing.summary.body).not.toMatch(/all clear/i);
      expect(envelope.publishing.lifecycle).toEqual([
        expect.objectContaining({
          targetId: target.targetId,
          verdict: 'uncertain',
          mutationEligible: false,
          reasonCodes: expect.arrayContaining(['outside_review_scope']),
        }),
      ]);
    }
  );

  it('retains the two producer-classified production bugs from five accepted OCR findings', async () => {
    // Sanitized actual OCR messages: prose such as "validation"/"Add ... test"
    // does not reverse the producer's bug classification. Test policy still applies.
    const findings = [
      {
        path: 'general-ledger/src/modules/ledger-entries/services/ledger-processor.service.ts',
        content:
          'This read detects only collisions that have already committed; it does not make the new global source identity atomic with creation. Two concurrent batch messages with the same `(source_type_id, source_id)` but different accounts can both get an empty result, lock different account rows, and both insert successfully because the existing unique constraint also includes `account_id`. The in-batch validation does not cover concurrent/separate requests, and the added concurrency test uses one account, so that constraint masks the race. Enforce uniqueness for `(source_type_id, source_id)` in the database (after handling existing collisions), or serialize/check-and-insert that pair transactionally before documenting it as globally unique.',
      },
      {
        path: 'general-ledger/src/modules/ledger-entries/services/ledger.service.ts',
        content:
          'Canonicalize `source_id` before checking uniqueness. `source_id` is accepted as a UUID by `@IsUUID`, which permits upper-case hex, while PostgreSQL stores/compares the `UUID` column canonically. Thus the same UUID in lower- and upper-case produces different Set keys and this check accepts the batch; after the first item is written, the consumer resolves the second to that same ledger entry and acknowledges it without creating its own posting. This reintroduces the silent batch-item loss this guard is intended to prevent. Add a mixed-case UUID test as well.',
      },
      {
        path: 'general-ledger/src/modules/ledger-entries/consumers/create-transaction.consumer.batch.spec.ts',
        content:
          'These assertions pass if both deliveries are nacked and no completion event is published, because the loop is vacuously true.',
      },
      {
        path: 'general-ledger/src/modules/ledger-entries/consumers/create-transaction.consumer.batch.spec.ts',
        content:
          'This final assertion can be satisfied by the completion event from the first delivery even if the post-reversal retry publishes no event.',
      },
      {
        path: 'general-ledger/src/modules/ledger-entries/consumers/dlx.consumer.spec.ts',
        content:
          'Despite the test name, mockMessage has no batchid, so this expectation requires retrying a COMPLETED standalone request.',
      },
    ];
    const paths = [...new Set(findings.map((finding) => finding.path))];
    const envelope = await projectNativeOcrComments(
      findings.map((finding) =>
        nativeOcrComment({ ...finding, category: 'bug' })
      ),
      'unsafe_a();\nunsafe_b();',
      paths
    );
    expect(envelope.coverage.state).toBe('complete');
    expect(envelope.occurrences).toHaveLength(2);
    expect(
      envelope.occurrences.map(
        (finding: { severity: string }) => finding.severity
      )
    ).toEqual(['major', 'major']);
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.summary.body).not.toContain('## No findings');
    expect(envelope.publishing.summary.body).not.toContain('.spec.ts');
    expect(envelope.mergeGate.conclusion).toBe('fail');
  });

  it.each([
    {
      category: 'security',
      providerKind: ReviewExecutionProviderKind.Ocr,
      testPath: false,
      kept: 1,
    },
    {
      category: 'security',
      providerKind: ReviewExecutionProviderKind.Ocr,
      testPath: true,
      kept: 0,
    },
    {
      category: 'style',
      providerKind: ReviewExecutionProviderKind.Ocr,
      testPath: false,
      kept: 0,
    },
    {
      category: 'correctness',
      providerKind: ReviewExecutionProviderKind.Ocr,
      testPath: false,
      kept: 0,
    },
    {
      category: 'security',
      providerKind: ReviewExecutionProviderKind.Codex,
      testPath: false,
      kept: 0,
    },
  ])(
    'preserves qualified OCR security classification without bypassing policy: %j',
    async ({ category, providerKind, testPath, kept }) => {
      // Exact normalized accepted finding from Payments PR30/run41744471499.
      const message =
        "The removal of `binding.buyerId === operation.buyerId` from the `ownsSubscription` function eliminates a critical platform-level authorization check. This check ensured that a subscription binding belongs to the same platform buyer (application-level identity) as the operation. Without it, a buyer who knows or can guess a `bindingId` and `providerSubscriptionRef` could potentially access subscription authority for bindings owned by other buyers, as long as the payment provider's `customerRef` happens to match. The `buyerId` (platform identity) and `customerRef` (payment provider identity) are distinct identifiers - a platform buyer may map to multiple provider customers, or the mapping may not be 1:1. Other authorization paths in the codebase (e.g., `selection.ts` lines 52 and 96, `outcomes.ts` line 129, `memory-operation-state.ts` lines 129 and 197) consistently retain the `buyerId` check, making this removal an inconsistency that weakens the authorization model.";
      const path = testPath
        ? 'packages/payments-core/src/features/payment-evidence/application/authority.spec.ts'
        : 'packages/payments-core/src/features/payment-evidence/application/authority.ts';
      const patch =
        '@@ -1 +1 @@\n-return binding.buyerId === operation.buyerId && binding.customerRef === operation.customerRef;\n+return binding.customerRef === operation.customerRef;';
      const finding = {
        category,
        severity: 'major',
        path,
        startLine: null,
        endLine: null,
        evidence: [],
        suggestion: null,
        placementConfidence: null,
        normalizedFailureModeHash:
          'ad853aa334981cf4c5c66a14c5181f875a7d5c713a6a386918dd05294e7a0085',
        title: message.slice(0, 400),
        message,
      };
      const evidence = acceptedEvidence(
        'security-slot',
        createReviewPromptCoverageManifest({
          workSlotId: 'security-slot',
          reviewRevisionHash: authorizationFacts.reviewRevisionHash,
          assignedPaths: [path],
          pathCoverage: [
            {
              path,
              kind: ReviewPromptPathCoverageKind.FullPatch,
              contentHash: '8'.repeat(64),
            },
          ],
        }),
        [],
        [finding]
      );
      const builder = createProductionReviewProjectionBuilder({
        authorizationFacts: {
          ...authorizationFacts,
          providerVoteLanes: [
            { ...authorizationFacts.providerVoteLanes[0], providerKind },
          ],
        },
        pr: {
          ...pr,
          files: [{ ...pr.files[0], filename: path, patch }],
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}`,
        },
        config: { ...DEFAULT_CONFIG, failOnSeverity: 'major' },
        protocolLimits,
        assignments: [
          {
            ...assignment('security-slot', true),
            providerKind,
            filePaths: [path],
          },
        ],
        uncoveredPaths: [],
        uncoveredLifecycleTargetIds: [],
        lifecycleInventory: completeLifecycleInventory(),
      });
      const result = await builder.build({
        acceptedEvidence: [
          {
            ...evidence,
            observation: { ...evidence.observation, providerKind },
          },
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
      expect(envelope.coverage.state).toBe('complete');
      expect(envelope.occurrences).toHaveLength(kept);
      if (kept) {
        expect(envelope.occurrences[0]).toMatchObject({
          category: 'security',
          severity: 'major',
        });
        expect(envelope.publishing.summary.allClear).toBe(false);
        expect(envelope.publishing.summary.body).toContain('ownsSubscription');
        expect(envelope.publishing.summary.body).not.toContain(
          '## No findings'
        );
        expect(envelope.mergeGate.conclusion).toBe('fail');
        expect(envelope.publishing.inlineReviewChunks).toHaveLength(0);
      }
    }
  );

  it('marks OCR verified spans and never re-anchors them through projection', async () => {
    // §8.2: an OCR verified HEAD span keeps its exact range in the final
    // placement. The colliding patch makes the legacy heuristic prefer the
    // added line 2 (see the Codex control below).
    const ocrFacts = {
      ...authorizationFacts,
      providerVoteLanes: [
        {
          providerKind: ReviewExecutionProviderKind.Ocr,
          providerVoteIdentityHash: '6'.repeat(64),
        },
      ],
    };
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts: ocrFacts,
      pr: collidingPr(),
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'ocr-slot',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Ocr,
          required: true,
          filePaths: ['src/a.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const result = await builder.build({
      acceptedEvidence: [
        spanEvidence(
          'ocr-slot',
          ReviewExecutionProviderKind.Ocr,
          ocrFacts.providerVoteLanes[0].providerVoteIdentityHash
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: ocrFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].anchorVerified).toBe(true);
    expect(envelope.occurrences[0].placement).toMatchObject({
      kind: 'inline',
      path: 'src/a.ts',
      line: 1,
      endLine: 1,
    });
  });

  it('drops committable suggestions when dedup expands separately verified OCR spans', async () => {
    const envelope = await projectNativeOcrComments([
      nativeOcrComment({
        existingCode: 'unsafe_a();',
        endLine: 1,
        suggestionCode: 'safe_a();',
      }),
      nativeOcrComment({
        existingCode: 'unsafe_b();',
        startLine: 2,
        suggestionCode: 'safe_b();',
      }),
    ]);

    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].placement.kind).toBe('file');
    expect(envelope.occurrences[0].suggestion).toBeUndefined();
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(envelope.publishing.summary.body).toContain(
      'Unsafe user data corrupts stored record'
    );
  });

  it.each([{ existingCode: null }, { existingCode: 'old_a();' }])(
    'keeps unverified OCR findings in file placement: %j',
    async (unverified) => {
      const envelope = await projectNativeOcrComments([
        nativeOcrComment(unverified),
      ]);

      expect(envelope.occurrences).toHaveLength(1);
      expect(envelope.occurrences[0].line).toBeUndefined();
      expect(envelope.occurrences[0].placement.kind).toBe('file');
      expect(envelope.occurrences[0].suggestion).toBeUndefined();
      expect(envelope.publishing.inlineReviewChunks).toEqual([]);
      expect(envelope.publishing.summary.body).toContain(
        'Unsafe user data corrupts stored record'
      );
      expect(envelope.publishing.summary.body).not.toContain('src/a.ts:1');
    }
  );

  it('keeps a colliding OCR quote in file placement and still degrades', async () => {
    const envelope = await projectNativeOcrComments(
      [nativeOcrComment({ existingCode: 'unsafe_a();', endLine: 1 })],
      'unsafe_a();\nunsafe_a();'
    );

    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].line).toBeUndefined();
    expect(envelope.occurrences[0].placement.kind).toBe('file');
    expect(envelope.occurrences[0].suggestion).toBeUndefined();
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(envelope.coverage.state).toBe('partial');
  });

  it('repairs a grounded quote with a bogus claimed range to its true span', async () => {
    const envelope = await projectNativeOcrComments([
      nativeOcrComment({
        existingCode: 'unsafe_b();',
        startLine: 2,
        endLine: 1,
        suggestionCode: 'safe_b();',
      }),
    ]);

    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].anchorVerified).toBe(true);
    expect(envelope.occurrences[0].placement).toMatchObject({
      kind: 'inline',
      path: 'src/a.ts',
      line: 2,
      endLine: 2,
    });
    expect(envelope.occurrences[0].suggestion).toBe('safe_b();');
    expect(envelope.coverage.state).toBe('complete');
  });

  it('preserves an unanchored finding when the first added line is a comment', async () => {
    const envelope = await projectNativeOcrComments(
      [nativeOcrComment({ existingCode: null })],
      '// New file header\nunsafe_b();'
    );

    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].placement.kind).toBe('file');
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(envelope.publishing.summary.body).not.toContain('src/a.ts:1');
  });

  it.each([
    {
      comment: nativeOcrComment(),
      expected: { startLine: 1, line: 2, endLine: 2 },
    },
    {
      comment: nativeOcrComment({
        existingCode: 'unsafe_a();',
        endLine: 1,
        suggestionCode: 'safe_a();',
      }),
      expected: { line: 1, endLine: 1 },
    },
  ])(
    'emits the verified OCR range in publication coordinates: $expected',
    async ({ comment, expected }) => {
      const envelope = await projectNativeOcrComments([comment]);
      const [published] = envelope.publishing.inlineReviewChunks.flatMap(
        (chunk: { comments: Record<string, unknown>[] }) => chunk.comments
      );

      expect(published).toMatchObject({ path: 'src/a.ts', ...expected });
      if (!('startLine' in expected))
        expect(published.startLine).toBeUndefined();
      expect(envelope.occurrences[0].anchorVerified).toBe(true);
      expect(envelope.occurrences[0].suggestion).toBe(comment.suggestionCode);
    }
  );

  it('skips OCR comments outside assigned inventory without creating a blocking finding', async () => {
    const envelope = await projectNativeOcrComments([
      nativeOcrComment({
        path: 'src/outside.ts',
        existingCode: 'outside_unsafe();',
        startLine: 0,
        endLine: 0,
      }),
    ]);

    expect(envelope.occurrences).toEqual([]);
    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.mergeGate.blockingLineageIds).toEqual([]);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
  });

  it('keeps the legacy heuristic for non-verified Codex spans', async () => {
    // Control: without the OCR verified marker the same span is re-anchored
    // to the competing added line exactly as before (byte-identical legacy).
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr: collidingPr(),
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [assignment('codex-slot', true)],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const result = await builder.build({
      acceptedEvidence: [
        spanEvidence(
          'codex-slot',
          ReviewExecutionProviderKind.Codex,
          authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
    expect(envelope.occurrences).toHaveLength(1);
    expect(envelope.occurrences[0].anchorVerified).toBeUndefined();
    expect(envelope.occurrences[0].placement).toMatchObject({
      kind: 'inline',
      path: 'src/a.ts',
      line: 2,
    });
  });

  it('still rejects required lifecycle coverage omitted by the current-diff plan', async () => {
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [assignment('required-slot', true)],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: ['current-diff-target'],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const result = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot',
          fullCoverageManifest('required-slot')
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(result.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.coverage.limitations).toContain(
      'lifecycle_target_uncovered:current-diff-target'
    );
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
  });

  it('reports one successful required provider slot as 1/1', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const manifest = fullCoverageManifest('required-slot');

    const projection = await builder.build({
      acceptedEvidence: [acceptedEvidence('required-slot', manifest)],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
    const summary = envelope.publishing.summary.body;

    expect(envelope.projectionPolicyVersion).toBe(
      'review-projection-policy.v6-comparison'
    );
    expect(envelope.authoritativeObservationIds).toEqual([
      'observation-required-slot',
    ]);
    expect(summary).toContain('## No findings');
    expect(summary).not.toContain('failed');
  });

  it('records every accepted clean observation in deterministic authoritative lineage', async () => {
    const builder = projectionBuilder([
      assignment('z-required-slot', true),
      assignment('a-optional-slot', false),
    ]);

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'z-required-slot',
          fullCoverageManifest('z-required-slot'),
          ['investigation_verified_clean']
        ),
        acceptedEvidence(
          'a-optional-slot',
          fullCoverageManifest('a-optional-slot'),
          ['investigation_verified_clean']
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.authoritativeObservationIds).toEqual([
      'observation-a-optional-slot',
      'observation-z-required-slot',
    ]);
    expect(envelope.occurrences).toEqual([]);
    expect(envelope.publishing.summary.allClear).toBe(true);
  });

  it('reports an exhausted required provider slot as 0/1', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);

    const projection = await builder.build({
      acceptedEvidence: [],
      exhaustedWorkSlotIds: ['required-slot'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.publishing.summary.body).toContain(
      '1 of 1 review providers failed.'
    );
  });

  it('explains missing accepted evidence without claiming retries', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);

    const projection = await builder.build({
      acceptedEvidence: [],
      exhaustedWorkSlotIds: ['required-slot'],
      exhaustedWorkSlotReasons: new Map([
        ['required-slot', 'attempt_budget_exhausted'],
      ]),
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const summary = JSON.parse(projection.projectionEnvelopeCanonicalJson)
      .publishing.summary.body;

    expect(summary).toContain('**Why the review is incomplete:**');
    expect(summary).toContain(
      'The review provider did not return a result we could use.'
    );
    expect(summary).not.toContain('retry attempts');
    expect(summary).not.toContain('attempt_budget_exhausted');
  });

  it('counts one provider across batches and fails it when one required batch is exhausted', async () => {
    const builder = projectionBuilder([
      assignment('required-slot-1', true),
      assignment('required-slot-2', true),
    ]);

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot-1',
          fullCoverageManifest('required-slot-1')
        ),
      ],
      exhaustedWorkSlotIds: ['required-slot-2'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const summary = JSON.parse(projection.projectionEnvelopeCanonicalJson)
      .publishing.summary.body;

    expect(summary).toContain('1 of 1 review providers failed.');
    expect(summary).not.toContain('2 of');
  });

  it('reports 0/0 only when no required provider slots were planned', async () => {
    const builder = projectionBuilder([]);

    const projection = await builder.build({
      acceptedEvidence: [],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const summary = JSON.parse(projection.projectionEnvelopeCanonicalJson)
      .publishing.summary.body;
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(summary).toContain('## No reportable findings in reviewed files');
    expect(summary).toContain('<!-- reviewrouter:review-status:complete -->');
    expect(summary).toContain('| Providers | 0/0 |');
    expect(envelope.coverage).toMatchObject({
      state: 'complete',
      reviewedFiles: 0,
      unreviewedFiles: 1,
    });
    expect(envelope.authoritativeObservationIds).toEqual([]);
  });

  it('makes required-slot coverage partial when context inspection is incomplete', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const manifest = fullCoverageManifest('required-slot');

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('required-slot', manifest, [
          'context_inspection_incomplete',
        ]),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage).toMatchObject({
      state: 'partial',
      limitations: ['work_slot_context_inspection_incomplete:required-slot'],
    });
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.check.conclusion).toBe(CheckConclusion.Neutral);
  });

  it.each([
    {
      cause: 'review_main_incomplete',
      explanation: 'Completion of all required review work was not confirmed.',
    },
    {
      cause: 'review_round_incomplete',
      explanation: 'The review stopped before completing its review rounds.',
    },
    {
      cause: 'review_phase_incomplete',
      explanation: 'A review phase could not be completed.',
    },
  ])(
    'explains $cause with complete path coverage',
    async ({ cause, explanation }) => {
      const builder = projectionBuilder([assignment('required-slot', true)]);
      const projection = await builder.build({
        acceptedEvidence: [
          acceptedEvidence(
            'required-slot',
            fullCoverageManifest('required-slot'),
            ['context_inspection_incomplete', 'provider_warning', cause],
            [
              {
                category: 'correctness',
                endLine: 1,
                evidence: [],
                message:
                  'When the query returns null, dereferencing result.id throws before the API returns its response.',
                normalizedFailureModeHash: '9'.repeat(64),
                path: 'src/a.ts',
                placementConfidence: null,
                severity: 'major',
                startLine: 1,
                suggestion: null,
                title: 'Null result crashes API request',
              },
            ]
          ),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      });
      const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
      expect(envelope.coverage).toMatchObject({
        state: 'partial',
        reviewedFiles: 1,
        unreviewedFiles: 0,
      });
      expect(envelope.publishing.summary.body).toContain(explanation);
      expect(projection.findingCount).toBe(1);
      expect(envelope.publishing.summary.body).toContain(
        'Null result crashes API request'
      );
      expect(envelope.publishing.summary.body).toContain(
        '<!-- reviewrouter:review-status:incomplete -->'
      );
      expect(envelope.publishing.summary.body).not.toContain(cause);
      expect(envelope.publishing.summary.allClear).toBe(false);
      expect(envelope.publishing.check.conclusion).toBe(
        CheckConclusion.Neutral
      );
      expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    }
  );

  it('explains an unverified native span while keeping full-path evidence partial', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot',
          fullCoverageManifest('required-slot'),
          [
            'context_inspection_incomplete',
            'provider_warning',
            'unverified_native_span',
          ]
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage).toMatchObject({
      state: 'partial',
      reviewedFiles: 1,
      unreviewedFiles: 0,
    });
    expect(envelope.publishing.summary.body).toContain(
      'Quoted code could not be verified against a unique span in the reviewed file.'
    );
    expect(envelope.publishing.summary.body).toContain(
      'Affected findings remain at file level without inline anchors or suggested patches.'
    );
    expect(envelope.publishing.summary.body).not.toContain(
      'unverified_native_span'
    );
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
  });

  it('keeps full-path coverage complete when an unverified span is only advisory', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot',
          fullCoverageManifest('required-slot'),
          ['provider_warning', 'unverified_native_span']
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage).toMatchObject({
      state: 'complete',
      limitations: [],
      reviewedFiles: 1,
      unreviewedFiles: 0,
    });
    expect(envelope.publishing.summary.body).not.toContain(
      'Quoted code could not be verified'
    );
  });

  it('publishes investigation findings as partial when the investigation is inconclusive', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const manifest = fullCoverageManifest('required-slot');

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('required-slot', manifest, [
          'investigation_findings',
          'investigation_inconclusive',
        ]),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage).toMatchObject({
      state: 'partial',
      limitations: ['work_slot_investigation_inconclusive:required-slot'],
    });
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.check.conclusion).toBe(CheckConclusion.Neutral);
  });

  it('keeps current-head coverage complete for non-blocking quality flags', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const manifest = fullCoverageManifest('required-slot');

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('required-slot', manifest, [
          'provider_warning',
          'cross_revision_reuse_disabled',
        ]),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });

    expect(projection.coverageComplete).toBe(true);
    expect(
      JSON.parse(projection.projectionEnvelopeCanonicalJson).coverage
    ).toMatchObject({ state: 'complete', limitations: [] });
  });

  it('keeps coverage complete for paths explicitly excluded by review policy', async () => {
    const builder = projectionBuilder([assignment('required-slot', true)]);
    const manifest = createReviewPromptCoverageManifest({
      workSlotId: 'required-slot',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.PolicyExcluded,
          contentHash: null,
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [acceptedEvidence('required-slot', manifest)],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(projection.coverageComplete).toBe(true);
    expect(envelope.coverage).toMatchObject({
      state: 'complete',
      totalFiles: 1,
      reviewedFiles: 0,
      unreviewedFiles: 0,
      limitations: [],
    });
  });

  it('does not downgrade required coverage for incomplete optional evidence', async () => {
    const builder = projectionBuilder([
      assignment('required-slot', true),
      assignment('optional-slot', false),
    ]);

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'required-slot',
          fullCoverageManifest('required-slot')
        ),
        acceptedEvidence(
          'optional-slot',
          fullCoverageManifest('optional-slot'),
          [
            'context_inspection_incomplete',
            'review_main_incomplete',
            'review_round_incomplete',
            'review_phase_incomplete',
          ]
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage).toMatchObject({
      state: 'complete',
      limitations: [],
    });
    expect(envelope.publishing.summary.body).toContain('## No findings');
    expect(envelope.publishing.summary.body).not.toContain(
      'Why the review is incomplete'
    );
    expect(envelope.publishing.summary.body).not.toContain(
      'review_phase_incomplete'
    );
  });

  it('publishes only neutral coverage output when an assigned path lacks full patch proof', async () => {
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'slot-1',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: {
        loadCurrent: jest.fn().mockResolvedValue({
          inventoryVersion: 'review_lifecycle_inventory.v1',
          loadedForHeadSha: pr.headSha,
          lifecycleStateHash: 'lifecycle-state-1',
          commandLedgerWatermark: 'ledger-1',
          complete: true,
          warnings: [],
          targets: [],
        }),
      },
    });
    const coverageManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-1',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.SummaryOnly,
          contentHash: '9'.repeat(64),
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [acceptedEvidence('slot-1', coverageManifest)],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(projection.coverageComplete).toBe(false);
    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.publishing.summary.allClear).toBe(false);
    expect(envelope.publishing.check.conclusion).toBe(CheckConclusion.Neutral);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(envelope.publishing.lifecycle).toEqual([]);
    expect(envelope.snapshot).toEqual({
      lineageHints: [],
      occurrenceProvenance: [],
    });
  });

  it('never counts files of a stopped engine run as reviewed', async () => {
    // A partial OCR run (request allowance or output-limit stop) is accepted
    // for the groups it finished; before, the summary said "N/N reviewed".
    const twoFilePr = {
      ...pr,
      files: [
        ...pr.files,
        {
          filename: 'src/b.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+more',
        },
      ],
    };
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr: twoFilePr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'slot-1',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts', 'src/b.ts'],
        },
      ],
      uncoveredPaths: [],
      unfinishedPaths: (workSlotId) =>
        workSlotId === 'slot-1' ? ['src/b.ts'] : [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const coverageManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-1',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts', 'src/b.ts'],
      pathCoverage: ['src/a.ts', 'src/b.ts'].map((path, index) => ({
        path,
        kind: ReviewPromptPathCoverageKind.FullPatch,
        contentHash: String(index + 7).repeat(64),
      })),
    });
    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('slot-1', coverageManifest, [
          'context_inspection_incomplete',
          'provider_warning',
        ]),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage).toMatchObject({
      state: 'partial',
      totalFiles: 2,
      reviewedFiles: 1,
      unreviewedFiles: 1,
    });
    expect(envelope.coverage.files).toEqual([
      { path: 'src/a.ts', status: 'full' },
      {
        path: 'src/b.ts',
        status: 'unreviewed',
        reason: 'the review did not finish this file',
      },
    ]);
    expect(envelope.publishing.summary.body).toContain(
      '- <code>src/b.ts</code> - unreviewed — the review did not finish this file'
    );
  });

  it('keeps a file one required lane did not finish out of the reviewed count', async () => {
    // Two required lanes cover the same files; the second one finished
    // src/b.ts, but the first did not, and a required gap wins.
    const twoFilePr = {
      ...pr,
      files: [
        ...pr.files,
        {
          filename: 'src/b.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+more',
        },
      ],
    };
    const lane = (workSlotId: string) => ({
      workSlotId,
      taskKind: ReviewTaskKind.FindingDiscovery,
      providerKind: ReviewExecutionProviderKind.Codex,
      required: true,
      filePaths: ['src/a.ts', 'src/b.ts'],
    });
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr: twoFilePr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [lane('slot-1'), lane('slot-2')],
      uncoveredPaths: [],
      unfinishedPaths: (workSlotId) =>
        workSlotId === 'slot-1' ? ['src/b.ts'] : [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const manifest = (workSlotId: string) =>
      createReviewPromptCoverageManifest({
        workSlotId,
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
        assignedPaths: ['src/a.ts', 'src/b.ts'],
        pathCoverage: ['src/a.ts', 'src/b.ts'].map((path, index) => ({
          path,
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: String(index + 7).repeat(64),
        })),
      });
    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('slot-1', manifest('slot-1'), [
          'context_inspection_incomplete',
          'provider_warning',
        ]),
        acceptedEvidence('slot-2', manifest('slot-2')),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);
    expect(envelope.coverage).toMatchObject({
      state: 'partial',
      reviewedFiles: 1,
      unreviewedFiles: 1,
    });
  });

  it('publishes a per-file coverage manifest in the partial summary body', async () => {
    const partialPr = {
      ...pr,
      files: [
        ...pr.files,
        {
          filename: 'src/b.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+more',
        },
        {
          filename: 'src/c.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+other',
        },
      ],
    };
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr: partialPr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'slot-1',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts', 'src/b.ts'],
        },
      ],
      uncoveredPaths: ['src/c.ts'],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const coverageManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-1',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts', 'src/b.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.SummaryOnly,
          contentHash: '9'.repeat(64),
        },
        {
          path: 'src/b.ts',
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: '8'.repeat(64),
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(
          'slot-1',
          coverageManifest,
          [],
          [
            {
              title: 'Preliminary finding from partial lane',
              message: 'Concrete failure message for the partial run.',
              path: 'src/b.ts',
              severity: 'major',
              normalizedFailureModeHash: 'a'.repeat(64),
            },
          ]
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.coverage.files).toEqual([
      {
        path: 'src/a.ts',
        status: 'compacted',
        reason: 'summary-only content in prompt',
      },
      { path: 'src/b.ts', status: 'full' },
      {
        path: 'src/c.ts',
        status: 'unreviewed',
        reason: 'no review work slot covered this file',
      },
    ]);
    const body = envelope.publishing.summary.body;
    expect(body).toContain(
      '- <code>src/a.ts</code> - compacted — summary-only content in prompt'
    );
    expect(body).toContain('- <code>src/b.ts</code> - full');
    expect(body).toContain(
      '- <code>src/c.ts</code> - unreviewed — no review work slot covered this file'
    );
    // Findings surface in the summary body but stay out of inline comments
    // while coverage is partial.
    expect(body).toContain('Preliminary finding from partial lane');
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
  });

  it('keeps a required coverage gap visible when another required slot covers the same path', async () => {
    const sharedPr = {
      ...pr,
      files: [
        ...pr.files,
        {
          filename: 'src/b.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1 @@\n+more',
        },
      ],
    };
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr: sharedPr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'slot-1',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts'],
        },
        {
          workSlotId: 'slot-2',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts', 'src/b.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const summaryOnlyManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-1',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.SummaryOnly,
          contentHash: '9'.repeat(64),
        },
      ],
    });
    const fullPatchManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-2',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts', 'src/b.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: '8'.repeat(64),
        },
        {
          path: 'src/b.ts',
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: '7'.repeat(64),
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('slot-1', summaryOnlyManifest),
        acceptedEvidence('slot-2', fullPatchManifest),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage.state).toBe('partial');
    // The summary-only gap from slot-1 must survive slot-2's full patch proof.
    expect(envelope.coverage.files).toEqual([
      {
        path: 'src/a.ts',
        status: 'compacted',
        reason: 'summary-only content in prompt',
      },
      { path: 'src/b.ts', status: 'full' },
    ]);
  });

  it('does not let an optional lane full patch erase a required work slot gap', async () => {
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'slot-1',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts'],
        },
        {
          workSlotId: 'slot-2',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: false,
          filePaths: ['src/a.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const summaryOnlyManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-1',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.SummaryOnly,
          contentHash: '9'.repeat(64),
        },
      ],
    });
    const fullPatchManifest = createReviewPromptCoverageManifest({
      workSlotId: 'slot-2',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: '8'.repeat(64),
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [
        acceptedEvidence('slot-1', summaryOnlyManifest),
        acceptedEvidence('slot-2', fullPatchManifest),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const envelope = JSON.parse(projection.projectionEnvelopeCanonicalJson);

    expect(envelope.coverage.state).toBe('partial');
    expect(envelope.coverage.files).toEqual([
      {
        path: 'src/a.ts',
        status: 'compacted',
        reason: 'summary-only content in prompt',
      },
    ]);
  });

  it('does not make coverage partial for an exhausted optional vote lane', async () => {
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'required-slot',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: true,
          filePaths: ['src/a.ts'],
        },
        {
          workSlotId: 'optional-slot',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: false,
          filePaths: ['src/a.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const requiredManifest = createReviewPromptCoverageManifest({
      workSlotId: 'required-slot',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.FullPatch,
          contentHash: '8'.repeat(64),
        },
      ],
    });

    const projection = await builder.build({
      acceptedEvidence: [acceptedEvidence('required-slot', requiredManifest)],
      exhaustedWorkSlotIds: ['optional-slot'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });

    expect(projection.coverageComplete).toBe(true);
    expect(
      JSON.parse(projection.projectionEnvelopeCanonicalJson).coverage
    ).toMatchObject({ state: 'complete', limitations: [] });
  });

  it('still rejects an invalid optional coverage manifest', async () => {
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config: DEFAULT_CONFIG,
      protocolLimits,
      assignments: [
        {
          workSlotId: 'optional-slot',
          taskKind: ReviewTaskKind.FindingDiscovery,
          providerKind: ReviewExecutionProviderKind.Codex,
          required: false,
          filePaths: ['src/a.ts'],
        },
      ],
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: completeLifecycleInventory(),
    });
    const optionalManifest = createReviewPromptCoverageManifest({
      workSlotId: 'optional-slot',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: ['src/a.ts'],
      pathCoverage: [
        {
          path: 'src/a.ts',
          kind: ReviewPromptPathCoverageKind.SummaryOnly,
          contentHash: '7'.repeat(64),
        },
      ],
    });

    await expect(
      builder.build({
        acceptedEvidence: [
          acceptedEvidence('optional-slot', {
            ...optionalManifest,
            coverageHash: '0'.repeat(64),
          }),
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      })
    ).rejects.toThrow('review_projection_coverage_manifest_hash_invalid');
  });
});

function completeLifecycleInventory() {
  return {
    loadCurrent: jest.fn().mockResolvedValue({
      inventoryVersion: 'review_lifecycle_inventory.v1',
      loadedForHeadSha: pr.headSha,
      lifecycleStateHash: 'lifecycle-state-1',
      commandLedgerWatermark: 'ledger-1',
      complete: true,
      warnings: [],
      targets: [],
    }),
  };
}

function projectionBuilder(
  assignments: Array<{
    workSlotId: string;
    taskKind: ReviewTaskKind;
    providerKind: ReviewExecutionProviderKind;
    required: boolean;
    filePaths: string[];
  }>,
  extra: Partial<
    Parameters<typeof createProductionReviewProjectionBuilder>[0]
  > = {}
) {
  return createProductionReviewProjectionBuilder({
    authorizationFacts,
    pr,
    config: DEFAULT_CONFIG,
    protocolLimits,
    assignments,
    uncoveredPaths: [],
    uncoveredLifecycleTargetIds: [],
    lifecycleInventory: completeLifecycleInventory(),
    ...extra,
  });
}

function assignment(workSlotId: string, required: boolean) {
  return {
    workSlotId,
    taskKind: ReviewTaskKind.FindingDiscovery,
    providerKind: ReviewExecutionProviderKind.Codex,
    required,
    filePaths: ['src/a.ts'],
  };
}

function fullCoverageManifest(workSlotId: string) {
  return createReviewPromptCoverageManifest({
    workSlotId,
    reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    assignedPaths: ['src/a.ts'],
    pathCoverage: [
      {
        path: 'src/a.ts',
        kind: ReviewPromptPathCoverageKind.FullPatch,
        contentHash: '8'.repeat(64),
      },
    ],
  });
}

function acceptedEvidence(
  workSlotId: string,
  coverageManifest: ReturnType<typeof createReviewPromptCoverageManifest>,
  qualityFlags: string[] = [],
  normalizedFindings: Record<string, unknown>[] = [],
  normalizedLifecycleRevalidations: Record<string, unknown>[] = []
) {
  const payloadCanonicalJson = JSON.stringify({
    payloadVersion: 2,
    normalizedFindings,
    normalizedLifecycleRevalidations,
  });
  return {
    workSlotId,
    coverageManifest,
    observation: {
      observationId: `observation-${workSlotId}`,
      eligibilityPolicyVersion: 'eligibility.v1',
      providerKind: ReviewExecutionProviderKind.Codex,
      providerInvocationKey: '7'.repeat(64),
      providerVoteIdentityHash:
        authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash,
      payloadCanonicalJson,
      payloadHash: '8'.repeat(64),
      byteCount: Buffer.byteLength(payloadCanonicalJson),
      findingCount: normalizedFindings.length,
      actualModel: 'gpt-5.6-sol',
      qualityFlags,
      transportAttemptCount: 1,
      schemaValidated: true,
      fullyConsumed: true,
    },
  };
}

/** PR whose diff collides: the heuristic prefers the added line 2. */
function collidingPr() {
  const patch = [
    '@@ -1,2 +1,2 @@',
    '-function old() {',
    '-  return old();',
    '+function neu() {',
    '+  return neu();',
  ].join('\n');
  return {
    ...pr,
    files: [
      {
        filename: 'src/a.ts',
        status: 'modified' as const,
        additions: 2,
        deletions: 2,
        changes: 4,
        patch,
      },
    ],
    diff: `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n${patch}`,
  };
}

/** One normalized finding with a verified single-line span at new line 1. */
function spanEvidence(
  workSlotId: string,
  providerKind: ReviewExecutionProviderKind,
  providerVoteIdentityHash: string,
  finding: { category?: string; severity?: string } = {}
) {
  const payloadCanonicalJson = JSON.stringify({
    payloadVersion: 2,
    normalizedFindings: [
      {
        category: 'correctness',
        endLine: 1,
        evidence: [],
        message: 'The return value is wrong.',
        normalizedFailureModeHash: '9'.repeat(64),
        path: 'src/a.ts',
        placementConfidence: null,
        severity: 'major',
        startLine: 1,
        suggestion: 'return ok();',
        title: 'Wrong return value',
        ...finding,
      },
    ],
    normalizedLifecycleRevalidations: [],
  });
  return {
    workSlotId,
    coverageManifest: fullCoverageManifest(workSlotId),
    observation: {
      observationId: `observation-${workSlotId}`,
      eligibilityPolicyVersion: 'eligibility.v1',
      providerKind,
      providerInvocationKey: '7'.repeat(64),
      providerVoteIdentityHash,
      payloadCanonicalJson,
      payloadHash: '8'.repeat(64),
      byteCount: Buffer.byteLength(payloadCanonicalJson),
      findingCount: 1,
      actualModel: 'observed-model',
      qualityFlags: [],
      transportAttemptCount: 1,
      schemaValidated: true,
      fullyConsumed: true,
    },
  };
}

const authorizationFacts = {
  workspaceId: 'workspace-1',
  repositoryConnectionId: 'connection-1',
  scmRepositoryIdentityId: 'repository-1',
  pullRequestNumber: 1,
  sourceRunId: 'run-1',
  sourceRunAttempt: '1',
  baseSha: '1'.repeat(40),
  mergeBaseSha: '2'.repeat(40),
  headSha: '3'.repeat(40),
  reviewRevisionHash: '4'.repeat(64),
  trustDomain: 'github-actions',
  producerReleaseId: 'release-1',
  selectedProtocolVersion: '2',
  schemaDigest: '5'.repeat(64),
  providerVoteLanes: [
    {
      providerKind: ReviewExecutionProviderKind.Codex,
      providerVoteIdentityHash: '6'.repeat(64),
    },
  ],
};

const pr = {
  number: 1,
  title: 'Partial coverage',
  body: '',
  author: 'reviewer',
  draft: false,
  labels: [],
  files: [
    {
      filename: 'src/a.ts',
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '@@ -1 +1 @@\n+changed',
    },
  ],
  diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+changed',
  additions: 1,
  deletions: 0,
  baseSha: authorizationFacts.baseSha,
  headSha: authorizationFacts.headSha,
};

const protocolLimits = {
  maxWorkSlots: 10,
  maxAttemptsPerSlot: 3,
  maxObservationBytes: 100_000,
  maxObservationFindings: 100,
  maxProjectionBytes: 200_000,
  maxProjectionFindings: 100,
  maxPublicationOperations: 100,
  maxPublicationChunks: 20,
  maxPublicationBodyBytes: 200_000,
  maxRequestBatchSize: 20,
  maxLeaseDurationMs: 60_000,
  maxResultReportDurationMs: 60_000,
  maxReconciliationDurationMs: 60_000,
};

function nativeOcrComment(
  overrides: Partial<OcrNativeComment> = {}
): OcrNativeComment {
  return {
    path: 'src/a.ts',
    content:
      'Unsafe user data corrupts stored record\nThe changed runtime writes unsafe data and causes data loss for users.',
    existingCode: 'unsafe_a();\nunsafe_b();',
    suggestionCode: 'safe_a();\nsafe_b();',
    startLine: 1,
    endLine: 2,
    category: 'correctness',
    severity: 'high',
    ...overrides,
  };
}

async function projectNativeOcrComments(
  comments: readonly OcrNativeComment[],
  headContent = 'unsafe_a();\nunsafe_b();',
  paths: readonly string[] = ['src/a.ts']
) {
  const patch = [
    '@@ -1,2 +1,2 @@',
    '-old_a();',
    '-old_b();',
    ...headContent.split('\n').map((line) => `+${line}`),
  ].join('\n');
  const context = {
    ...pr,
    files: paths.map((filename) => ({
      ...pr.files[0],
      filename,
      additions: 2,
      deletions: 2,
      changes: 4,
      patch,
    })),
    diff: paths
      .map(
        (filename) =>
          `diff --git a/${filename} b/${filename}\n--- a/${filename}\n+++ b/${filename}\n${patch}`
      )
      .join('\n'),
  };
  const accepted = acceptOcrManagedReviewResult({
    admission: authorizationFacts,
    effectFacts: { effect: 'none' },
    process: {
      closed: true,
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
    },
    observedActualModel: 'observed-model',
    observedRequestCount: 1,
    selectedPaths: paths,
    headFiles: new Map([
      ...paths.map((filename) => [filename, headContent] as const),
      ['src/outside.ts', 'outside_unsafe();'],
    ]),
    diffPositions: new Map(
      paths.map((filename) => [filename, mapLinesToPositions(patch)])
    ),
    resultBytes: Buffer.from(
      JSON.stringify({
        comments: comments.map((comment) => ({
          path: comment.path,
          content: comment.content,
          existing_code: comment.existingCode,
          suggestion_code: comment.suggestionCode,
          start_line: comment.startLine,
          end_line: comment.endLine,
          category: comment.category,
          severity: comment.severity,
        })),
        manifest: {
          schema_version: 'ocr.run-manifest/v1',
          operation: 'review',
          input: {
            mode: 'range',
            resolved_base: authorizationFacts.mergeBaseSha,
            resolved_head: authorizationFacts.headSha,
          },
        },
        reviewrouter_outcome: {
          schema_version: 'reviewrouter.ocr-outcome/v1',
          run_stop_cause: null,
          grouping:
            paths.length === 1
              ? { state: 'not_applicable', reason: 'single_file' }
              : { state: 'completed', reason: null },
          groups: [
            {
              paths,
              main_completed: true,
              stop_cause: null,
              rounds: { configured: 2, started: 1, completed: 1 },
              phases: {
                plan: { state: 'not_applicable', reason: 'threshold' },
                compression: { state: 'not_applicable', reason: 'no_zone' },
                relocation: { state: 'completed', reason: null },
                filter: { state: 'completed', reason: null },
              },
              filter_decision_valid: true,
            },
          ],
        },
      })
    ),
  });
  expect(accepted.normalized.findings).toHaveLength(
    comments.filter((comment) => paths.includes(comment.path)).length
  );
  const payload = normalizeReviewObservation({
    workSlotId: 'ocr-slot',
    attemptOrdinal: 1,
    providerName: 'ocr/managed',
    requestedModel: 'requested-model',
    result: {
      content: '',
      findings: [...accepted.normalized.findings],
      actualModel: accepted.actualModel,
      usage: accepted.usage,
    },
    qualityFlags: accepted.partial
      ? ['context_inspection_incomplete', 'provider_warning']
      : [],
  });
  const evidence = acceptedEvidence(
    'ocr-slot',
    createReviewPromptCoverageManifest({
      workSlotId: 'ocr-slot',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: paths,
      pathCoverage: paths.map((filename) => ({
        path: filename,
        kind: ReviewPromptPathCoverageKind.FullPatch,
        contentHash: '8'.repeat(64),
      })),
    })
  );
  const builder = createProductionReviewProjectionBuilder({
    authorizationFacts: {
      ...authorizationFacts,
      providerVoteLanes: [
        {
          providerKind: ReviewExecutionProviderKind.Ocr,
          providerVoteIdentityHash:
            authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash,
        },
      ],
    },
    pr: context,
    config: { ...DEFAULT_CONFIG, failOnSeverity: 'major' },
    protocolLimits,
    assignments: [
      {
        workSlotId: 'ocr-slot',
        taskKind: ReviewTaskKind.FindingDiscovery,
        providerKind: ReviewExecutionProviderKind.Ocr,
        required: true,
        filePaths: paths,
      },
    ],
    uncoveredPaths: [],
    uncoveredLifecycleTargetIds: [],
    lifecycleInventory: completeLifecycleInventory(),
  });
  const projection = await builder.build({
    acceptedEvidence: [
      {
        ...evidence,
        observation: {
          ...evidence.observation,
          ...payload,
          providerKind: ReviewExecutionProviderKind.Ocr,
        },
      },
    ],
    exhaustedWorkSlotIds: [],
    reviewRevisionHash: authorizationFacts.reviewRevisionHash,
  });
  return JSON.parse(projection.projectionEnvelopeCanonicalJson);
}

it('derives verifier confirmations from accepted restored slots, keeping companion absence outside discovery coverage', async () => {
  let notice: 'output_invalid' | 'output_truncated' = 'output_invalid';
  let failedVerification = false;
  const inventory = completeLifecycleInventory();
  const marker = 'a'.repeat(24);
  const commentStateHash = 'b'.repeat(64);
  const parentUpdatedAt = '2026-10-22T00:00:00.000Z';
  inventory.loadCurrent.mockResolvedValue({
    ...(await inventory.loadCurrent()),
    targets: [
      {
        targetId: 'old-tax',
        threadId: 'thread-tax',
        trustedMarker: marker,
        title: 'Tax divisor is zero',
        message: 'A valid input causes division by zero.',
        severity: FindingSeverity.Major,
        originalPath: 'src/a.ts',
        currentPath: 'src/a.ts',
        parentCommentUpdatedAt: parentUpdatedAt,
        threadCommentCount: 1,
        threadStateHash: commentStateHash,
        disposition: LifecycleTargetDisposition.Active,
        viewerCanResolve: true,
      },
    ],
  });
  const verifierSlot = {
    ...assignment('verifier-slot', false),
    taskKind: ReviewTaskKind.LifecycleRevalidation,
    filePaths: [],
  };
  const builder = createProductionReviewProjectionBuilder({
    providerFailure: () => (failedVerification ? notice : undefined),
    authorizationFacts,
    pr,
    config: {
      ...DEFAULT_CONFIG,
      reviewThreadLifecycle: 'report',
      failOnSeverity: 'major',
    },
    protocolLimits,
    assignments: [assignment('discovery-slot', true), verifierSlot],
    uncoveredPaths: [],
    uncoveredLifecycleTargetIds: [],
    lifecycleInventory: inventory,
    lifecycleVerification: {
      plannedProviderVoteKeys: [
        authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash,
      ],
      mode: 'report',
      witnessesByTargetId: {
        'old-tax': {
          threadId: 'thread-tax',
          fingerprint: marker,
          parentUpdatedAt,
          commentStateHash,
        },
      },
      assignedTargetIdsByWorkSlotId: { 'verifier-slot': ['old-tax'] },
    },
  });
  const discovery = acceptedEvidence(
    'discovery-slot',
    fullCoverageManifest('discovery-slot')
  );
  const verifier = acceptedEvidence(
    'verifier-slot',
    createReviewPromptCoverageManifest({
      workSlotId: 'verifier-slot',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      assignedPaths: [],
      pathCoverage: [],
    }),
    [],
    [],
    [
      {
        targetId: 'old-tax',
        fingerprint: marker,
        verdict: 'still_valid',
        confidence: 0.99,
        evidence: [],
        rationale: 'Accepted scoped source proof.',
      },
    ]
  );
  const result = await builder.build({
    acceptedEvidence: [discovery, verifier],
    exhaustedWorkSlotIds: [],
    reviewRevisionHash: authorizationFacts.reviewRevisionHash,
  });
  const projection = JSON.parse(result.projectionEnvelopeCanonicalJson);
  expect(projection.projectionPolicyVersion).toBe(
    'review-projection-policy.v7-lifecycle-verification'
  );
  expect(projection.occurrences).toEqual([]);
  expect(projection.coverage.state).toBe('complete');
  expect(projection.mergeGate.blockingConfirmedLifecycleTargetIds).toEqual([
    'old-tax',
  ]);
  expect(projection.publishing.lifecycle[0].verification).toMatchObject({
    confirmationState: 'confirmed_open',
    observationIds: ['observation-verifier-slot'],
  });
  failedVerification = true;
  for (notice of ['output_invalid', 'output_truncated'] as const) {
    const missing = await builder.build({
      comparisonBaseline: {
        schemaVersion: 'comparison_baseline.v1',
        sourceReviewedHeadSha: '0'.repeat(40),
        sourceReviewRevisionHash: 'a'.repeat(64),
        sourceExecutionGeneration: '1',
        snapshotVersion: 1,
        projectionPolicyVersion: 'review-projection-policy.v6-comparison',
        projectionEnvelopeVersion: 'review_projection.v1',
        appliedResolutions: [],
        priorLineageHints: [
          {
            lineageId: marker,
            category: 'correctness',
            normalizedFailureModeHash: 'a'.repeat(64),
            severity: FindingSeverity.Major,
            title: 'Tax divisor is zero',
            message: 'Prior bug',
            filePath: 'src/a.ts',
            line: 1,
            firstSeenHeadSha: '0'.repeat(40),
            lastSeenHeadSha: '0'.repeat(40),
            active: true,
          },
        ],
      },
      acceptedEvidence: [discovery],
      exhaustedWorkSlotIds: ['verifier-slot'],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const missingProjection = JSON.parse(
      missing.projectionEnvelopeCanonicalJson
    );
    expect(missingProjection.coverage.state).toBe('complete');
    expect(
      missingProjection.publishing.lifecycle[0].verification.confirmationState
    ).toBe('unverified');
    expect(missingProjection.publishing.summary.allClear).toBe(false);
    const body = missingProjection.publishing.summary.body;
    expect(body).toContain(
      notice === 'output_invalid'
        ? 'A verification response did not satisfy the required format or evidence checks.'
        : 'The provider reached its output token limit'
    );
    expect(body).toContain('1 previous issue not verified');
    expect(body).toContain('<!-- reviewrouter:review-status:complete -->');
    expect(body).not.toContain('This review is incomplete');
    expect(body).toContain(
      notice === 'output_invalid'
        ? 'The affected findings remain unverified'
        : 'The affected result is incomplete.'
    );
    expect(missingProjection.publishing.lifecycle[0].mutationEligible).toBe(
      false
    );
  }
});

it.each(['removed', 'changed'] as const)(
  'restores frozen accepted sibling B through production projection when sibling A is %s before artifact creation',
  async (change) => {
    const parentUpdatedAt = '2026-10-22T00:00:00.000Z';
    const commentStateHash = 'b'.repeat(64);
    const targets = ['A', 'B'].map((suffix) => ({
      targetId: `target-${suffix}`,
      threadId: `thread-${suffix}`,
      trustedMarker: suffix.toLowerCase().repeat(24),
      title: `Prior failure ${suffix}`,
      message: `The original failure ${suffix} had a distinct cause.`,
      severity: FindingSeverity.Major,
      originalPath: 'src/tax.ts',
      currentPath: 'src/tax.ts',
      parentCommentUpdatedAt: parentUpdatedAt,
      threadCommentCount: 1,
      threadStateHash: commentStateHash,
      disposition: LifecycleTargetDisposition.Active,
      viewerCanResolve: true,
    }));
    const witnesses: TargetWitness[] = targets.map((target) => ({
      targetId: target.targetId,
      threadId: target.threadId,
      fingerprint: target.trustedMarker,
      parentId: `parent-${target.targetId}`,
      parentCreatedAt: parentUpdatedAt,
      parentUpdatedAt,
      parentBodyHash: '1'.repeat(64),
      claimHash: '2'.repeat(64),
      commentStateHash,
      ledgerWatermark: 'ledger-1',
      originalPath: target.originalPath,
      currentPath: target.currentPath,
      originalLine: 1,
      currentLine: 1,
      severity: 'major',
      resolutionHistory: {
        historyCut: '2026-10-21T00:00:00.000Z',
        guardVersion: '1',
        state: 'no_prior_since_creation',
      },
    }));
    const original = createStableReviewWorkPlan({
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      compatibilityKey: 'c'.repeat(64),
      providers: [
        {
          providerName: 'codex/managed',
          providerKind: ReviewExecutionProviderKind.Codex,
          providerVoteIdentityHash:
            authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash,
          required: true,
          attemptBudget: 1,
          retryPolicyVersion: 'discovery-v1',
        },
      ],
      batches: [
        {
          batchId: 'discovery',
          taskKind: ReviewTaskKind.FindingDiscovery,
          required: true,
          paths: ['src/a.ts'],
        },
        {
          batchId: 'frozen-packet-A-B',
          taskKind: ReviewTaskKind.LifecycleRevalidation,
          required: false,
          paths: [],
        },
      ],
      eligiblePaths: ['src/a.ts'],
      uncoveredPaths: [],
      excludedPaths: [],
      maxWorkSlots: 2,
      maxAttemptsPerSlot: 1,
      lifecyclePlan: (assignments) => ({
        version: 1,
        capabilityHash: 'f'.repeat(64),
        descriptorDigest: lifecycleVerificationDescriptorDigest,
        policyDigest: '9'.repeat(64),
        inventoryHash: '8'.repeat(64),
        inventoryCount: 2,
        dispositionCounts: {
          eligible: 2,
          manual: 0,
          unsupported: 0,
          capped: 0,
          unavailable: 0,
          resolved: 0,
        },
        participantRoster: authorizationFacts.providerVoteLanes,
        targets: witnesses,
        assignments: assignments
          .filter(
            (value) =>
              value.workSlot.taskKind === ReviewTaskKind.LifecycleRevalidation
          )
          .map((value) => ({
            workSlotId: value.workSlot.workSlotId,
            packetHash: '7'.repeat(64),
            targetIds: targets.map((target) => target.targetId),
            lifecycleTargetSetHash: lifecycleHash(witnesses),
            liveLifecycleStateHash: 'd'.repeat(64),
          })),
      }),
    });
    const restored: RestoredReviewExecution = {
      executionId: 'existing-execution',
      version: '2',
      streamVersion: '2',
      generation: '1',
      state: RestoredReviewExecutionState.Running,
      authorizationId: 'existing-authorization',
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      planHash: original.planHash,
      workSlots: original.assignments.map(({ workSlot }) => ({
        ...workSlot,
        state: RestoredReviewWorkSlotState.Satisfied,
        activeLeaseId: null,
        acceptedObservationRefId: `accepted-${workSlot.workSlotId}`,
      })),
      persistedPlan: {
        planHash: original.planHash,
        assignmentManifestVersion: 2,
        assignmentManifestHash: original.assignmentManifestHash,
        assignmentManifestCanonicalJson:
          original.assignmentManifestCanonicalJson,
        workSlots: original.assignments.map((value) => value.workSlot),
        artifact: null,
      },
    };
    const config = {
      ...DEFAULT_CONFIG,
      reviewThreadLifecycle: 'report' as const,
    };
    const frozen = restoreProductionLifecycleVerification(
      restored,
      original,
      config
    );
    const inventory = completeLifecycleInventory();
    inventory.loadCurrent.mockResolvedValue({
      ...(await inventory.loadCurrent()),
      lifecycleStateHash: 'changed-aggregate-inventory',
      targets:
        change === 'removed'
          ? [targets[1]]
          : [{ ...targets[0], threadStateHash: 'e'.repeat(64) }, targets[1]],
    });
    const discoverySlot = original.assignments[0].workSlot.workSlotId;
    const verifierSlot = original.assignments[1].workSlot.workSlotId;
    const builder = createProductionReviewProjectionBuilder({
      authorizationFacts,
      pr,
      config,
      protocolLimits,
      assignments: frozen.plan.assignments.map(({ workSlot }) => ({
        ...workSlot,
        filePaths:
          workSlot.taskKind === ReviewTaskKind.FindingDiscovery
            ? ['src/a.ts']
            : [],
      })),
      uncoveredPaths: [],
      uncoveredLifecycleTargetIds: [],
      lifecycleInventory: inventory,
      lifecycleVerification: frozen.lifecycleVerification,
    });
    const result = await builder.build({
      acceptedEvidence: [
        acceptedEvidence(discoverySlot, fullCoverageManifest(discoverySlot)),
        acceptedEvidence(
          verifierSlot,
          createReviewPromptCoverageManifest({
            workSlotId: verifierSlot,
            reviewRevisionHash: authorizationFacts.reviewRevisionHash,
            assignedPaths: [],
            pathCoverage: [],
          }),
          [],
          [],
          targets.map((target) => ({
            targetId: target.targetId,
            fingerprint: target.trustedMarker,
            verdict: 'resolved',
            confidence: 0.99,
            rationale: 'Accepted immutable source proof before restart.',
            evidence: [
              {
                path: 'src/tax.ts',
                startLine: 1,
                endLine: 1,
                reason: `The guarded return eliminates failure ${target.targetId}.`,
              },
            ],
          }))
        ),
      ],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const projection = JSON.parse(result.projectionEnvelopeCanonicalJson);
    const rows = projection.publishing.lifecycle as {
      targetId: string;
      verification: { confirmationState: string; observationIds: string[] };
    }[];
    expect(
      rows.find((row) => row.targetId === 'target-B')?.verification
    ).toMatchObject({
      confirmationState: 'fix_confirmed_thread_open',
      observationIds: [`observation-${verifierSlot}`],
      mutationStatus: 'report_only',
    });
    if (change === 'removed')
      expect(rows.find((row) => row.targetId === 'target-A')).toBeUndefined();
    else
      expect(
        rows.find((row) => row.targetId === 'target-A')?.verification
      ).toMatchObject({
        confirmationState: 'unverified',
        observationIds: [],
      });
    expect(
      rows.filter(
        (row) =>
          row.verification.confirmationState === 'fix_confirmed_thread_open'
      )
    ).toHaveLength(1);
    expect(projection.coverage.state).toBe('complete');
    expect(frozen.plan.planHash).toBe(original.planHash);
    expect(frozen.packetsByWorkSlotId.size).toBe(0);
  }
);

describe('related target production context', () => {
  const contextJson = JSON.stringify({
    version: 1,
    reviewedHeadSha: authorizationFacts.headSha,
    reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    targets: [],
  });
  const hash = createHash('sha256')
    .update('rr.related-target-context.v1\0' + contextJson)
    .digest('hex');
  const evidence = () => {
    const original = acceptedEvidence('first', fullCoverageManifest('first'));
    return {
      ...original,
      relatedTargetContextCanonicalJson: contextJson,
      observation: { ...original.observation, relatedTargetContextHash: hash },
    };
  };
  it('carries verified empty context into the canonical projection ledger', async () => {
    const built = await projectionBuilder([assignment('first', true)]).build({
      acceptedEvidence: [evidence()],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    expect(
      JSON.parse(built.projectionEnvelopeCanonicalJson)
        .relatedTargetSourceLedger
    ).toEqual([]);
  });
  it('preserves the accepted observation index for a different finding', async () => {
    const vote =
      authorizationFacts.providerVoteLanes[0].providerVoteIdentityHash;
    const original = spanEvidence(
      'first',
      ReviewExecutionProviderKind.Ocr,
      vote
    );
    const payload = JSON.parse(original.observation.payloadCanonicalJson);
    payload.normalizedFindings[0].relatedTargetComparisons = [
      { targetId: 'rrt_aaaaaaaaaaaaaaaa', verdict: 'different' },
    ];
    const context = JSON.stringify({
      version: 1,
      reviewedHeadSha: authorizationFacts.headSha,
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      targets: [{ targetId: 'rrt_aaaaaaaaaaaaaaaa' }],
    });
    const observed = {
      ...original,
      relatedTargetContextCanonicalJson: context,
      observation: {
        ...original.observation,
        payloadCanonicalJson: JSON.stringify(payload),
        relatedTargetContextHash: createHash('sha256')
          .update('rr.related-target-context.v1\0' + context)
          .digest('hex'),
      },
    };
    const assigned = {
      ...assignment('first', true),
      providerKind: ReviewExecutionProviderKind.Ocr,
    };
    const result = await projectionBuilder([assigned], {
      pr: collidingPr(),
    }).build({
      acceptedEvidence: [observed],
      exhaustedWorkSlotIds: [],
      reviewRevisionHash: authorizationFacts.reviewRevisionHash,
    });
    const ledger = JSON.parse(
      result.projectionEnvelopeCanonicalJson
    ).relatedTargetSourceLedger;
    expect(ledger).toEqual([
      {
        observationId: 'observation-first',
        findingIndex: 0,
        sourceFindingId:
          'rr:finding:' +
          createHash('sha256')
            .update('observation-first\0' + '0')
            .digest('hex')
            .slice(0, 40),
        status: 'new',
      },
    ]);
  });
  it('fails closed when restored evidence lacks its authenticated context hash', async () => {
    const candidate = evidence();
    await expect(
      projectionBuilder([assignment('first', true)]).build({
        acceptedEvidence: [
          {
            ...candidate,
            observation: {
              ...candidate.observation,
              relatedTargetContextHash: undefined,
            },
          },
        ],
        exhaustedWorkSlotIds: [],
        reviewRevisionHash: authorizationFacts.reviewRevisionHash,
      })
    ).rejects.toThrow('review_related_target_context_identity_mismatch');
  });
});
