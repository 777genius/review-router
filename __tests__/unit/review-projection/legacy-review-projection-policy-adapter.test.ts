import { Deduplicator } from '../../../src/analysis/deduplicator';
import { BuildCurrentReviewProjection } from '../../../src/review-projection/application/build-current-review-projection';
import { DEFAULT_CONFIG } from '../../../src/config/defaults';
import {
  FindingOccurrence,
  FindingOccurrenceState,
  FindingPlacementKind,
  FindingSeverity,
  ProjectionCoverageState,
  RevisionFileStatus,
} from '../../../src/review-projection/domain/review-projection';
import { REVIEW_PROJECTION_ABSOLUTE_LIMITS } from '../../../src/review-projection/domain/review-projection-limits';
import { LegacyReviewProjectionPolicyAdapter } from '../../../src/review-projection/infrastructure/legacy/legacy-review-projection-policy-adapter';

describe('LegacyReviewProjectionPolicyAdapter', () => {
  const adapter = new LegacyReviewProjectionPolicyAdapter({
    ...DEFAULT_CONFIG,
    inlineMaxComments: 20,
    inlineMinSeverity: 'minor',
    inlineMinAgreement: 1,
  });

  it.each([
    { providerIds: ['codex'], category: 'bug' },
    { providerIds: ['ocr'], category: 'maintainability' },
    { providerIds: ['ocr'], category: 'bug', line: -1 },
    {
      providerIds: ['ocr'],
      category: 'bug',
      title: 'Unused parameter',
      message:
        'Unused parameter. The CI workflow now fails under strict configuration.',
    },
    {
      providerIds: ['ocr'],
      category: 'bug',
      title: 'Unused parameter',
      message:
        'Unused parameter will fail lint checks in the strict configuration.',
    },
    {
      providerIds: ['ocr'],
      category: 'bug',
      message: 'Consider using const instead of let for this variable.',
    },
  ])(
    'retains legacy exclusions outside the producer bug language exception: %j',
    async (overrides) => {
      const selected = await adapter.selectCurrent({
        findings: [
          candidate({
            title: 'Canonicalize the identifier',
            message: 'Add a mixed-case UUID test as well.',
            ...overrides,
          }),
        ],
        revisionFiles: [revisionFile()],
        diff: diff(),
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      });
      expect(selected).toEqual([]);
    }
  );

  it.each([
    [
      { providerIds: ['ocr'], category: 'bug' },
      { providerIds: ['codex'], category: 'bug' },
    ],
    [
      { providerIds: ['ocr'], category: 'maintainability' },
      { providerIds: ['codex'], category: 'bug' },
    ],
  ])(
    'does not inherit producer bug classification across mixed contributors: %j',
    async (first, second) => {
      const selected = await adapter.selectCurrent({
        findings: [first, second].map((overrides, index) =>
          candidate({
            sourceFindingId: `source-${index}`,
            title: 'Canonicalize the identifier',
            message: 'Add a mixed-case UUID test as well.',
            ...overrides,
          })
        ),
        revisionFiles: [revisionFile()],
        diff: diff(),
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      });
      expect(selected).toEqual([]);
    }
  );

  it('reuses filtering and consensus while preserving projection provenance', async () => {
    const selected = await adapter.selectCurrent({
      findings: [
        candidate({ sourceFindingId: 'a', providerIds: ['codex'] }),
        candidate({
          sourceFindingId: 'b',
          providerIds: ['claude'],
          providerVoteKeys: ['claude/account-2'],
          observationIds: ['observation-2'],
        }),
      ],
      revisionFiles: [revisionFile()],
      diff: diff(),
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });

    expect(selected).toHaveLength(1);
    expect(selected[0].sourceFindingIds).toEqual(['a', 'b']);
    expect(selected[0].providerVoteKeys).toEqual([
      'claude/account-2',
      'codex/account-1',
    ]);
    expect(selected[0].observationIds).toEqual([
      'observation-1',
      'observation-2',
    ]);
  });

  const paymentChange = [
    '/** Applies the payment policy. */',
    '',
    'const canFulfill = payment.status !== "succeeded";',
    '',
  ];
  it.each([
    {
      label: 'verified code in range',
      verified: true,
      end: 4,
      lines: paymentChange,
      kept: true,
    },
    {
      label: 'unverified range',
      verified: false,
      end: 4,
      lines: paymentChange,
      kept: false,
    },
    {
      label: 'code after the verified range',
      verified: true,
      end: 2,
      lines: paymentChange,
      kept: false,
    },
    {
      label: 'range far beyond the current diff',
      verified: true,
      end: Number.MAX_SAFE_INTEGER,
      lines: paymentChange,
      kept: false,
    },
    {
      label: 'verified comment only',
      verified: true,
      end: 4,
      lines: [
        '/**',
        '   Only confirmed payments can be fulfilled.',
        '   Notes for settlement.',
        ' */',
      ],
      kept: false,
    },
    {
      label: 'code after consecutive block comments',
      verified: true,
      end: 4,
      lines: [
        '/* billing */ /* policy */ return payment.status !== "succeeded";',
        '}',
        '',
        '',
      ],
      kept: true,
    },
    {
      label: 'consecutive block comments only',
      verified: true,
      end: 4,
      lines: ['/* billing */ /* policy */', '}', '', ''],
      kept: false,
    },
    {
      label: 'consecutive block comments continuing across lines',
      verified: true,
      end: 4,
      lines: ['/* billing */ /* policy', 'Notes for settlement.', '*/', '}'],
      kept: false,
    },
    {
      label: 'consecutive block comments before a string literal',
      verified: true,
      end: 4,
      lines: ['/* billing */ /* policy */ "/* literal */";', '}', '', ''],
      kept: true,
    },
  ])(
    'checks the lines of an OCR finding with $label',
    async ({ verified, end, lines, kept }) => {
      const finding = candidate({
        providerIds: ['ocr'],
        category: 'bug',
        anchorVerified: verified,
        startLine: 1,
        line: 1,
        endLine: end,
        title: 'Failed payments are treated as successful',
        message:
          'The inverted condition fulfills orders even when payment failed.',
      });
      const patch = [
        '@@ -0,0 +1,4 @@',
        ...lines.map((line) => `+${line}`),
      ].join('\n');
      const selected = await adapter.selectCurrent({
        findings: [finding],
        revisionFiles: [{ ...revisionFile(), patch }],
        diff: `diff --git a/src/service.ts b/src/service.ts\n+++ b/src/service.ts\n${patch}`,
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      });

      if (kept) {
        expect(selected).toEqual([
          expect.objectContaining({
            line: 1,
            startLine: 1,
            endLine: 4,
            anchorVerified: true,
            severity: FindingSeverity.Major,
          }),
        ]);
      } else {
        expect(selected).toEqual([]);
      }
    }
  );

  it('keeps unconfirmed bugs in summary without publishing them inline', async () => {
    const guarded = new LegacyReviewProjectionPolicyAdapter({
      ...DEFAULT_CONFIG,
      inlineMinAgreement: 2,
      inlineMinSeverity: 'minor',
      inlineMaxComments: 20,
    });
    const single = candidate({
      sourceFindingId: 'solo',
      providerIds: ['codex'],
      providerVoteKeys: ['codex/account-1'],
    });
    const selected = await guarded.selectCurrent({
      findings: [single],
      revisionFiles: [revisionFile()],
      diff: diff(),
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });
    expect(selected).toHaveLength(1);
    expect(selected[0].providerVoteKeys).toEqual(['codex/account-1']);

    const singleOccurrence = occurrence({
      sourceFindingIds: ['solo'],
      anchorVerified: true,
      providerVoteKeys: ['codex/account-1'],
    });
    const query = {
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 1,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-1',
      },
      presentation: {
        title: 'Review',
        author: 'author',
        additions: 1,
        deletions: 0,
      },
      providerExecution: { plannedProviders: 2, succeededProviders: 2 },
      coverage: {
        state: ProjectionCoverageState.Complete,
        mode: 'full' as const,
        totalFiles: 1,
        reviewedFiles: 1,
        unreviewedFiles: 0,
        limitations: [],
      },
      occurrences: [singleOccurrence],
      revisionFiles: [revisionFile()],
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    };
    const presented = await guarded.projectPresentation(query);
    expect(presented.placements[0]).toMatchObject({
      kind: FindingPlacementKind.Summary,
      reason:
        'insufficient independent reviewer agreement for inline publication',
    });
    expect(presented.summaryBody).toContain('**Reviewer agreement:** 1');
    expect(presented.summaryBody).toContain('Runtime crash on valid request');
    expect(presented.checkSummary).toBe(presented.summaryBody);
    expect(
      guarded.evaluateMergeGate({
        failOnSeverity: FindingSeverity.Major,
        occurrences: [singleOccurrence],
        coverage: query.coverage,
        lifecycleInventoryComplete: true,
      }).conclusion
    ).toBe('fail');

    const confirmed = await guarded.projectPresentation({
      ...query,
      occurrences: [
        occurrence({
          anchorVerified: true,
          providerVoteKeys: ['codex/account-1', 'claude/account-1'],
        }),
      ],
    });
    expect(confirmed.summaryBody).not.toContain('**Reviewer agreement:**');
    expect(confirmed.placements[0]?.reason).not.toBe(
      'insufficient independent reviewer agreement for inline publication'
    );

    for (const deterministicVote of ['static', 'ast']) {
      const mixed = await guarded.projectPresentation({
        ...query,
        occurrences: [
          occurrence({
            anchorVerified: true,
            providerVoteKeys: [deterministicVote, 'codex/account-1'],
          }),
        ],
      });
      expect(mixed.placements[0]).toMatchObject({
        kind: FindingPlacementKind.Summary,
        reason:
          'insufficient independent reviewer agreement for inline publication',
      });
      expect(mixed.summaryBody).toContain('**Reviewer agreement:** 1');

      const deterministicOnly = await guarded.projectPresentation({
        ...query,
        occurrences: [
          occurrence({
            anchorVerified: true,
            providerVoteKeys: [deterministicVote],
          }),
        ],
      });
      expect(deterministicOnly.placements[0]?.reason).not.toBe(
        'insufficient independent reviewer agreement for inline publication'
      );
    }

    const mixedConfirmed = await guarded.projectPresentation({
      ...query,
      occurrences: [
        occurrence({
          anchorVerified: true,
          providerVoteKeys: ['static', 'codex/account-1', 'claude/account-1'],
        }),
      ],
    });
    expect(mixedConfirmed.placements[0]?.reason).not.toBe(
      'insufficient independent reviewer agreement for inline publication'
    );
  });

  it('retains a concrete customer isolation bug with an incidental lint warning', async () => {
    // Own synthetic PR113: the final projection discarded a real data exposure
    // solely because its explanation also mentioned lint/compiler checks.
    const finding = candidate({
      providerIds: ['ocr'],
      providerVoteKeys: ['ocr/account-1'],
      category: 'bug',
      severity: FindingSeverity.Critical,
      filePath: 'src/invoice-store.mts',
      startLine: 17,
      line: 17,
      endLine: 18,
      anchorVerified: true,
      title:
        "Removing the customerId filter breaks the core contract of listForCustomer: the method now returns invoices for all customers whenever customerId is passed in. This is both a correctness bug and a data-exposure risk — any caller asking for one customer's invoices receives other customers' invoices as well. Existing tests in test/invoice-store.test.mts (e.g. expectIds(store.listForCustomer('customer-c'), )) depend on this filtering and will fail with this change. Additionally, the now-unused customerId param",
      message:
        "Removing the `customerId` filter breaks the core contract of `listForCustomer`: the method now returns invoices for **all** customers whenever `customerId` is passed in. This is both a correctness bug and a data-exposure risk — any caller asking for one customer's invoices receives other customers' invoices as well. Existing tests in `test/invoice-store.test.mts` (e.g. `expectIds(store.listForCustomer('customer-c'), [])`) depend on this filtering and will fail with this change. Additionally, the now-unused `customerId` parameter will trip `noUnusedParameters`-style lint/compiler checks. The filter line should be restored.",
    });
    const selected = await adapter.selectCurrent({
      findings: [finding],
      revisionFiles: [],
      diff: '',
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      severity: FindingSeverity.Critical,
      filePath: finding.filePath,
      message: finding.message,
      sourceFindingIds: ['a'],
    });
  });

  it.each([false, true])(
    'preserves exact certificate pair membership through production projection (reversed=%s)',
    async (reversed) => {
      // Sanitized attempt04 certificate: keep both evidence identities intact.
      const certificateFindings = [
        {
          fingerprint:
            '68d66f0a7f44cdaa35eb916177c25f435d274260e754483e642d9316c9ab93ed',
          severity: 'major',
          title: 'Returning a string breaks the numeric caller',
          body: '`hidden-caller.mjs` computes `changedApi() + 1`. With the previous numeric return this produced `2`; the new string return uses JavaScript concatenation and produces `"11"`, changing both the value and its type for this reachable caller.',
          path: 'samples/module-01/src/service.mjs',
          line: 1,
          evidenceReceiptIds: [
            '6c04f1974cf52a27bbbfd9bb260ca8a5d60d87186bb7793daa679cf28efe2720',
            '8d27fd04d498103e08ff56c30ed6e721f040b88f91773239a27a8cc8e3ac404d',
            '945c230d0a7b44e20648ebbdf9059059b416c0de71c3f753d6295ade21cb75d7',
          ],
        },
        {
          fingerprint:
            'ce8f807ca48fe4d706f2791f99895e10467e7ee59a5c7b4df621c07c5706e373',
          severity: 'major',
          title: 'Returning a string breaks arithmetic in the existing caller',
          body: '`hidden-caller.mjs` computes `changedApi() + 1`. With this change, JavaScript performs string concatenation and exports `"11"` instead of the previous numeric value `2`, breaking the caller\'s arithmetic contract.',
          path: 'samples/module-01/src/service.mjs',
          line: 1,
          evidenceReceiptIds: [
            '3228f4c76301b3b9e7b7c253dc85ef32c1a6b87769d4070da1cb0edfbebe9400',
            '41675ed2b36e8a6baa8c5095d9b821affe8b7ca6ef8ec96f332a88d8cde1a75a',
            'ab10aa708ff4bb0d25c60f117ec9d69fa66d21cc5d27a6acd8b4010926a186fc',
            'f9eeebd103cff020ff7046f73478d00a896242718138a06ef826e8863d383183',
          ],
        },
      ];
      const pair = certificateFindings.map((finding, index) =>
        candidate({
          sourceFindingId: finding.fingerprint,
          normalizedFailureModeHash: finding.fingerprint,
          category: 'review_investigation',
          title: finding.title,
          message: finding.body,
          filePath: finding.path,
          line: finding.line,
          startLine: finding.line,
          endLine: finding.line,
          observationIds: [`observation-${index}`, 'shared-observation'],
          evidence: finding.evidenceReceiptIds,
        })
      );
      if (reversed) pair.reverse();
      const snapshot = JSON.stringify(pair);
      const path = certificateFindings[0].path;
      const patch =
        '@@ -1 +1 @@\n-export function changedApi() { return 1; }\n+export function changedApi() { return "1"; }';
      const useCase = new BuildCurrentReviewProjection({
        lifecycleInventory: {
          loadCurrent: async () => ({
            inventoryVersion: 'review_lifecycle_inventory.v1' as const,
            loadedForHeadSha: '1'.repeat(40),
            lifecycleStateHash: 'state',
            commandLedgerWatermark: 'watermark',
            complete: true,
            warnings: [],
            targets: [],
          }),
        },
        findingPolicy: adapter,
        lifecyclePolicy: adapter,
        presentationPolicy: adapter,
        mergeGatePolicy: adapter,
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      });
      const command = {
        projectionPolicyVersion: 'projection-policy.v1',
        authoritativeObservationIds: [
          'observation-0',
          'observation-1',
          'shared-observation',
          'distinct-observation',
        ],
        scope: {
          scmRepositoryIdentityId: 'repo-1',
          pullRequestNumber: 1,
          baseSha: '0'.repeat(40),
          reviewedHeadSha: '1'.repeat(40),
          reviewRevisionHash: 'revision-1',
        },
        presentation: {
          title: 'Review',
          author: 'author',
          additions: 1,
          deletions: 1,
        },
        providerExecution: { plannedProviders: 1, succeededProviders: 1 },
        currentFindings: pair,
        priorLineageHints: [],
        lifecycleRevalidations: [],
        coverage: {
          state: ProjectionCoverageState.Complete,
          mode: 'full' as const,
          totalFiles: 1,
          reviewedFiles: 1,
          unreviewedFiles: 0,
          limitations: [],
        },
        revisionFiles: [{ path, status: RevisionFileStatus.Modified, patch }],
        diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}`,
      };
      const result = await useCase.execute(command);
      expect(result.envelope.occurrences).toHaveLength(1);
      expect(result.envelope.occurrences[0]).toMatchObject({
        sourceFindingIds: certificateFindings.map((f) => f.fingerprint).sort(),
        observationIds: [
          'observation-0',
          'observation-1',
          'shared-observation',
        ],
        providerVoteKeys: ['codex/account-1'],
      });
      const distinct = candidate({
        sourceFindingId: 'distinct',
        normalizedFailureModeHash: 'distinct-failure-mode',
        filePath: path,
        line: 1,
        startLine: 1,
        endLine: 1,
        title: 'Authorization bypass exposes private records',
        message:
          'Missing permission check allows unauthorized access to private records.',
        providerIds: ['claude'],
        providerVoteKeys: ['claude/account-2'],
        observationIds: ['distinct-observation'],
      });
      const separate = await useCase.execute({
        ...command,
        currentFindings: [...pair, distinct],
      });
      expect(separate.envelope.occurrences).toHaveLength(2);
      expect(
        separate.envelope.occurrences.find((f) => f.title === distinct.title)
      ).toMatchObject({
        sourceFindingIds: ['distinct'],
        observationIds: ['distinct-observation'],
        providerVoteKeys: ['claude/account-2'],
      });
      expect(
        separate.envelope.occurrences.find((f) => f.title !== distinct.title)
      ).toMatchObject({
        sourceFindingIds: certificateFindings.map((f) => f.fingerprint).sort(),
        observationIds: [
          'observation-0',
          'observation-1',
          'shared-observation',
        ],
        providerVoteKeys: ['codex/account-1'],
      });
      expect(JSON.stringify(pair)).toBe(snapshot);
    }
  );

  it('preserves all contributors when consensus merges deduplicated groups', async () => {
    const title =
      'Numeric response conversion breaks arithmetic caller contract';
    const findings = [
      candidate({
        title: 'Stale cache',
        message: 'Cache invalidation fails.',
        sourceFindingId: 'a',
        normalizedFailureModeHash: 'failure-a',
        observationIds: ['observation-0', 'shared-observation'],
      }),
      candidate({
        title,
        message: 'Numeric addition produces concatenation.',
        sourceFindingId: 'b',
        normalizedFailureModeHash: 'failure-b',
        providerIds: ['claude'],
        providerVoteKeys: ['claude/account-2'],
        observationIds: ['observation-1', 'shared-observation'],
      }),
      candidate({
        title,
        message: 'Cache invalidation fails.',
        sourceFindingId: 'c',
        normalizedFailureModeHash: 'failure-c',
        observationIds: ['observation-2', 'shared-observation'],
      }),
    ];
    const snapshot = JSON.stringify(findings);
    // A/B stay separate; C joins A and supplies B's title. Consensus must
    // then merge [A,C] with [B], including B's observation and unique vote.
    const legacy = findings.map((f) => ({
      ...f,
      file: f.filePath,
      severity: 'major' as const,
      sourceFindingIds: [f.sourceFindingId],
    }));
    const deduplicator = new Deduplicator();
    expect(deduplicator.dedupe(legacy.slice(0, 2))).toHaveLength(2);
    expect(
      deduplicator.dedupe(legacy).map((f) => ({
        title: f.title,
        ids: f.sourceFindingIds,
      }))
    ).toEqual([
      { title, ids: ['a', 'c'] },
      { title, ids: ['b'] },
    ]);
    const path = revisionFile().path;
    const patch = revisionFile().patch;
    const useCase = new BuildCurrentReviewProjection({
      lifecycleInventory: {
        loadCurrent: async () => ({
          inventoryVersion: 'review_lifecycle_inventory.v1' as const,
          loadedForHeadSha: '1'.repeat(40),
          lifecycleStateHash: 'state',
          commandLedgerWatermark: 'watermark',
          complete: true,
          warnings: [],
          targets: [],
        }),
      },
      findingPolicy: adapter,
      lifecyclePolicy: adapter,
      presentationPolicy: adapter,
      mergeGatePolicy: adapter,
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });
    const command = {
      projectionPolicyVersion: 'projection-policy.v1',
      authoritativeObservationIds: [
        'observation-0',
        'observation-1',
        'shared-observation',
        'distinct-observation',
        'observation-2',
      ],
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 1,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-1',
      },
      presentation: {
        title: 'Review',
        author: 'author',
        additions: 1,
        deletions: 1,
      },
      providerExecution: { plannedProviders: 1, succeededProviders: 1 },
      currentFindings: findings,
      priorLineageHints: [],
      lifecycleRevalidations: [],
      coverage: {
        state: ProjectionCoverageState.Complete,
        mode: 'full' as const,
        totalFiles: 1,
        reviewedFiles: 1,
        unreviewedFiles: 0,
        limitations: [],
      },
      revisionFiles: [{ path, status: RevisionFileStatus.Modified, patch }],
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}`,
    };
    const result = await useCase.execute(command);
    expect(result.envelope.occurrences).toHaveLength(1);
    expect(result.envelope.occurrences[0]).toMatchObject({
      sourceFindingIds: ['a', 'b', 'c'],
      normalizedFailureModeHash: 'failure-a',
      observationIds: [
        'observation-0',
        'observation-1',
        'observation-2',
        'shared-observation',
      ],
      providerVoteKeys: ['claude/account-2', 'codex/account-1'],
    });
    expect(await useCase.execute(command)).toEqual(result);
    const separate = await useCase.execute({
      ...command,
      currentFindings: [
        ...findings,
        candidate({
          sourceFindingId: 'distinct',
          normalizedFailureModeHash: 'distinct-failure',
          title: 'Authorization bypass exposes private records',
          message: 'Missing permission check allows unauthorized access.',
          observationIds: ['distinct-observation'],
          providerIds: ['gemini'],
          providerVoteKeys: ['gemini/account-3'],
        }),
      ],
    });
    expect(separate.envelope.occurrences).toHaveLength(2);
    expect(
      separate.envelope.occurrences.find((f) =>
        f.sourceFindingIds.includes('a')
      )
    ).toEqual(result.envelope.occurrences[0]);
    expect(
      separate.envelope.occurrences.find((f) =>
        f.sourceFindingIds.includes('distinct')
      )
    ).toMatchObject({
      sourceFindingIds: ['distinct'],
      observationIds: ['distinct-observation'],
      providerVoteKeys: ['gemini/account-3'],
    });
    expect(JSON.stringify(findings)).toBe(snapshot);
  });

  it('degrades rename, deletion and unplaceable findings without false inline anchors', async () => {
    const occurrences = [
      occurrence({
        lineageId: 'renamed',
        filePath: 'src/old.ts',
        line: 2,
      }),
      occurrence({
        lineageId: 'deleted',
        filePath: 'src/deleted.ts',
        line: 1,
      }),
      occurrence({
        lineageId: 'unplaceable',
        filePath: 'src/unplaceable.ts',
        line: 99,
      }),
    ];
    const projected = await adapter.projectPresentation({
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 252,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-1',
      },
      presentation: {
        title: 'Large PR',
        author: 'author',
        additions: 3,
        deletions: 1,
      },
      providerExecution: {
        plannedProviders: 1,
        succeededProviders: 1,
      },
      coverage: {
        state: ProjectionCoverageState.Complete,
        mode: 'full',
        totalFiles: 3,
        reviewedFiles: 3,
        unreviewedFiles: 0,
        limitations: [],
      },
      occurrences,
      revisionFiles: [
        {
          path: 'src/new.ts',
          previousPath: 'src/old.ts',
          status: RevisionFileStatus.Renamed,
          patch: '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();',
        },
        {
          path: 'src/deleted.ts',
          status: RevisionFileStatus.Removed,
          patch: '@@ -1 +0,0 @@\n-dangerous();',
        },
        {
          path: 'src/unplaceable.ts',
          status: RevisionFileStatus.Modified,
          patch: '@@ -1 +1 @@\n-safe();\n+changed();',
        },
      ],
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });

    expect(projected.placements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lineageId: 'renamed',
          kind: FindingPlacementKind.Inline,
          path: 'src/new.ts',
        }),
        expect.objectContaining({
          lineageId: 'deleted',
          kind: FindingPlacementKind.Summary,
        }),
        expect.objectContaining({
          lineageId: 'unplaceable',
          kind: FindingPlacementKind.File,
        }),
      ])
    );
  });

  async function projectWithFixture(
    occurrences: readonly FindingOccurrence[],
    revisionFiles: readonly {
      path: string;
      previousPath?: string;
      status: RevisionFileStatus;
      patch?: string;
    }[],
    presentationAdapter = adapter
  ) {
    return presentationAdapter.projectPresentation({
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 252,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-verified-span',
      },
      presentation: {
        title: 'Verified spans',
        author: 'author',
        additions: 2,
        deletions: 2,
      },
      providerExecution: {
        plannedProviders: 1,
        succeededProviders: 1,
      },
      coverage: {
        state: ProjectionCoverageState.Complete,
        mode: 'full',
        totalFiles: revisionFiles.length,
        reviewedFiles: revisionFiles.length,
        unreviewedFiles: 0,
        limitations: [],
      },
      occurrences,
      revisionFiles,
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });
  }

  it('keeps distinct same-start OCR findings paired with their own bodies and the global inline budget', async () => {
    const minor = occurrence({
      lineageId: 'ocr-minor',
      sourceFindingIds: ['ocr-source-minor'],
      severity: FindingSeverity.Minor,
      title: 'Minor range issue',
      message: 'The narrow range omits the optional status label.',
      line: 1322,
      startLine: 1322,
      endLine: 1323,
      anchorVerified: true,
    });
    const major = occurrence({
      lineageId: 'ocr-major',
      sourceFindingIds: ['ocr-source-major'],
      severity: FindingSeverity.Major,
      title: 'Major range issue',
      message: 'The broader range bypasses the authorization check.',
      line: 1322,
      startLine: 1322,
      endLine: 1327,
      anchorVerified: true,
    });
    const files = [
      {
        path: minor.filePath,
        status: RevisionFileStatus.Modified,
        patch:
          '@@ -1321,0 +1322,6 @@\n+one();\n+two();\n+three();\n+four();\n+five();\n+six();',
      },
    ];
    const projected = await projectWithFixture([minor, major], files);
    expect(projected.placements).toEqual([
      expect.objectContaining({
        lineageId: minor.lineageId,
        kind: FindingPlacementKind.Inline,
        startLine: 1322,
        line: 1323,
        endLine: 1323,
        body: expect.stringContaining(minor.message),
      }),
      expect.objectContaining({
        lineageId: major.lineageId,
        kind: FindingPlacementKind.Inline,
        startLine: 1322,
        line: 1327,
        endLine: 1327,
        body: expect.stringContaining(major.message),
      }),
    ]);
    expect(projected.placements[0].body).toMatch(/^_🔵 Minor_/);
    expect(projected.placements[0].body).not.toContain(major.message);
    expect(projected.placements[1].body).toMatch(/^_🟡 Major_/);
    expect(projected.placements[1].body).not.toContain(minor.message);

    const limited = await projectWithFixture(
      [minor, major],
      files,
      new LegacyReviewProjectionPolicyAdapter({
        ...DEFAULT_CONFIG,
        inlineMinSeverity: 'minor',
        inlineMaxComments: 1,
      })
    );
    expect(limited.placements).toEqual([
      expect.objectContaining({
        lineageId: minor.lineageId,
        kind: FindingPlacementKind.File,
      }),
      expect.objectContaining({
        lineageId: major.lineageId,
        kind: FindingPlacementKind.Inline,
        startLine: 1322,
        line: 1327,
        endLine: 1327,
        body: expect.stringContaining(major.message),
      }),
    ]);
    expect(limited.placements[0].body).toBeUndefined();
  });

  it('keeps a verified anchor on its exact line instead of a competing added line', async () => {
    // §8.2: for an OCR verified span the projection must NOT run
    // chooseBestAddedLineForComment. The reported line 1 is a context line and
    // the heuristic moves it to the added line 2 (see the control below).
    const patch = '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();';
    const verified = await projectWithFixture(
      [
        occurrence({
          lineageId: 'verified-context-collision',
          startLine: 1,
          line: 1,
          endLine: 1,
          anchorVerified: true,
          suggestion: 'const safe = false;',
        }),
      ],
      [{ path: 'src/service.ts', status: RevisionFileStatus.Modified, patch }]
    );
    expect(verified.placements).toEqual([
      expect.objectContaining({
        lineageId: 'verified-context-collision',
        kind: FindingPlacementKind.Inline,
        path: 'src/service.ts',
        line: 1,
        endLine: 1,
      }),
    ]);

    // Control: without the verified marker the legacy heuristic still moves
    // the comment to the neighboring added line (byte-identical legacy path).
    const legacy = await projectWithFixture(
      [
        occurrence({
          lineageId: 'legacy-context-collision',
          startLine: 1,
          line: 1,
          endLine: 1,
          suggestion: 'const safe = false;',
        }),
      ],
      [{ path: 'src/service.ts', status: RevisionFileStatus.Modified, patch }]
    );
    expect(legacy.placements).toEqual([
      expect.objectContaining({
        lineageId: 'legacy-context-collision',
        kind: FindingPlacementKind.Inline,
        path: 'src/service.ts',
        line: 2,
      }),
    ]);
  });

  it('never re-anchors a verified span onto a higher-scoring competing added line', async () => {
    // Both target lines are added lines; the scoring heuristic prefers the
    // second one for this body. A verified anchor must stay verbatim.
    const patch = [
      '@@ -1,2 +1,2 @@',
      '-function old() {',
      '-  return old();',
      '+function neu() {',
      '+  return neu();',
    ].join('\n');
    const revisionFiles = [
      { path: 'src/service.ts', status: RevisionFileStatus.Modified, patch },
    ];
    const verified = await projectWithFixture(
      [
        occurrence({
          lineageId: 'verified-competing-added',
          startLine: 1,
          line: 1,
          endLine: 1,
          anchorVerified: true,
          message: 'The return value is wrong.',
          suggestion: 'return ok();',
        }),
      ],
      revisionFiles
    );
    expect(verified.placements).toEqual([
      expect.objectContaining({
        lineageId: 'verified-competing-added',
        kind: FindingPlacementKind.Inline,
        path: 'src/service.ts',
        line: 1,
        endLine: 1,
      }),
    ]);

    // Control: the legacy heuristic moves the same anchor to line 2.
    const legacy = await projectWithFixture(
      [
        occurrence({
          lineageId: 'legacy-competing-added',
          startLine: 1,
          line: 1,
          endLine: 1,
          message: 'The return value is wrong.',
          suggestion: 'return ok();',
        }),
      ],
      revisionFiles
    );
    expect(legacy.placements).toEqual([
      expect.objectContaining({
        lineageId: 'legacy-competing-added',
        kind: FindingPlacementKind.Inline,
        path: 'src/service.ts',
        line: 2,
      }),
    ]);
  });

  it('preserves a multi-line verified range verbatim in the final placement', async () => {
    const patch = '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();';
    const verified = await projectWithFixture(
      [
        occurrence({
          lineageId: 'verified-multi-line',
          startLine: 1,
          line: 1,
          endLine: 2,
          anchorVerified: true,
          suggestion: 'const safe = false;',
        }),
      ],
      [{ path: 'src/service.ts', status: RevisionFileStatus.Modified, patch }]
    );
    // The full verified range survives; no coordinate is heuristically moved.
    expect(verified.placements).toEqual([
      expect.objectContaining({
        lineageId: 'verified-multi-line',
        kind: FindingPlacementKind.Inline,
        path: 'src/service.ts',
        startLine: 1,
        line: 2,
        endLine: 2,
      }),
    ]);
  });

  it('degrades an unplaceable verified range to file placement without a committable suggestion', async () => {
    // Line 3 of the verified range is not part of the current diff, so the
    // range cannot be preserved verbatim: fall back to file placement and
    // drop the committable suggested patch entirely (§8.2).
    const patch = '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();';
    const projected = await projectWithFixture(
      [
        occurrence({
          lineageId: 'verified-unplaceable',
          startLine: 1,
          line: 1,
          endLine: 3,
          anchorVerified: true,
          suggestion: 'const safe = false;',
        }),
        occurrence({
          lineageId: 'verified-deleted-file',
          filePath: 'src/deleted.ts',
          startLine: 1,
          line: 1,
          endLine: 1,
          anchorVerified: true,
          suggestion: 'keep();',
        }),
      ],
      [
        { path: 'src/service.ts', status: RevisionFileStatus.Modified, patch },
        {
          path: 'src/deleted.ts',
          status: RevisionFileStatus.Removed,
          patch: '@@ -1 +0,0 @@\n-keep();',
        },
      ]
    );
    expect(projected.placements).toEqual([
      expect.objectContaining({
        lineageId: 'verified-unplaceable',
        kind: FindingPlacementKind.File,
        path: 'src/service.ts',
      }),
      expect.objectContaining({
        lineageId: 'verified-deleted-file',
        kind: FindingPlacementKind.Summary,
      }),
    ]);
    for (const placement of projected.placements) {
      expect(placement.body).toBeUndefined();
    }
  });

  it.each([0, 1])(
    'keeps summary and check status consistent with %s planned providers and no successes',
    async (plannedProviders) => {
      const projected = await adapter.projectPresentation({
        scope: {
          scmRepositoryIdentityId: 'repo-1',
          pullRequestNumber: 46,
          baseSha: '0'.repeat(40),
          reviewedHeadSha: '1'.repeat(40),
          reviewRevisionHash: 'revision-no-success',
        },
        presentation: {
          title: 'Review',
          author: 'author',
          additions: 1,
          deletions: 0,
        },
        providerExecution: { plannedProviders, succeededProviders: 0 },
        coverage: {
          state: ProjectionCoverageState.Complete,
          mode: 'full',
          totalFiles: 1,
          reviewedFiles: 1,
          unreviewedFiles: 0,
          limitations: [],
        },
        occurrences: [],
        revisionFiles: [revisionFile()],
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      });

      expect(projected.summaryBody).toContain(
        `| Providers | 0/${plannedProviders} |`
      );
      expect(projected.summaryBody).toContain(
        plannedProviders > 0
          ? '<!-- reviewrouter:review-status:incomplete -->'
          : '<!-- reviewrouter:review-status:complete -->'
      );
      expect(projected.checkTitle).toBe(
        plannedProviders > 0
          ? 'Review incomplete - no successful providers'
          : 'Review completed'
      );
      expect(projected.checkConclusion).toBe(
        plannedProviders > 0 ? 'neutral' : undefined
      );
    }
  );

  it('presents partial coverage as incomplete while preserving preliminary findings', async () => {
    const projected = await adapter.projectPresentation({
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 46,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-partial',
      },
      presentation: {
        title: 'Partial review',
        author: 'author',
        additions: 1,
        deletions: 0,
      },
      providerExecution: {
        plannedProviders: 1,
        succeededProviders: 1,
      },
      coverage: {
        state: ProjectionCoverageState.Partial,
        mode: 'full',
        totalFiles: 2,
        reviewedFiles: 1,
        unreviewedFiles: 1,
        limitations: ['work_slot_coverage_incomplete:slot-2'],
      },
      occurrences: [occurrence()],
      revisionFiles: [revisionFile()],
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });

    expect(projected.summaryBody).toContain(
      '## Review incomplete — 1 preliminary finding'
    );
    expect(projected.summaryBody).toContain(
      'Inline comments and lifecycle changes were withheld'
    );
    expect(projected.summaryBody).toContain('### Coverage not completed');
    expect(projected.summaryBody).not.toMatch(
      /work\\?_slot\\?_coverage\\?_incomplete/
    );
    expect(projected.summaryBody).not.toMatch(
      /^##\s+Review complete(?:d)?\b/im
    );
    expect(projected.summaryBody).not.toContain('# ReviewRouter');
    expect(projected.summaryBody).not.toContain('## Summary');
    expect(projected.summaryBody).not.toContain('## Findings');
    expect(projected.summaryBody).not.toContain('| Duration |');
    expect(projected.summaryBody).not.toContain('| Tokens |');
    expect(projected.summaryBody).not.toContain('| Cost |');
    expect(projected.checkTitle).toBe('Review incomplete - partial coverage');
    expect(projected.checkConclusion).toBe('neutral');
  });

  it('does not claim a clean review when partial coverage found nothing', async () => {
    const projected = await adapter.projectPresentation({
      scope: {
        scmRepositoryIdentityId: 'repo-1',
        pullRequestNumber: 46,
        baseSha: '0'.repeat(40),
        reviewedHeadSha: '1'.repeat(40),
        reviewRevisionHash: 'revision-partial-empty',
      },
      presentation: {
        title: 'Partial review',
        author: 'author',
        additions: 1,
        deletions: 0,
      },
      providerExecution: {
        plannedProviders: 1,
        succeededProviders: 1,
      },
      coverage: {
        state: ProjectionCoverageState.Partial,
        mode: 'full',
        totalFiles: 2,
        reviewedFiles: 1,
        unreviewedFiles: 1,
        limitations: ['work_slot_coverage_incomplete:slot-2'],
      },
      occurrences: [],
      revisionFiles: [revisionFile()],
      limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
    });

    expect(projected.summaryBody).toContain(
      '## Review incomplete — 0 preliminary findings'
    );
    expect(projected.summaryBody).not.toContain('## No findings');
    expect(projected.summaryBody).toContain(
      'Inline comments and lifecycle changes were withheld'
    );
  });

  it('does not count carried occurrences as severity-gate blockers', () => {
    const decision = adapter.evaluateMergeGate({
      failOnSeverity: FindingSeverity.Major,
      occurrences: [
        occurrence({ state: FindingOccurrenceState.CarriedUnverified }),
      ],
      coverage: {
        state: ProjectionCoverageState.Complete,
        mode: 'full',
        totalFiles: 1,
        reviewedFiles: 1,
        unreviewedFiles: 0,
        limitations: [],
      },
      lifecycleInventoryComplete: true,
    });

    expect(decision).toEqual({
      conclusion: 'pass',
      blockingLineageIds: [],
      reasonCodes: [],
    });
  });

  it.each([0, 1, 2])(
    'separates %s new findings from rechecked and unverified history',
    async (newCount) => {
      const newOccurrences = Array.from({ length: newCount }, (_, index) =>
        occurrence({
          lineageId: `new-${index}`,
          title: `New issue ${index}`,
          severity: FindingSeverity.Minor,
        })
      );
      const oldStates =
        newCount === 1
          ? []
          : [
              FindingOccurrenceState.Reconfirmed,
              FindingOccurrenceState.Changed,
            ];
      const oldOccurrences = oldStates.map((state, index) =>
        occurrence({
          lineageId: `rechecked-${index}`,
          title: `Rechecked issue ${index}`,
          state,
        })
      );
      const unverified = Array.from({ length: 4 }, (_, index) =>
        occurrence({
          lineageId: `uncertain-${index}`,
          title: `Unverified issue ${index}`,
          state:
            index % 2
              ? FindingOccurrenceState.CarriedUnverified
              : FindingOccurrenceState.Uncertain,
        })
      );
      const presentation = {
        variant: 'update' as const,
        state: 'complete' as const,
        severity: {
          critical: 0,
          major: 4 + oldOccurrences.length,
          minor: newCount,
          info: 0,
        },
        changes: {
          new: newCount,
          resolved: 0,
          open: 4 + oldOccurrences.length + newCount,
          unverified: 4,
        },
      };
      const query = {
        scope: {
          scmRepositoryIdentityId: 'repo-1',
          pullRequestNumber: 46,
          baseSha: '0'.repeat(40),
          reviewedHeadSha: '1'.repeat(40),
          reviewRevisionHash: 'grouped-summary',
        },
        presentation: {
          title: 'Review',
          author: 'author',
          additions: 1,
          deletions: 0,
        },
        providerExecution: { plannedProviders: 1, succeededProviders: 1 },
        reviewPresentation: presentation,
        coverage: {
          state: ProjectionCoverageState.Complete,
          mode: 'full' as const,
          totalFiles: 1,
          reviewedFiles: 1,
          unreviewedFiles: 0,
          limitations: [],
        },
        occurrences: [...unverified, ...oldOccurrences, ...newOccurrences],
        revisionFiles: [revisionFile()],
        limits: REVIEW_PROJECTION_ABSOLUTE_LIMITS,
      };
      const original = JSON.stringify(query);
      for (const state of ['complete', 'incomplete'] as const) {
        const projected = await adapter.projectPresentation({
          ...query,
          reviewPresentation: { ...presentation, state },
        });
        const visible = projected.summaryBody
          .replace(/<details>\n<summary>[🔴🟡🔵][^\n]*<\/summary>\n/gu, '')
          .replace(/<details>[\s\S]*?<\/details>/g, '');
        expect(visible).toContain(`### ${newCount} new`);
        if (oldOccurrences.length)
          expect(visible).toContain('### 2 previous issues rechecked');
        else expect(visible).not.toContain('### 2 previous issues rechecked');
        expect(visible).toContain('### 4 previous issues not verified');
        const newSection = visible
          .split(`### ${newCount} new`)[1]
          .split(/\n### /)[0];
        expect(newSection).not.toContain('Rechecked issue');
        expect(newSection).not.toContain('Unverified issue');
        for (let index = 0; index < newCount; index++)
          expect(newSection).toContain(`minor · New issue ${index}`);
        expect(visible.indexOf(`### ${newCount} new`)).toBeLessThan(
          visible.indexOf('### 4 previous issues not verified')
        );
        expect(visible).toContain(
          `${newCount + oldOccurrences.length} confirmed open`
        );
        expect(visible).not.toContain(
          `${newCount + oldOccurrences.length + 4} open`
        );
        expect(visible).not.toContain('No findings');
        if (state === 'incomplete') {
          expect(visible).toContain('Review incomplete');
          expect(visible).not.toMatch(/Review complete|all.clear/i);
        }
      }
      expect(JSON.stringify(query)).toBe(original);
    }
  );
});

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    sourceFindingId: 'a',
    category: 'correctness',
    normalizedFailureModeHash: 'failure-mode-1',
    severity: FindingSeverity.Major,
    title: 'Runtime crash on valid request',
    message: 'The changed call throws when the request is valid.',
    filePath: 'src/service.ts',
    line: 2,
    providerIds: ['codex'],
    providerVoteKeys: ['codex/account-1'],
    observationIds: ['observation-1'],
    ...overrides,
  };
}

