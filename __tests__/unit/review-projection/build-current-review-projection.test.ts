import { deriveReviewPresentation } from '../../../src/review-projection/domain/review-presentation';
import { DEFAULT_CONFIG } from '../../../src/config/defaults';
import { LegacyReviewProjectionPolicyAdapter } from '../../../src/review-projection/infrastructure/legacy/legacy-review-projection-policy-adapter';
import {
  BuildCurrentReviewProjection,
  BuildCurrentReviewProjectionCommand,
} from '../../../src/review-projection/application/build-current-review-projection';
import {
  CurrentFindingPolicyPort,
  CurrentLifecycleInventoryPort,
  EvaluateMergeGateQuery,
  MergeGateDecision,
  ProjectedReviewPresentation,
  ProjectLifecycleQuery,
  ProjectReviewPresentationQuery,
  ReviewLifecyclePolicyPort,
  ReviewMergeGatePolicyPort,
  ReviewPresentationPolicyPort,
  SelectCurrentFindingsQuery,
} from '../../../src/review-projection/application/review-projection-ports';
import {
  CheckConclusion,
  CurrentFindingCandidate,
  CurrentLifecycleInventory,
  FindingOccurrenceState,
  FindingPlacementKind,
  FindingSeverity,
  LifecycleProjectionDecision,
  LifecycleResolutionMarkerTrust,
  LifecycleRevalidationVerdict,
  LifecycleTargetDisposition,
  MergeGateConclusion,
  ProjectionCoverageState,
  RevisionFileStatus,
  SelectedCurrentFinding,
} from '../../../src/review-projection/domain/review-projection';
import {
  REVIEW_PROJECTION_ABSOLUTE_LIMITS,
  ReviewProjectionLimitError,
  ReviewProjectionLimits,
} from '../../../src/review-projection/domain/review-projection-limits';

const HEAD = '1'.repeat(40);
const BASE = '0'.repeat(40);
const DEFAULT_MARKER = 'a'.repeat(24);
const SAME_MARKER = 'b'.repeat(24);
const CHANGED_MARKER = 'c'.repeat(24);
const CARRIED_MARKER = 'd'.repeat(24);
const RESOLVED_MARKER = 'e'.repeat(24);
const CURRENT_MARKER = 'f'.repeat(24);
const FINDING_MARKER = '1'.repeat(24);
const ANOTHER_MARKER = '2'.repeat(24);

class MutableInventoryPort implements CurrentLifecycleInventoryPort {
  calls = 0;

  constructor(public inventory: CurrentLifecycleInventory) {}

  async loadCurrent(): Promise<CurrentLifecycleInventory> {
    this.calls += 1;
    return this.inventory;
  }
}

class PassThroughFindingPolicy implements CurrentFindingPolicyPort {
  async selectCurrent(
    query: SelectCurrentFindingsQuery
  ): Promise<readonly SelectedCurrentFinding[]> {
    return query.findings.map((finding) => ({
      ...finding,
      sourceFindingIds: [finding.sourceFindingId],
    }));
  }
}

class RevalidationLifecyclePolicy implements ReviewLifecyclePolicyPort {
  async projectLifecycle(
    query: ProjectLifecycleQuery
  ): Promise<readonly LifecycleProjectionDecision[]> {
    return query.inventory.targets.map((target) => {
      const revalidation = query.revalidations.find(
        (candidate) => candidate.targetId === target.targetId
      );
      return {
        targetId: target.targetId,
        verdict:
          revalidation?.verdict ?? LifecycleRevalidationVerdict.Uncertain,
        reasonCodes: revalidation ? ['provider_revalidated'] : ['missing_vote'],
      };
    });
  }
}

class DeterministicPresentationPolicy implements ReviewPresentationPolicyPort {
  constructor(private readonly summary = 'All Clear') {}

  async projectPresentation(
    query: ProjectReviewPresentationQuery
  ): Promise<ProjectedReviewPresentation> {
    const partial = query.coverage.state === ProjectionCoverageState.Partial;
    const preliminaryFindingCount = query.occurrences.length;
    const preliminaryFindingLabel =
      preliminaryFindingCount === 1 ? 'finding' : 'findings';
    return {
      summaryBody: partial
        ? `## Review incomplete - ${preliminaryFindingCount} preliminary ${preliminaryFindingLabel} preserved ⚠️\n\n${this.summary}`
        : this.summary,
      checkName: 'ReviewRouter',
      checkTitle: partial
        ? 'Review incomplete - partial coverage'
        : 'Review complete',
      checkSummary: partial
        ? `## Review incomplete\n\n${this.summary}`
        : this.summary,
      checkConclusion: CheckConclusion.Success,
      placements: query.occurrences.map((occurrence) => ({
        lineageId: occurrence.lineageId,
        kind:
          occurrence.line !== undefined
            ? FindingPlacementKind.Inline
            : FindingPlacementKind.Summary,
        path: occurrence.filePath,
        ...(occurrence.line !== undefined ? { line: occurrence.line } : {}),
        ...(occurrence.line !== undefined
          ? { body: `${occurrence.title}\n${occurrence.message}` }
          : { reason: 'no line' }),
      })),
    };
  }
}

class DeterministicGatePolicy implements ReviewMergeGatePolicyPort {
  evaluateMergeGate(query: EvaluateMergeGateQuery): MergeGateDecision {
    const blocking = query.occurrences
      .filter(
        (occurrence) =>
          query.failOnSeverity !== undefined &&
          isCurrent(occurrence.state) &&
          severityRank(occurrence.severity) >=
            severityRank(query.failOnSeverity)
      )
      .map((occurrence) => occurrence.lineageId);
    if (blocking.length > 0) {
      return {
        conclusion: MergeGateConclusion.Fail,
        blockingLineageIds: blocking,
        reasonCodes: ['blocking_current_findings'],
      };
    }
    if (
      query.coverage.state === ProjectionCoverageState.Partial ||
      !query.lifecycleInventoryComplete
    ) {
      return {
        conclusion: MergeGateConclusion.Inconclusive,
        blockingLineageIds: [],
        reasonCodes: ['partial_coverage'],
      };
    }
    return {
      conclusion: MergeGateConclusion.Pass,
      blockingLineageIds: [],
      reasonCodes: [],
    };
  }
}