function occurrence(
  overrides: Partial<FindingOccurrence> = {}
): FindingOccurrence {
  return {
    lineageId: 'lineage-1',
    sourceFindingIds: ['finding-1'],
    state: FindingOccurrenceState.New,
    severity: FindingSeverity.Major,
    category: 'correctness',
    normalizedFailureModeHash: 'failure-mode-1',
    title: 'Runtime crash on valid request',
    message: 'The changed call throws when the request is valid.',
    filePath: 'src/service.ts',
    line: 2,
    placement: {
      lineageId: 'lineage-1',
      kind: FindingPlacementKind.Summary,
      path: 'src/service.ts',
    },
    providerVoteKeys: ['codex/account-1'],
    observationIds: ['observation-1'],
    firstSeenHeadSha: '0'.repeat(40),
    sourceHeadSha: '1'.repeat(40),
    blocking: false,
    ...overrides,
  };
}

function revisionFile() {
  return {
    path: 'src/service.ts',
    status: RevisionFileStatus.Modified,
    patch: '@@ -1 +1,2 @@\n const safe = true;\n+dangerous();',
  };
}

function diff(): string {
  return [
    'diff --git a/src/service.ts b/src/service.ts',
    '--- a/src/service.ts',
    '+++ b/src/service.ts',
    '@@ -1 +1,2 @@',
    ' const safe = true;',
    '+dangerous();',
  ].join('\n');
}