describe('BuildCurrentReviewProjection', () => {
  it('keeps same-marker human discussion visible beside a current finding without changing its severity gate', async () => {
    const inventoryPort = new MutableInventoryPort(
      inventory({
        targets: [
          target({ disposition: LifecycleTargetDisposition.HumanReply }),
        ],
      })
    );
    const useCase = createUseCase(
      inventoryPort,
      testLimits(),
      new LegacyReviewProjectionPolicyAdapter(DEFAULT_CONFIG)
    );
    const result = await useCase.execute(
      command({ currentFindings: [finding({ trustedMarker: DEFAULT_MARKER })] })
    );
    expect(result.envelope.occurrences).toHaveLength(1);
    expect(result.envelope.occurrences[0]).toMatchObject({
      state: FindingOccurrenceState.New,
      severity: FindingSeverity.Major,
      blocking: true,
    });
    expect(result.envelope.mergeGate.conclusion).toBe(MergeGateConclusion.Fail);
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.publishing.summary.body).toContain(
      'Concrete runtime failure'
    );
    expect(result.envelope.publishing.summary.body).toContain(
      'Previous defect'
    );
    expect(result.envelope.publishing.summary.body).toContain(
      'human discussion; no automatic resolution'
    );
    expect(result.envelope.publishing.lifecycle[0]).toMatchObject({
      verdict: LifecycleRevalidationVerdict.Uncertain,
      mutationEligible: false,
    });
  });

  it('does not duplicate historical uncertainty already represented by a lineage occurrence', async () => {
    const inventoryPort = new MutableInventoryPort(
      inventory({ targets: [target()] })
    );
    const useCase = createUseCase(
      inventoryPort,
      testLimits(),
      new LegacyReviewProjectionPolicyAdapter(DEFAULT_CONFIG)
    );
    const result = await useCase.execute(
      command({
        priorLineageHints: [
          hint({ lineageId: DEFAULT_MARKER, trustedMarker: DEFAULT_MARKER }),
        ],
      })
    );
    expect(result.envelope.occurrences).toHaveLength(1);
    expect(result.envelope.occurrences[0].state).toBe(
      FindingOccurrenceState.Uncertain
    );
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.occurrences[0].lineageId).toBe(DEFAULT_MARKER);
    expect(result.envelope.publishing.lifecycle).toEqual([
      expect.objectContaining({
        targetId: 'target-1',
        lineageId: DEFAULT_MARKER,
        verdict: LifecycleRevalidationVerdict.Uncertain,
        mutationEligible: false,
      }),
    ]);
    const body = result.envelope.publishing.summary.body;
    const visible = body.replace(/<details>[\s\S]*?<\/details>/g, '');
    const details = body.match(/<details>[\s\S]*?<\/details>/g) ?? [];
    // One semantic historical issue has a visible action row and one full
    // diagnostic history row. A duplicated target would add rows to both.
    const historicalRow = /^- Previous defect ·/gm;
    expect(visible).toContain('### 1 previous issue not verified');
    expect(visible).not.toContain('needs attention');
    expect(visible.match(historicalRow)).toHaveLength(1);
    expect(details).toHaveLength(1);
    const diagnosticBody = details.join('\n');
    expect(diagnosticBody).toContain('<summary>Review details</summary>');
    expect(diagnosticBody.match(historicalRow)).toHaveLength(1);
    expect(diagnosticBody).toContain('resolution not established');
  });

  it('keeps full coverage publishable while a current Major finding blocks the merge gate', async () => {
    const result = await createUseCase(
      new MutableInventoryPort(inventory())
    ).execute(
      command({
        currentFindings: [finding({ severity: FindingSeverity.Major })],
      })
    );

    expect(result.envelope.coverage.state).toBe(
      ProjectionCoverageState.Complete
    );
    expect(result.findingCount).toBe(1);
    expect(result.envelope.mergeGate.conclusion).toBe(MergeGateConclusion.Fail);
    expect(result.envelope.publishing.inlineReviewChunks).toHaveLength(1);
  });

  it('reloads current lifecycle inventory on every projection build', async () => {
    const inventoryPort = new MutableInventoryPort(inventory());
    const useCase = createUseCase(inventoryPort);

    const first = await useCase.execute(command());
    inventoryPort.inventory = inventory({ lifecycleStateHash: 'state-2' });
    const second = await useCase.execute(command());

    expect(inventoryPort.calls).toBe(2);
    expect(first.projectionHash).not.toBe(second.projectionHash);
    expect(second.envelope.lifecycleStateHash).toBe('state-2');
  });

  it('canonicalizes authoritative observation lineage deterministically', async () => {
    const useCase = createUseCase(new MutableInventoryPort(inventory()));

    const first = await useCase.execute(
      command({
        authoritativeObservationIds: ['observation-z', 'observation-a'],
      })
    );
    const reordered = await useCase.execute(
      command({
        authoritativeObservationIds: ['observation-a', 'observation-z'],
      })
    );
    const different = await useCase.execute(
      command({ authoritativeObservationIds: ['observation-a'] })
    );

    expect(first.envelope.authoritativeObservationIds).toEqual([
      'observation-a',
      'observation-z',
    ]);
    expect(Object.isFrozen(first.envelope.authoritativeObservationIds)).toBe(
      true
    );
    expect(JSON.parse(first.canonicalJson).authoritativeObservationIds).toEqual(
      ['observation-a', 'observation-z']
    );
    expect(first.projectionHash).toBe(reordered.projectionHash);
    expect(first.projectionHash).not.toBe(different.projectionHash);
  });

  it('rejects blank or duplicate authoritative observation identifiers', async () => {
    const useCase = createUseCase(new MutableInventoryPort(inventory()));

    await expect(
      useCase.execute(command({ authoritativeObservationIds: ['  '] }))
    ).rejects.toThrow('authoritative observationId must not be empty');
    await expect(
      useCase.execute(
        command({
          authoritativeObservationIds: ['observation-1', 'observation-1'],
        })
      )
    ).rejects.toThrow('authoritative observationId values must be unique');
  });

  it('bounds authoritative observation identifiers by the domain string limit', async () => {
    const useCase = createUseCase(
      new MutableInventoryPort(inventory()),
      testLimits({ maxStringBytes: 8 })
    );

    await expect(
      useCase.execute(
        command({ authoritativeObservationIds: ['observation-1'] })
      )
    ).rejects.toMatchObject({
      name: 'ReviewProjectionLimitError',
      limitName: 'maxStringBytes',
    } satisfies Partial<ReviewProjectionLimitError>);
  });

  it('rejects inventory loaded for another head', async () => {
    const useCase = createUseCase(
      new MutableInventoryPort(inventory({ loadedForHeadSha: '2'.repeat(40) }))
    );

    await expect(useCase.execute(command())).rejects.toThrow(
      'lifecycle inventory was not loaded for the reviewed head'
    );
  });

  it('rejects a lifecycle target without a lowercase sha256 state witness', async () => {
    const useCase = createUseCase(
      new MutableInventoryPort(
        inventory({ targets: [target({ threadStateHash: 'A'.repeat(64) })] })
      )
    );

    await expect(useCase.execute(command())).rejects.toThrow(
      'lifecycle threadStateHash must be lowercase sha256'
    );
  });

  it.each([
    ['uppercase', 'A'.repeat(24)],
    ['too short', 'a'.repeat(23)],
    ['non-hex', `${'a'.repeat(23)}g`],
  ])(
    'rejects a lifecycle target with an invalid %s marker fingerprint',
    async (_label, trustedMarker) => {
      const useCase = createUseCase(
        new MutableInventoryPort(
          inventory({ targets: [target({ trustedMarker })] })
        )
      );

      await expect(useCase.execute(command())).rejects.toThrow(
        'lifecycle trustedMarker must be a supported lowercase fingerprint'
      );
    }
  );

  it('accepts a canonical revision-aware lifecycle fingerprint', async () => {
    const useCase = createUseCase(
      new MutableInventoryPort(
        inventory({
          targets: [target({ trustedMarker: `rrl_${'a'.repeat(32)}` })],
        })
      )
    );

    await expect(useCase.execute(command())).resolves.toBeDefined();
  });

  it('persists a pending candidate as active until a later closed observation confirms it', async () => {
    const prior = hint({
      lineageId: DEFAULT_MARKER,
      trustedMarker: DEFAULT_MARKER,
    });
    const inv = new MutableInventoryPort(
      inventory({ targets: [target({ viewerCanResolve: true })] })
    );
    const useCase = createUseCase(inv);
    const pending = await useCase.execute(
      command({
        priorLineageHints: [prior],
        lifecycleRevalidations: [
          {
            targetId: 'target-1',
            providerVoteKey: 'provider',
            verdict: LifecycleRevalidationVerdict.Resolved,
          },
        ],
      })
    );
    expect(pending.envelope.occurrences[0].state).toBe(
      FindingOccurrenceState.CarriedUnverified
    );
    expect(pending.envelope.snapshot.lineageHints[0]).toMatchObject({
      lineageId: DEFAULT_MARKER,
      active: true,
      message: prior.message,
    });
    expect(pending.envelope.publishing.lifecycle[0].mutationEligible).toBe(
      true
    );
    const nextHead = '3'.repeat(40);
    inv.inventory = inventory({
      loadedForHeadSha: nextHead,
      targets: [],
      resolvedObservations: [
        {
          lineageId: DEFAULT_MARKER,
          trustedMarker: DEFAULT_MARKER,
          confirmed: true,
        },
      ],
    });
    const confirmed = await useCase.execute(
      command({
        scope: { ...command().scope, reviewedHeadSha: nextHead },
        priorLineageHints: pending.envelope.snapshot.lineageHints,
      })
    );
    expect(confirmed.envelope.occurrences[0].state).toBe(
      FindingOccurrenceState.Resolved
    );
    expect(confirmed.envelope.snapshot.lineageHints[0].active).toBe(false);
    expect(confirmed.envelope.publishing.lifecycle).toHaveLength(0);
  });

  it('classifies new, reconfirmed, changed, carried and resolved occurrences', async () => {
    const newFinding = finding({
      sourceFindingId: 'new',
      normalizedFailureModeHash: 'new-mode',
      title: 'New defect',
      line: 2,
    });
    const reconfirmedFinding = finding({
      sourceFindingId: 'same',
      trustedMarker: SAME_MARKER,
      normalizedFailureModeHash: 'same-mode',
      title: 'Same defect',
      line: 3,
    });
    const changedFinding = finding({
      sourceFindingId: 'changed',
      trustedMarker: CHANGED_MARKER,
      normalizedFailureModeHash: 'changed-mode',
      severity: FindingSeverity.Critical,
      title: 'Changed defect',
      line: 4,
    });
    const inv = inventory({
      targets: [
        target({ targetId: 'carried-target', trustedMarker: CARRIED_MARKER }),
        target({
          targetId: 'resolved-target',
          trustedMarker: RESOLVED_MARKER,
        }),
      ],
    });
    const result = await createUseCase(new MutableInventoryPort(inv)).execute(
      command({
        currentFindings: [newFinding, reconfirmedFinding, changedFinding],
        priorLineageHints: [
          hint({
            lineageId: SAME_MARKER,
            trustedMarker: SAME_MARKER,
            normalizedFailureModeHash: 'same-mode',
            title: 'Same defect',
          }),
          hint({
            lineageId: CHANGED_MARKER,
            trustedMarker: CHANGED_MARKER,
            normalizedFailureModeHash: 'changed-mode',
            title: 'Changed defect',
          }),
          hint({
            lineageId: CARRIED_MARKER,
            trustedMarker: CARRIED_MARKER,
            normalizedFailureModeHash: 'carried-mode',
            title: 'Carried defect',
          }),
          hint({
            lineageId: RESOLVED_MARKER,
            trustedMarker: RESOLVED_MARKER,
            normalizedFailureModeHash: 'resolved-mode',
            title: 'Resolved defect',
          }),
        ],
        lifecycleRevalidations: [
          {
            targetId: 'carried-target',
            providerVoteKey: 'provider-a',
            verdict: LifecycleRevalidationVerdict.StillValid,
          },
          {
            targetId: 'resolved-target',
            providerVoteKey: 'provider-a',
            verdict: LifecycleRevalidationVerdict.Resolved,
          },
        ],
      })
    );

    expect(
      Object.fromEntries(
        result.envelope.occurrences.map((occurrence) => [
          occurrence.title,
          occurrence.state,
        ])
      )
    ).toEqual({
      'New defect': FindingOccurrenceState.New,
      'Changed defect': FindingOccurrenceState.Changed,
      'Same defect': FindingOccurrenceState.Reconfirmed,
      'Carried defect': FindingOccurrenceState.CarriedUnverified,
      'Resolved defect': FindingOccurrenceState.CarriedUnverified,
    });
    expect(
      result.envelope.occurrences.find(
        (occurrence) => occurrence.title === 'Changed defect'
      )?.previousSeverity
    ).toBe(FindingSeverity.Major);
    expect(
      result.envelope.occurrences.find(
        (occurrence) => occurrence.title === 'Carried defect'
      )?.blocking
    ).toBe(false);
  });

  it('never emits All Clear or lifecycle mutations for partial coverage', async () => {
    const inv = inventory({
      complete: false,
      warnings: ['pagination incomplete'],
      targets: [target()],
    });
    const result = await createUseCase(new MutableInventoryPort(inv)).execute(
      command({
        currentFindings: [finding()],
        priorLineageHints: [hint()],
        lifecycleRevalidations: [
          {
            targetId: 'target-1',
            providerVoteKey: 'provider-a',
            verdict: LifecycleRevalidationVerdict.Resolved,
          },
        ],
      })
    );

    expect(result.envelope.coverage.state).toBe(
      ProjectionCoverageState.Partial
    );
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.publishing.summary.body).not.toMatch(/all clear/i);
    expect(result.envelope.publishing.summary.body).toContain(
      'Review incomplete - 1 preliminary finding preserved'
    );
    expect(result.envelope.publishing.summary.body).not.toMatch(
      /^##\s+Review complete(?:d)?\b/im
    );
    expect(result.envelope.publishing.check.title).not.toMatch(/all clear/i);
    expect(result.envelope.publishing.check.title).toBe(
      'Review incomplete - partial coverage'
    );
    expect(result.envelope.publishing.check.summary).not.toMatch(/all clear/i);
    expect(result.envelope.publishing.check.conclusion).toBe(
      CheckConclusion.Neutral
    );
    expect(result.envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(result.envelope.publishing.lifecycle).toEqual([
      expect.objectContaining({
        targetId: 'target-1',
        threadId: 'thread-1',
        markerFingerprint: DEFAULT_MARKER,
        threadStateHash: 'a'.repeat(64),
        mutationEligible: false,
        reasonCodes: expect.arrayContaining(['partial_coverage']),
      }),
    ]);
    expect(result.envelope.publishing.lifecycle[0]).not.toHaveProperty(
      'parentCommentUpdatedAt'
    );
    expect(result.envelope.publishing.lifecycle[0]).not.toHaveProperty(
      'threadCommentCount'
    );
    expect(result.envelope.publishing.lifecycle[0]).not.toHaveProperty(
      'parentOwnedByIntegration'
    );
    expect(result.envelope.publishing.lifecycle[0]).not.toHaveProperty(
      'hasHumanReply'
    );
    expect(result.envelope.publishing.lifecycleObservationVersion).toBe(
      'review_lifecycle_observation.v1'
    );
    expect(result.envelope.snapshot).toEqual({
      occurrenceProvenance: [],
      lineageHints: [],
    });
  });

  it('never emits All Clear when incomplete inventory has zero new findings', async () => {
    const result = await createUseCase(
      new MutableInventoryPort(
        inventory({
          complete: false,
          warnings: ['trusted finding marker conflict'],
        })
      )
    ).execute(command({ currentFindings: [] }));

    expect(result.envelope.coverage.state).toBe(
      ProjectionCoverageState.Partial
    );
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.publishing.summary.body).not.toMatch(/all clear/i);
    expect(result.envelope.publishing.lifecycle).toEqual([]);
  });

  it('sanitizes model-controlled finding marker syntax from V2 inline bodies', async () => {
    const marker = 'b'.repeat(24);
    const presentation = new DeterministicPresentationPolicy();
    const injectingPresentation: ReviewPresentationPolicyPort = {
      async projectPresentation(query) {
        const projected = await presentation.projectPresentation(query);
        return {
          ...projected,
          placements: projected.placements.map((placement) => ({
            ...placement,
            ...(placement.body
              ? {
                  body: `${placement.body}\nreviewrouter:finding:v2:${marker}`,
                }
              : {}),
          })),
        };
      },
    };
    const result = await createUseCase(
      new MutableInventoryPort(inventory()),
      testLimits(),
      injectingPresentation
    ).execute(command({ currentFindings: [finding()] }));
    const inline = result.envelope.publishing.inlineReviewChunks[0].comments[0];

    expect(inline.body).not.toContain('reviewrouter:finding:v2:');
    expect(inline.marker).toBe(`reviewrouter:finding:v2:${inline.lineageId}`);
  });

  it('rejects a partial presentation that claims the review completed', async () => {
    const invalidPresentation: ReviewPresentationPolicyPort = {
      projectPresentation: jest.fn(async () => ({
        summaryBody: '## Review complete with findings ⚠️',
        checkName: 'ReviewRouter',
        checkTitle: 'Review completed with partial coverage',
        checkSummary: '## Review complete with findings ⚠️',
        placements: [],
      })),
    };
    const useCase = createUseCase(
      new MutableInventoryPort(inventory({ complete: false })),
      testLimits(),
      invalidPresentation
    );

    await expect(useCase.execute(command())).rejects.toThrow(
      'partial review presentation must not claim completion'
    );
  });

  it('keeps an exact current finding complete on a same-head rerun without prior hints, while unmatched history remains incomplete', async () => {
    const inventoryPort = new MutableInventoryPort(inventory());
    const useCase = createUseCase(
      inventoryPort,
      testLimits(),
      new LegacyReviewProjectionPolicyAdapter(DEFAULT_CONFIG)
    );
    const current = command({ currentFindings: [finding()] });
    const first = await useCase.execute(current);
    const emittedMarker = first.envelope.occurrences[0].lineageId;
    inventoryPort.inventory = inventory({
      targets: [target({ trustedMarker: emittedMarker })],
    });
    const rerun = await useCase.execute(current);
    expect(rerun.envelope.publishing.lifecycle[0].lineageId).toBeUndefined();
    expect(rerun.envelope.publishing.lifecycle[0].markerFingerprint).toBe(
      emittedMarker
    );
    expect(rerun.envelope.publishing.check.title).toBe('Review completed');
    expect(rerun.envelope.publishing.summary.body).toContain(
      '<!-- reviewrouter:review-status:complete -->'
    );
    expect(rerun.envelope.publishing.summary.allClear).toBe(false);
    inventoryPort.inventory = inventory({
      targets: [target({ trustedMarker: `rrl_${'b'.repeat(32)}` })],
    });
    const unmatched = await useCase.execute(current);
    expect(unmatched.envelope.publishing.check.title).toBe(
      'Review incomplete - unverified previous findings'
    );
    expect(unmatched.envelope.publishing.summary.body).toContain(
      '<!-- reviewrouter:review-status:incomplete -->'
    );
  });

  it('links a matched current finding to a stale lifecycle marker without granting mutation authority', async () => {
    const current = finding({ anchorVerified: false });
    const oldTarget = target({
      title: current.title,
      message: current.message,
    });
    const inventoryPort = new MutableInventoryPort(
      inventory({ targets: [oldTarget] })
    );
    const policy = new LegacyReviewProjectionPolicyAdapter(DEFAULT_CONFIG);
    const dependencies = {
      lifecycleInventory: inventoryPort,
      findingPolicy: new PassThroughFindingPolicy(),
      lifecyclePolicy: policy,
      presentationPolicy: policy,
      mergeGatePolicy: policy,
      limits: testLimits(),
    };
    const result = await new BuildCurrentReviewProjection(dependencies).execute(
      command({ currentFindings: [current] })
    );
    const occurrence = result.envelope.occurrences[0];
    expect(occurrence.lineageId).not.toBe(oldTarget.trustedMarker);
    expect(result.envelope.publishing.lifecycle[0]).toMatchObject({
      markerFingerprint: oldTarget.trustedMarker,
      verdict: LifecycleRevalidationVerdict.StillValid,
      reasonCodes: ['current_finding_present'],
      mutationEligible: false,
    });
    expect(result.envelope.publishing.lifecycle[0]).not.toHaveProperty(
      'lineageId'
    );
    expect(result.envelope.publishing.check.title).toBe('Review completed');
    expect(result.envelope.publishing.summary.body).toContain(
      '<!-- reviewrouter:review-status:complete -->'
    );
    expect(occurrence.placement.kind).toBe(FindingPlacementKind.File);
    expect(result.envelope.mergeGate.conclusion).toBe(MergeGateConclusion.Fail);

    // A stale reason alone, or a link absent from emitted current findings,
    // cannot make unmatched historical state look verified.
    for (const currentSourceFindingIds of [undefined, ['not-selected']]) {
      const unlinked = await new BuildCurrentReviewProjection({
        ...dependencies,
        lifecyclePolicy: {
          projectLifecycle: async () => [
            {
              targetId: oldTarget.targetId,
              verdict: LifecycleRevalidationVerdict.StillValid,
              reasonCodes: ['current_finding_present'],
              currentSourceFindingIds,
            },
          ],
        },
      }).execute(command({ currentFindings: [current] }));
      expect(unlinked.envelope.publishing.check.title).toBe(
        'Review incomplete - unverified previous findings'
      );
    }
  });

  it('does not suppress an inline finding when a raw recurrence link was not assigned a lineage', async () => {
    const oldTarget = target();
    const useCase = new BuildCurrentReviewProjection({
      lifecycleInventory: new MutableInventoryPort(
        inventory({ targets: [oldTarget] })
      ),
      findingPolicy: new PassThroughFindingPolicy(),
      lifecyclePolicy: {
        ...new RevalidationLifecyclePolicy(),
        projectLifecycle: new RevalidationLifecyclePolicy().projectLifecycle,
        linkRecurrences: () => [
          { sourceFindingId: 'finding-1', targetId: oldTarget.targetId },
        ],
      },
      presentationPolicy: new DeterministicPresentationPolicy(),
      mergeGatePolicy: new DeterministicGatePolicy(),
      limits: testLimits(),
    });
    const result = await useCase.execute(
      command({ currentFindings: [finding()] })
    );
    expect(result.envelope.occurrences[0].lineageId).not.toBe(
      oldTarget.trustedMarker
    );
    expect(
      result.envelope.publishing.inlineReviewChunks[0]?.comments
    ).toHaveLength(1);
  });

  it('changes projection when a current human reply or skip changes inventory', async () => {
    const currentFinding = finding({ trustedMarker: CURRENT_MARKER });
    const inventoryPort = new MutableInventoryPort(
      inventory({ targets: [target({ trustedMarker: CURRENT_MARKER })] })
    );
    const useCase = createUseCase(inventoryPort);
    const active = await useCase.execute(
      command({
        currentFindings: [currentFinding],
        priorLineageHints: [
          hint({ lineageId: CURRENT_MARKER, trustedMarker: CURRENT_MARKER }),
        ],
      })
    );
    inventoryPort.inventory = inventory({
      lifecycleStateHash: 'human-reply-state',
      targets: [
        target({
          trustedMarker: CURRENT_MARKER,
          disposition: LifecycleTargetDisposition.HumanReply,
        }),
      ],
    });
    const replied = await useCase.execute(
      command({
        currentFindings: [currentFinding],
        priorLineageHints: [
          hint({ lineageId: CURRENT_MARKER, trustedMarker: CURRENT_MARKER }),
        ],
      })
    );
    inventoryPort.inventory = inventory({
      lifecycleStateHash: 'skip-state',
      commandLedgerWatermark: 'ledger-2',
      targets: [
        target({
          trustedMarker: CURRENT_MARKER,
          disposition: LifecycleTargetDisposition.CommandSuppressed,
        }),
      ],
    });
    const skipped = await useCase.execute(
      command({
        currentFindings: [currentFinding],
        priorLineageHints: [
          hint({ lineageId: CURRENT_MARKER, trustedMarker: CURRENT_MARKER }),
        ],
      })
    );

    expect(
      new Set([
        active.projectionHash,
        replied.projectionHash,
        skipped.projectionHash,
      ]).size
    ).toBe(3);
    expect(skipped.envelope.occurrences[0].state).toBe(
      FindingOccurrenceState.SuppressedByHuman
    );
    expect(skipped.envelope.occurrences[0].blocking).toBe(false);
  });

  it('retains a still-open #252-style target despite an old trusted resolution reply', async () => {
    const prior = hint({
      lineageId: FINDING_MARKER,
      trustedMarker: FINDING_MARKER,
      title: 'Old finding',
    });
    const inv = inventory({
      targets: [
        target({
          targetId: 'target-252',
          trustedMarker: FINDING_MARKER,
          resolutionMarker: {
            schemaVersion: 'reviewrouter-lifecycle-resolution.v1',
            targetId: 'target-252',
            fingerprint: FINDING_MARKER,
            trust: LifecycleResolutionMarkerTrust.Trusted,
          },
        }),
      ],
    });
    const result = await createUseCase(new MutableInventoryPort(inv)).execute(
      command({ priorLineageHints: [prior] })
    );

    expect(result.envelope.occurrences[0].state).toBe(
      FindingOccurrenceState.CarriedUnverified
    );
    expect(result.envelope.publishing.lifecycle[0]).toMatchObject({
      verdict: LifecycleRevalidationVerdict.Resolved,
      mutationEligible: false,
      reasonCodes: expect.arrayContaining(['trusted_resolution_marker']),
    });
  });

  it.each([
    {
      label: 'untrusted author',
      trust: LifecycleResolutionMarkerTrust.Untrusted,
      fingerprint: FINDING_MARKER,
    },
    {
      label: 'mismatched fingerprint',
      trust: LifecycleResolutionMarkerTrust.Trusted,
      fingerprint: ANOTHER_MARKER,
    },
  ])(
    'does not trust a resolution marker from $label',
    async ({ trust, fingerprint }) => {
      const inv = inventory({
        targets: [
          target({
            targetId: 'target-252',
            trustedMarker: FINDING_MARKER,
            resolutionMarker: {
              schemaVersion: 'reviewrouter-lifecycle-resolution.v1',
              targetId: 'target-252',
              fingerprint,
              trust,
            },
          }),
        ],
      });
      const result = await createUseCase(new MutableInventoryPort(inv)).execute(
        command({
          priorLineageHints: [
            hint({ lineageId: FINDING_MARKER, trustedMarker: FINDING_MARKER }),
          ],
        })
      );

      expect(result.envelope.occurrences[0].state).toBe(
        FindingOccurrenceState.Uncertain
      );
    }
  );

  it('chunks inline facts deterministically independent of finding input order', async () => {
    const limits = testLimits({
      maxInlineCommentsPerChunk: 2,
      maxInlineChunks: 2,
    });
    const inventoryPort = new MutableInventoryPort(inventory());
    const useCase = createUseCase(inventoryPort, limits);
    const findings = [
      finding({
        sourceFindingId: 'c',
        normalizedFailureModeHash: 'mode-c',
        filePath: 'src/c.ts',
        line: 3,
      }),
      finding({
        sourceFindingId: 'a',
        normalizedFailureModeHash: 'mode-a',
        filePath: 'src/a.ts',
        line: 1,
      }),
      finding({
        sourceFindingId: 'b',
        normalizedFailureModeHash: 'mode-b',
        filePath: 'src/b.ts',
        line: 2,
      }),
    ];
    const files = findings.map((candidate) => ({
      path: candidate.filePath,
      status: RevisionFileStatus.Modified,
      patch: `@@ -1 +1 @@\n+changed`,
    }));

    const first = await useCase.execute(
      command({ currentFindings: findings, revisionFiles: files })
    );
    const second = await useCase.execute(
      command({
        currentFindings: [...findings].reverse(),
        revisionFiles: files,
      })
    );

    expect(first.projectionHash).toBe(second.projectionHash);
    expect(first.envelope.publishing.inlineReviewChunks).toHaveLength(2);
    expect(
      first.envelope.publishing.inlineReviewChunks.map((chunk) =>
        chunk.comments.map((comment) => comment.path)
      )
    ).toEqual([['src/a.ts', 'src/b.ts'], ['src/c.ts']]);
  });

  it('fails closed when rendered or aggregate output exceeds release limits', async () => {
    const useCase = createUseCase(
      new MutableInventoryPort(inventory()),
      testLimits({ maxSummaryBytes: 8 })
    );

    await expect(useCase.execute(command())).rejects.toMatchObject({
      name: 'ReviewProjectionLimitError',
      limitName: 'maxSummaryBytes',
    } satisfies Partial<ReviewProjectionLimitError>);
  });

  it('returns deeply immutable canonical output', async () => {
    const result = await createUseCase(
      new MutableInventoryPort(inventory())
    ).execute(command({ currentFindings: [finding()] }));

    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.envelope)).toBe(true);
    expect(Object.isFrozen(result.envelope.occurrences)).toBe(true);
    expect(result.byteCount).toBe(
      Buffer.byteLength(result.canonicalJson, 'utf8')
    );
  });
});

function createUseCase(
  lifecycleInventory: CurrentLifecycleInventoryPort,
  limits: ReviewProjectionLimits = testLimits(),
  presentationPolicy: ReviewPresentationPolicyPort = new DeterministicPresentationPolicy()
): BuildCurrentReviewProjection {
  return new BuildCurrentReviewProjection({
    lifecycleInventory,
    findingPolicy: new PassThroughFindingPolicy(),
    lifecyclePolicy: new RevalidationLifecyclePolicy(),
    presentationPolicy,
    mergeGatePolicy: new DeterministicGatePolicy(),
    limits,
  });
}

function command(
  overrides: Partial<BuildCurrentReviewProjectionCommand> = {}
): BuildCurrentReviewProjectionCommand {
  return {
    projectionPolicyVersion: 'projection-policy.v1',
    authoritativeObservationIds: ['observation-1'],
    scope: {
      scmRepositoryIdentityId: 'repo-1',
      pullRequestNumber: 252,
      baseSha: BASE,
      reviewedHeadSha: HEAD,
      reviewRevisionHash: 'revision-1',
    },
    presentation: {
      title: 'Large review',
      author: 'author',
      additions: 100,
      deletions: 10,
    },
    providerExecution: {
      plannedProviders: 1,
      succeededProviders: 1,
    },
    currentFindings: [],
    priorLineageHints: [],
    lifecycleRevalidations: [],
    coverage: {
      state: ProjectionCoverageState.Complete,
      mode: 'full',
      totalFiles: 1,
      reviewedFiles: 1,
      unreviewedFiles: 0,
      limitations: [],
    },
    revisionFiles: [
      {
        path: 'src/service.ts',
        status: RevisionFileStatus.Modified,
        patch: '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();',
      },
    ],
    diff: 'diff --git a/src/service.ts b/src/service.ts\n@@ -1 +1,2 @@\n const safe = true;\n+dangerous();',
    failOnSeverity: FindingSeverity.Major,
    ...overrides,
  };
}

function finding(
  overrides: Partial<CurrentFindingCandidate> = {}
): CurrentFindingCandidate {
  return {
    sourceFindingId: 'finding-1',
    category: 'correctness',
    normalizedFailureModeHash: 'failure-mode-1',
    severity: FindingSeverity.Major,
    title: 'Concrete runtime failure',
    message: 'The changed call throws for valid input.',
    filePath: 'src/service.ts',
    line: 2,
    providerIds: ['codex'],
    providerVoteKeys: ['codex/account-1'],
    observationIds: ['observation-1'],
    ...overrides,
  };
}

function hint(overrides: Record<string, unknown> = {}) {
  return {
    lineageId: 'lineage-1',
    category: 'correctness',
    normalizedFailureModeHash: 'failure-mode-1',
    severity: FindingSeverity.Major,
    title: 'Previous defect',
    message: 'Previous message',
    filePath: 'src/service.ts',
    line: 2,
    firstSeenHeadSha: 'a'.repeat(40),
    lastSeenHeadSha: 'b'.repeat(40),
    active: true,
    ...overrides,
  };
}

function inventory(
  overrides: Partial<CurrentLifecycleInventory> = {}
): CurrentLifecycleInventory {
  return {
    inventoryVersion: 'review_lifecycle_inventory.v1',
    loadedForHeadSha: HEAD,
    lifecycleStateHash: 'state-1',
    commandLedgerWatermark: 'ledger-1',
    complete: true,
    warnings: [],
    targets: [],
    ...overrides,
  };
}

function target(
  overrides: Partial<CurrentLifecycleInventory['targets'][number]> = {}
): CurrentLifecycleInventory['targets'][number] {
  return {
    targetId: 'target-1',
    threadId: 'thread-1',
    trustedMarker: DEFAULT_MARKER,
    title: 'Previous defect',
    message: 'Previous message',
    severity: FindingSeverity.Major,
    originalPath: 'src/service.ts',
    currentPath: 'src/service.ts',
    originalLine: 2,
    currentLine: 2,
    parentCommentUpdatedAt: '2026-07-22T00:00:00.000Z',
    threadCommentCount: 1,
    threadStateHash: 'a'.repeat(64),
    disposition: LifecycleTargetDisposition.Active,
    viewerCanResolve: false,
    ...overrides,
  };
}

function testLimits(
  overrides: Partial<ReviewProjectionLimits> = {}
): ReviewProjectionLimits {
  return {
    ...REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    maxProjectionBytes: 500_000,
    maxFindings: 100,
    maxLineageHints: 100,
    maxLifecycleTargets: 100,
    maxInlineComments: 100,
    maxInlineCommentsPerChunk: 25,
    maxInlineChunks: 4,
    ...overrides,
  };
}

function isCurrent(state: FindingOccurrenceState): boolean {
  return (
    state === FindingOccurrenceState.New ||
    state === FindingOccurrenceState.Reconfirmed ||
    state === FindingOccurrenceState.Changed
  );
}

function severityRank(severity: FindingSeverity): number {
  return {
    [FindingSeverity.Critical]: 3,
    [FindingSeverity.Major]: 2,
    [FindingSeverity.Minor]: 1,
  }[severity];
}

describe('repeated review of open threads', () => {
  const lineage = (digit: string) => `rrl_${digit.repeat(32)}`;
  const build = (lifecycle: CurrentLifecycleInventory) => {
    const policy = new LegacyReviewProjectionPolicyAdapter({
      ...DEFAULT_CONFIG,
      inlineMinAgreement: 1,
    });
    return new BuildCurrentReviewProjection({
      lifecycleInventory: new MutableInventoryPort(lifecycle),
      findingPolicy: policy,
      lifecyclePolicy: policy,
      presentationPolicy: policy,
      mergeGatePolicy: policy,
      limits: testLimits(),
    });
  };
  // Wording taken from two consecutive reviews of the same merge request.
  const wrongItem = {
    title:
      'Function named first returns items[1] (the second element) instead of items[0] (the first element). This is an off-by-one error that contradicts the function name and expected behavior.',
    message:
      'Function named `first` returns `items[1]` (the second element) instead of `items[0]` (the first element). This is an off-by-one error that contradicts the function name and expected behavior.',
  };
  const guard = {
    severity: FindingSeverity.Minor,
    title:
      'No null/undefined check on the items parameter. Calling first(null) or first(undefined) will throw a TypeError.',
    message:
      'No null/undefined check on the `items` parameter. Calling `first(null)` or `first(undefined)` will throw a TypeError.',
  };
  const threads = [
    target({
      targetId: 'target-item',
      threadId: 'thread-item',
      trustedMarker: lineage('1'),
      ...wrongItem,
    }),
    target({
      targetId: 'target-guard',
      threadId: 'thread-guard',
      trustedMarker: lineage('2'),
      ...guard,
    }),
  ];
  const input = command({
    currentFindings: [
      finding({
        normalizedFailureModeHash: 'reworded-failure',
        category: 'bug',
        providerIds: ['ocr'],
        title:
          'Function named first returns items[1], which is the second element, not the first. Should be items[0]. Also no null/empty guard on items - calling with undefined or empty array will throw or return undefined silently.',
        message:
          'Function named `first` returns `items[1]`, which is the second element, not the first. Should be `items[0]`. Also no null/empty guard on `items` - calling with undefined or empty array will throw or return undefined silently.',
      }),
    ],
    priorLineageHints: [
      hint({
        lineageId: lineage('1'),
        trustedMarker: lineage('1'),
        normalizedFailureModeHash: 'item-failure',
        ...wrongItem,
      }),
      hint({
        lineageId: lineage('2'),
        trustedMarker: lineage('2'),
        normalizedFailureModeHash: 'guard-failure',
        ...guard,
      }),
    ],
  });

  const invoice =
    'The newly added total calculation adds the quantity to the unit price, so it returns incorrect invoice totals (for example, 500 cents × 2 yields 502 rather than 1000). Multiply the unit price by the validated quantity instead.';
  const repeatedInvoice =
    'The newly added total calculation adds the quantity to the unit price, so ordinary invoices are incorrect (for example, 500 cents × 2 returns 502 instead of 1000). Compute the unit price multiplied by the quantity.';
  const invoiceLocation = { filePath: 'invoice.py', line: 5, category: 'bug' };
  const previousInvoice = hint({
    ...invoiceLocation,
    lineageId: lineage('3'),
    trustedMarker: lineage('3'),
    title: invoice,
    message: invoice,
  });
  const previousThread = target({
    trustedMarker: lineage('3'),
    originalPath: 'invoice.py',
    currentPath: 'invoice.py',
    originalLine: 5,
    currentLine: undefined,
    title: invoice,
    message: invoice,
  });
  const reviewInvoice = (
    message: string,
    targets = [previousThread],
    suggestion?: string,
    failureModeHash = 'new-wording'
  ) => {
    const priorLineageHints = [previousInvoice];
    return build(inventory({ targets })).execute(
      command({
        currentFindings: [
          finding({
            ...invoiceLocation,
            title: message,
            message,
            ...(suggestion ? { suggestion } : {}),
            anchorVerified: true,
            startLine: 5,
            endLine: 5,
            providerIds: ['ocr'],
            normalizedFailureModeHash: failureModeHash,
          }),
        ],
        priorLineageHints,
        comparisonBaseline: {
          schemaVersion: 'comparison_baseline.v1',
          sourceReviewedHeadSha: 'b'.repeat(40),
          sourceReviewRevisionHash: 'a'.repeat(64),
          sourceExecutionGeneration: '1',
          snapshotVersion: 4,
          projectionPolicyVersion:
            'review-projection-policy.v7-lifecycle-verification',
          projectionEnvelopeVersion: 'review_projection.v1',
          priorLineageHints,
          appliedResolutions: [],
        },
        lifecycleVerification: {
          plannedProviderVoteKeys: ['ocr/account'],
          observations: [],
          mode: 'report',
        },
        revisionFiles: [
          {
            path: 'invoice.py',
            status: RevisionFileStatus.Modified,
            patch:
              '@@ -4 +4,2 @@\n     validate(quantity)\n+    return unit_price_cents + quantity',
          },
        ],
      })
    );
  };

  it('keeps the invoice lineage when GitLab retains the discussion position on the previous head', async () => {
    const { envelope } = await reviewInvoice(invoice);
    expect(envelope.occurrences).toMatchObject([
      { lineageId: lineage('3'), state: FindingOccurrenceState.Reconfirmed },
    ]);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    expect(envelope.publishing.summary.body).toContain(
      '0 new · 0 resolved · 1 confirmed open'
    );
    expect(envelope.publishing.summary.body).not.toContain(
      'resolution not established'
    );
    expect(envelope.publishing.summary.body).not.toContain(
      'previous issue not verified'
    );
    expect(envelope.publishing.lifecycle[0]).toMatchObject({
      mutationEligible: false,
      verdict: LifecycleRevalidationVerdict.Uncertain,
    });
  });

  it('publishes a reworded claim when the prior discussion position is stale', async () => {
    const { envelope } = await reviewInvoice(repeatedInvoice);
    expect(envelope.occurrences).toHaveLength(2);
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it('does not reuse a stale discussion after a human reply', async () => {
    const { envelope } = await reviewInvoice(invoice, [
      { ...previousThread, disposition: LifecycleTargetDisposition.HumanReply },
    ]);
    expect(envelope.occurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: FindingOccurrenceState.New }),
        expect.objectContaining({
          lineageId: lineage('3'),
          state: FindingOccurrenceState.Uncertain,
        }),
      ])
    );
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it.each(['new-wording', previousInvoice.normalizedFailureModeHash])(
    'retains a suggestion on a stale thread with failure-mode hash %s',
    async (failureModeHash) => {
      const { envelope } = await reviewInvoice(
        invoice,
        [previousThread],
        'return unit_price_cents * quantity',
        failureModeHash
      );
      expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(
        1
      );
      expect(
        envelope.publishing.inlineReviewChunks[0]?.comments[0].body
      ).toContain('return unit_price_cents * quantity');
    }
  );

  it.each([
    [LifecycleTargetDisposition.Active, FindingOccurrenceState.Reconfirmed],
    [
      LifecycleTargetDisposition.CommandSuppressed,
      FindingOccurrenceState.SuppressedByHuman,
    ],
  ])(
    'preserves anchored %s behavior with a suggestion',
    async (disposition, state) => {
      const { envelope } = await reviewInvoice(
        invoice,
        [{ ...previousThread, currentLine: 5, disposition }],
        'return unit_price_cents * quantity',
        previousInvoice.normalizedFailureModeHash
      );
      expect(envelope.occurrences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ lineageId: lineage('3'), state }),
        ])
      );
      expect(envelope.publishing.inlineReviewChunks).toEqual([]);
    }
  );

  it.each([
    [
      'Use x < 10 in the validation check to prevent overflow.',
      'Use x > 10 in the validation check to prevent overflow.',
    ],
    [
      'Check the permission before execution.\n\n```ts\nallow()\n```',
      'Check the permission before execution.\n\n```ts\ndeny()\n```',
    ],
    [
      'The request bypasses this authorization guard.\n\n**Suggestion:** Call allow().',
      'The request bypasses this authorization guard.\n\n**Suggestion:** Call deny().',
    ],
  ])(
    'keeps changed operators, code, and suggestions distinct',
    (prior, current) => {
      expect(repeatsHistoricalClaim(prior, current)).toBe(false);
      expect(repeatsHistoricalClaim(prior, prior)).toBe(true);
    }
  );

  it('keeps distinct authorization claims with different roles as new findings', async () => {
    const prior =
      'The authorization check permits users to delete any project when their role is viewer. Require the admin role before deleting a project.';
    const current =
      'The authorization check permits users to delete any project when their role is editor. Require the owner role before deleting a project.';
    const priorLineageHints = [
      hint({
        ...invoiceLocation,
        lineageId: lineage('3'),
        trustedMarker: lineage('3'),
        title: prior,
        message: prior,
      }),
    ];
    const { envelope } = await build(
      inventory({
        targets: [{ ...previousThread, title: prior, message: prior }],
      })
    ).execute(
      command({
        currentFindings: [
          finding({
            ...invoiceLocation,
            title: current,
            message: current,
            anchorVerified: true,
            startLine: 5,
            endLine: 5,
            providerIds: ['ocr'],
            normalizedFailureModeHash: 'different-roles',
          }),
        ],
        priorLineageHints,
        revisionFiles: [
          {
            path: 'invoice.py',
            status: RevisionFileStatus.Modified,
            patch:
              '@@ -4 +4,2 @@\n context\n+    return unit_price_cents + quantity',
          },
        ],
      })
    );
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it('does not hide a current finding when more than one discussion claims the marker', async () => {
    const { envelope } = await reviewInvoice(invoice, [
      previousThread,
      { ...previousThread, targetId: 'target-2', threadId: 'thread-2' },
    ]);
    expect(envelope.occurrences).toHaveLength(2);
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it('does not suppress an inline finding when two anchored threads claim its marker', async () => {
    const anchored = { ...previousThread, currentLine: 5 };
    const { envelope } = await reviewInvoice(invoice, [
      anchored,
      { ...anchored, targetId: 'target-2', threadId: 'thread-2' },
    ]);
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it.each([
    repeatedInvoice.replace('are incorrect', 'are not incorrect'),
    'The newly added total calculation adds the quantity to the unit price, so ordinary invoices allow fractional cents. Validate the quantity before computing the total.',
  ])(
    'rejects a conflicting claim or a shared introduction: %s',
    async (text) => {
      const { envelope } = await reviewInvoice(text);
      expect(envelope.occurrences).toHaveLength(2);
      expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(
        1
      );
    }
  );

  it('keeps a distinct quantity validation defect on the very same invoice line', async () => {
    const { envelope } = await reviewInvoice(
      'The newly added total calculation accepts fractional quantities, so invoice totals can contain fractional cents. Reject non-integer quantities before using the unit price.'
    );
    expect(envelope.occurrences).toHaveLength(2);
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });

  it('keeps a reworded finding on its open thread instead of publishing it again', async () => {
    const { envelope } = await build(inventory({ targets: threads })).execute(
      input
    );
    expect(
      envelope.occurrences.map(({ lineageId, state }) => [lineageId, state])
    ).toEqual([
      [lineage('1'), FindingOccurrenceState.Reconfirmed],
      // The finding mentions this one too, so it stays open as it was.
      [lineage('2'), FindingOccurrenceState.CarriedUnverified],
    ]);
    expect(envelope.publishing.inlineReviewChunks).toEqual([]);
  });

  it('publishes the finding when its thread no longer has a line in the diff', async () => {
    const { envelope } = await build(
      inventory({
        targets: threads.map(({ currentLine: _line, ...thread }) => thread),
      })
    ).execute(input);
    expect(envelope.publishing.inlineReviewChunks[0]?.comments).toHaveLength(1);
  });
});

describe('accepted companion confirmations', () => {
  const companion = (
    targets: readonly ReturnType<typeof target>[],
    verdicts: readonly LifecycleRevalidationVerdict[],
    mode: 'report' | 'resolve' = 'resolve'
  ) => ({
    plannedProviderVoteKeys: ['verifier/account'],
    mode,
    observations: targets.map((item, index) => ({
      targetId: item.targetId,
      threadId: item.threadId,
      fingerprint: item.trustedMarker,
      threadStateHash: item.threadStateHash,
      parentCommentUpdatedAt: item.parentCommentUpdatedAt,
      reviewedHeadSha: HEAD,
      providerVoteKey: 'verifier/account',
      observationId: 'observation-1',
      verdict: verdicts[index],
      confidence: 0.99,
      reasonCodes: ['accepted_verification'],
    })),
  });
  const build = (
    targets: readonly ReturnType<typeof target>[],
    findingPolicy?: CurrentFindingPolicyPort
  ) => {
    const policy = new LegacyReviewProjectionPolicyAdapter({
      ...DEFAULT_CONFIG,
      reviewThreadLifecycle: 'resolve',
    });
    return new BuildCurrentReviewProjection({
      lifecycleInventory: new MutableInventoryPort(inventory({ targets })),
      findingPolicy: findingPolicy ?? policy,
      lifecyclePolicy: policy,
      presentationPolicy: policy,
      mergeGatePolicy: policy,
      limits: testLimits(),
    });
  };

  it.each([false, true])(
    'keeps human-dismissed targets complete without prior hints (verification %s)',
    async (verificationEnabled) => {
      const dismissed = target({
        disposition: LifecycleTargetDisposition.CommandSuppressed,
        viewerCanResolve: true,
      });
      const result = await build([dismissed]).execute(
        command({
          ...(verificationEnabled
            ? {
                lifecycleVerification: companion(
                  [dismissed],
                  [LifecycleRevalidationVerdict.Resolved]
                ),
              }
            : {}),
        })
      );

      expect(result.envelope.occurrences).toEqual([]);
      expect(result.envelope.publishing.lifecycle).toEqual([
        expect.objectContaining({
          targetId: dismissed.targetId,
          verdict: 'suppressed_by_human',
          mutationEligible: false,
        }),
      ]);
      expect(
        result.envelope.publishing.lifecycle[0].verification
      ).toBeUndefined();
      expect(result.envelope.publishing.summary.allClear).toBe(true);
      expect(result.envelope.publishing.check.title).not.toContain(
        'incomplete'
      );
      if (verificationEnabled)
        expect(result.envelope.publishing.summary.body).not.toMatch(
          /\*\*Verification:\*\*[^\n]*\b0 /
        );
    }
  );

  it('retains unrelated unverified targets beside a human-dismissed target', async () => {
    const dismissed = target({
      disposition: LifecycleTargetDisposition.CommandSuppressed,
      viewerCanResolve: true,
    });
    const unknown = target({
      targetId: 'target-unknown',
      threadId: 'thread-unknown',
      trustedMarker: 'b'.repeat(24),
    });
    const result = await build([dismissed, unknown]).execute(
      command({
        lifecycleVerification: companion([], []),
      })
    );

    expect(
      result.envelope.publishing.lifecycle[0].verification
    ).toBeUndefined();
    expect(result.envelope.publishing.lifecycle[1].verification).toMatchObject({
      targetId: unknown.targetId,
      confirmationState: 'unverified',
    });
    expect(result.envelope.publishing.summary.body).toContain(
      '1 previous issue not verified'
    );
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.publishing.check.title).toContain('incomplete');
    expect(
      result.envelope.publishing.lifecycle.some((fact) => fact.mutationEligible)
    ).toBe(false);
  });

  it('fails for an outside-diff confirmed major with no baseline or occurrence', async () => {
    const old = target({
      originalPath: 'src/old.ts',
      currentPath: 'src/old.ts',
    });
    const result = await build([old]).execute(
      command({
        lifecycleVerification: companion(
          [old],
          [LifecycleRevalidationVerdict.StillValid]
        ),
      })
    );
    expect(result.envelope.occurrences).toEqual([]);
    expect(result.envelope.mergeGate).toMatchObject({
      conclusion: MergeGateConclusion.Fail,
      blockingLineageIds: [],
      blockingConfirmedLifecycleTargetIds: [old.targetId],
    });
    expect(result.envelope.publishing.lifecycle[0].verification).toMatchObject({
      confirmationState: 'confirmed_open',
      severity: FindingSeverity.Major,
    });
    expect(result.envelope.publishing.summary.allClear).toBe(false);
    expect(result.envelope.publishing.summary.body).toContain(
      'confirmed still valid'
    );
  });

  it('keeps two verified fixes positive in report mode and partial discovery, without native closed counts', async () => {
    const targets = [
      target({
        targetId: 'tax-a',
        threadId: 'thread-a',
        trustedMarker: 'a'.repeat(24),
        viewerCanResolve: true,
      }),
      target({
        targetId: 'tax-b',
        threadId: 'thread-b',
        trustedMarker: 'b'.repeat(24),
        viewerCanResolve: true,
      }),
      target({
        targetId: 'tax-open',
        threadId: 'thread-open',
        trustedMarker: 'c'.repeat(24),
      }),
      target({
        targetId: 'tax-unknown',
        threadId: 'thread-unknown',
        trustedMarker: 'd'.repeat(24),
      }),
    ];
    const verdicts = [
      LifecycleRevalidationVerdict.Resolved,
      LifecycleRevalidationVerdict.Resolved,
      LifecycleRevalidationVerdict.StillValid,
      LifecycleRevalidationVerdict.Uncertain,
    ];
    for (const mode of ['report', 'resolve'] as const) {
      const request = command({
        lifecycleVerification: companion(targets, verdicts, mode),
        currentFindings: [
          finding({
            severity: FindingSeverity.Minor,
            title: 'Negative rounding drops a cent',
            message: 'Math.round returns negative zero for negative amounts.',
            filePath: 'src/service.ts',
          }),
        ],
      });
      const result = await build(
        targets,
        new PassThroughFindingPolicy()
      ).execute(request);
      expect(
        result.envelope.publishing.lifecycle.map(
          (fact) => fact.verification?.confirmationState
        )
      ).toEqual([
        'fix_confirmed_thread_open',
        'fix_confirmed_thread_open',
        'confirmed_open',
        'unverified',
      ]);
      expect(
        result.envelope.publishing.lifecycle.filter(
          (fact) => fact.mutationEligible
        )
      ).toHaveLength(mode === 'resolve' ? 2 : 0);
      expect(result.envelope.publishing.summary.body).toContain(
        '2 fixes verified'
      );
      expect(result.envelope.publishing.summary.occurrenceCounts.resolved).toBe(
        0
      );
      const partial = await build(
        targets,
        new PassThroughFindingPolicy()
      ).execute({
        ...request,
        coverage: {
          ...request.coverage,
          state: ProjectionCoverageState.Partial,
        },
      });
      expect(
        partial.envelope.publishing.lifecycle.every(
          (fact) => !fact.mutationEligible
        )
      ).toBe(true);
      expect(
        partial.envelope.publishing.lifecycle[0].verification?.mutationStatus
      ).toBe('blocked_partial_review');
      expect(partial.envelope.publishing.summary.body).toContain(
        '2 fixes verified'
      );
      expect(partial.envelope.publishing.summary.allClear).toBe(false);
    }
  });

  it('vetoes a matching raw recurrence hidden by presentation selection', async () => {
    const old = target({
      title: 'Tax amount overflows',
      message: 'Tax amount overflows for large valid input.',
      viewerCanResolve: true,
    });
    const hidden = finding({ title: old.title, message: old.message });
    const result = await build([old], {
      selectCurrent: async () => [],
    }).execute(
      command({
        currentFindings: [hidden],
        lifecycleVerification: companion(
          [old],
          [LifecycleRevalidationVerdict.Resolved]
        ),
      })
    );
    expect(result.envelope.occurrences).toEqual([]);
    expect(result.envelope.publishing.lifecycle[0].mutationEligible).toBe(
      false
    );
    expect(
      result.envelope.publishing.lifecycle[0].verification?.reasonCodes
    ).toContain('current_finding_present');
    expect(result.envelope.publishing.summary.allClear).toBe(false);
  });

  it('replaces a known carried contribution and deduplicates a matching current occurrence', async () => {
    const old = target({
      title: 'Tax amount overflows',
      message: 'Tax amount overflows for large valid input.',
      viewerCanResolve: true,
    });
    for (const currentFindings of [
      [],
      [finding({ title: old.title, message: old.message })],
    ]) {
      const request = command({
        priorLineageHints: [
          hint({
            lineageId: old.trustedMarker,
            trustedMarker: old.trustedMarker,
          }),
        ],
        currentFindings,
        lifecycleVerification: companion(
          [old],
          [LifecycleRevalidationVerdict.StillValid]
        ),
      });
      const result = await build([old], new PassThroughFindingPolicy()).execute(
        request
      );
      expect(result.envelope.occurrences).toHaveLength(1);
      const presentation = deriveReviewPresentation({
        reviewedHeadSha: HEAD,
        coverage: request.coverage,
        incomplete: false,
        occurrences: result.envelope.occurrences,
        lifecycleVerificationFacts: result.envelope.publishing.lifecycle.map(
          (fact) => fact.verification!
        ),
      });
      expect(presentation.severity.major).toBe(1);
      expect(presentation.verification).toEqual({
        confirmedOpen: 1,
        fixesVerified: 0,
        unverified: 0,
      });
      expect(result.envelope.publishing.summary.body).toContain(
        '**Verification:** 1 previous issue still open'
      );
      expect(result.envelope.publishing.summary.body).not.toContain(
        'not verified'
      );
    }
  });

  it('replaces one real carried lineage only once when two native targets share it', async () => {
    const first = target({ viewerCanResolve: true });
    const second = target({
      ...first,
      targetId: 'target-second',
      threadId: 'thread-second',
    });
    const targets = [first, second];
    const request = command({
      priorLineageHints: [
        hint({
          lineageId: first.trustedMarker,
          trustedMarker: first.trustedMarker,
        }),
      ],
      lifecycleVerification: companion(targets, [
        LifecycleRevalidationVerdict.StillValid,
        LifecycleRevalidationVerdict.StillValid,
      ]),
    });
    const result = await build(targets).execute(request);
    expect(result.envelope.occurrences).toHaveLength(1);
    const presentation = deriveReviewPresentation({
      reviewedHeadSha: HEAD,
      coverage: request.coverage,
      incomplete: false,
      occurrences: result.envelope.occurrences,
      lifecycleVerificationFacts: result.envelope.publishing.lifecycle.map(
        (fact) => fact.verification!
      ),
    });
    expect(presentation.severity.major).toBe(1);
    expect(presentation.verification).toEqual({
      confirmedOpen: 1,
      fixesVerified: 0,
      unverified: 0,
    });
  });

  it('does not shrink the planned roster or count repeated responses as quorum', async () => {
    const old = target({ viewerCanResolve: true });
    const context = companion([old], [LifecycleRevalidationVerdict.Resolved]);
    for (const broken of [
      {
        ...context,
        plannedProviderVoteKeys: ['verifier/account', 'missing/account'],
      },
      {
        ...context,
        observations: [...context.observations, ...context.observations],
      },
    ]) {
      const result = await build([old]).execute(
        command({ lifecycleVerification: broken })
      );
      expect(
        result.envelope.publishing.lifecycle[0].verification?.confirmationState
      ).toBe('unverified');
      expect(result.envelope.publishing.lifecycle[0].mutationEligible).toBe(
        false
      );
    }
  });
});
import { repeatsHistoricalClaim } from '../../../src/github/comment-fingerprint';
