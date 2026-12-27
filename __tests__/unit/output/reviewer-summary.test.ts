import { Deduplicator } from '../../../src/analysis/deduplicator';
import {
  limitReviewerPostedMarkdown,
  markReviewSummaryIncomplete,
  renderReviewerLifecycleMarkdown,
  renderReviewerSummaryMarkdown,
  resolveReviewerSummaryLocale,
  reviewerSummaryCopy,
} from '../../../src/output/reviewer-summary';
import { normalizeOcrFindings } from '../../../src/review-orchestration/infrastructure/ocr-review-normalization';

// The fix prompt is fenced plain text by design; markup-safety contracts
// cover everything else, and the prompt has its own fence tests.
const withoutFixPrompt = (markdown: string) =>
  markdown.replace(/\n<details>\n<summary>🤖[\s\S]*?\n<\/details>\n?/u, '\n');
const renderWithoutFixPrompt = (
  input: Parameters<typeof renderReviewerSummaryMarkdown>[0]
) => withoutFixPrompt(renderReviewerSummaryMarkdown(input));

describe('reviewer summary markdown', () => {
  const metrics = {
    totalFindings: 1,
    critical: 0,
    major: 1,
    minor: 0,
    providersUsed: 1,
    providersSuccess: 1,
  };

  const headSha = 'a'.repeat(40);
  const riskChange = {
    headSha,
    paths: ['src/component.ts'],
    files: 1,
    lines: 8,
    complete: true,
  };
  const coverage = {
    complete: true,
    totalFiles: 1,
    reviewedFiles: 1,
    unreviewedFiles: 0,
    mode: 'full',
    limitations: [],
  };
  const cleanRiskInput = {
    language: 'English',
    findings: [],
    metrics: { ...metrics, totalFindings: 0, major: 0 },
    coverage,
    riskChange,
    bannerBaseUrl: 'https://reviewrouter.example',
  };

  it('publishes two commit-bound indicators and keeps an unassessed security risk unknown', () => {
    const markdown = renderReviewerSummaryMarkdown(cleanRiskInput);
    expect(markdown).toContain('merge=1&amp;security=unknown');
    expect(markdown).not.toContain('/review-risk/v1.svg');
    expect(markdown.match(/<img /g)).toHaveLength(1);
    expect(markdown).toContain('**Merge risk:** Minimal · level 1 of 5');
    expect(markdown).toContain('**Security risk:** Insufficient evidence');
    expect(markdown).toContain(
      'Reviewed commit: `' + headSha.slice(0, 12) + '`'
    );
    expect(
      renderReviewerSummaryMarkdown({
        ...cleanRiskInput,
        bannerBaseUrl: 'http://untrusted.example',
      })
    ).toContain('**Merge risk:** Minimal · level 1 of 5');
    expect(
      renderReviewerSummaryMarkdown({
        ...cleanRiskInput,
        reviewInfo: { headSha: 'b'.repeat(40) },
      })
    ).not.toContain('merge=');
  });

  it('replaces the standalone risk image when oversized coverage is downgraded', () => {
    const summary = renderReviewerSummaryMarkdown({
      ...cleanRiskInput,
      coverage: { ...coverage, totalFiles: 10000 },
    });
    expect(summary).toContain('/review-risk/v1.svg?merge=1&security=unknown');
    expect(summary).not.toContain('/review-banner/v1.svg');

    const incomplete = markReviewSummaryIncomplete({
      summary,
      language: 'English',
      preliminaryFindingCount: 0,
      reviewedHeadSha: headSha,
      bannerBaseUrl: cleanRiskInput.bannerBaseUrl,
    });
    expect(incomplete.match(/\/review-risk\/v1\.svg/g)).toHaveLength(1);
    expect(incomplete).toContain(
      '/review-risk/v1.svg?merge=unknown&security=unknown'
    );
    expect(incomplete).not.toContain('merge=1');
  });

  it('does not derive a reassuring level from partial review or diff coverage', () => {
    const partialReviews = [
      { ...cleanRiskInput, coverage: { ...coverage, complete: false } },
      { ...cleanRiskInput, riskChange: { ...riskChange, complete: false } },
    ];
    for (const input of partialReviews) {
      const markdown = renderReviewerSummaryMarkdown(input);
      expect(markdown).toContain('merge=unknown&amp;security=unknown');
      expect(markdown).toContain('review or diff coverage is incomplete');
    }

    const markedIncomplete = markReviewSummaryIncomplete({
      summary: renderReviewerSummaryMarkdown(cleanRiskInput)
        .replace('security=unknown', 'security=4')
        .replace(headSha.slice(0, 12), 'b'.repeat(12)),
      language: 'English',
      preliminaryFindingCount: 0,
      reviewedHeadSha: headSha,
      bannerBaseUrl: cleanRiskInput.bannerBaseUrl,
    });
    expect(markedIncomplete).toContain('**Merge risk:** Insufficient evidence');
    expect(markedIncomplete).toContain('merge=unknown&amp;security=unknown');
    expect(markedIncomplete).toContain(
      'Reviewed commit: `' + headSha.slice(0, 12) + '`'
    );
    expect(markedIncomplete).not.toContain('security=4');
    expect(markedIncomplete).not.toContain('/review-risk/v1.svg');
    expect(markedIncomplete).not.toContain('b'.repeat(12));
    expect(markedIncomplete).not.toContain('merge=1');
  });

  it('explains explicit security evidence at its location on the reviewed commit', () => {
    const finding = {
      severity: 'major' as const,
      category: 'security',
      file: 'src/component.ts',
      title: 'Missing tenant check',
      message: 'Lookup needs a tenant filter.',
      line: 12,
    };
    const input = {
      ...cleanRiskInput,
      metrics,
      findings: [finding],
      source: {
        repositoryHtmlUrl: 'https://github.com/example/repo',
        headSha,
        availablePaths: [finding.file],
      },
      currentRiskFindings: [finding],
    };
    const markdown = renderReviewerSummaryMarkdown(input);
    expect(markdown).toContain('merge=3&amp;security=4');
    expect(markdown).toContain('**Security risk:** High · level 4 of 5');
    expect(markdown.split('<summary>Why these levels?</summary>')[1]).toContain(
      `https://github.com/example/repo/blob/${headSha}/src/component.ts#L12`
    );
    expect(
      renderReviewerSummaryMarkdown({
        ...input,
        currentRiskFindings: [{ ...finding, file: 'src/previous.ts' }],
      })
    ).toContain('security=unknown');
  });

  it('uses the security contributor severity regardless of aggregate finding order', () => {
    const correctness = {
      severity: 'critical' as const,
      file: 'src/component.ts',
      title: 'Missing tenant check',
      message: 'Lookup needs a tenant filter.',
      line: 12,
    };
    const security = {
      ...correctness,
      severity: 'minor' as const,
      category: ' Security ',
    };
    for (const input of [
      [correctness, security],
      [security, correctness],
    ]) {
      const findings = new Deduplicator().dedupe(input);
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe('critical');
      expect(
        renderReviewerSummaryMarkdown({
          ...cleanRiskInput,
          currentRiskFindings: findings,
        })
      ).toContain('security=3');
    }
  });

  it('includes accepted file-level security evidence without claiming an inline anchor', () => {
    const markdown = renderReviewerSummaryMarkdown({
      ...cleanRiskInput,
      source: {
        repositoryHtmlUrl: 'https://github.com/example/repo',
        headSha,
        availablePaths: ['src/component.ts'],
      },
      currentRiskFindings: [
        {
          file: 'src/component.ts',
          title: 'File-level security concern',
          message: 'The changed module exposes a private setting.',
          line: 0,
          category: 'security',
          severity: 'critical',
        },
      ],
    });
    expect(markdown).toContain('security=5');
    expect(markdown).toContain(
      `https://github.com/example/repo/blob/${headSha}/src/component.ts)`
    );
    expect(markdown).not.toContain('src/component.ts#L');
  });

  it('maps dashboard language names onto summary locales', () => {
    expect(resolveReviewerSummaryLocale(undefined)).toBe('en');
    expect(resolveReviewerSummaryLocale('English')).toBe('en');
    expect(resolveReviewerSummaryLocale('Russian')).toBe('ru');
    expect(resolveReviewerSummaryLocale('Русский')).toBe('ru');
    expect(resolveReviewerSummaryLocale('Ukrainian')).toBe('uk');
  });

  it('keeps the summary scannable while retaining full finding text for agents', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [
        {
          severity: 'major',
          title: 'Auth bypass',
          message: 'The query no longer filters by email.',
          file: 'src/auth.ts',
          line: 44,
          suggestion: 'return deny();',
        },
      ],
    });

    expect(markdown).not.toContain('# ReviewRouter');
    expect(markdown).not.toContain('## Summary');
    expect(markdown).not.toContain('## Findings');
    expect(markdown).toContain('Performance Metrics');
    expect(markdown).toContain('<!-- reviewrouter:review-status:complete -->');
    expect(markdown).toContain('🟡 **1 major**');
    expect(markdown).not.toContain('0 critical');
    expect(markdown).not.toContain('0 minor');
    expect(markdown).toContain(
      '- **major · Auth bypass** · <code>src/auth.ts:44</code>'
    );
    expect(markdown).toContain('The query no longer filters by email.');
    expect(markdown).toContain('**Location:** <code>src/auth.ts:44</code>');
    expect(markdown).toContain('**Fix**');
    expect(markdown).toContain('return deny();');
    expect(markdown).not.toContain('Review complete');
  });

  it('neutralizes nested details markup so later findings stay visible', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics: {
        totalFindings: 2,
        critical: 0,
        major: 2,
        minor: 0,
        providersUsed: 1,
        providersSuccess: 1,
      },
      findings: [
        {
          severity: 'major',
          title: 'First',
          message:
            'hello <details><summary>trap</summary> hidden </details> more',
          file: 'a.ts',
          line: 1,
        },
        {
          severity: 'major',
          title: 'Second',
          message: 'still visible',
          file: 'b.ts',
          line: 2,
        },
      ],
    });

    expect(markdown).toContain(
      '&lt;details&gt;&lt;summary&gt;trap&lt;/summary&gt;'
    );
    expect(markdown).toContain('- **major · Second** · <code>b.ts:2</code>');
    expect(markdown).toContain('still visible');
    expect(markdown.match(/<details>/g)?.length).toBe(
      markdown.match(/<\/details>/g)?.length
    );
  });

  it('keeps details tags balanced when the posted body is truncated', () => {
    const markdown = limitReviewerPostedMarkdown(
      [
        '<details>',
        '<summary>first</summary>',
        '',
        'ok',
        '',
        '</details>',
        '',
        '<details>',
        '<summary>second starts',
      ].join('\n'),
      80
    );

    expect(markdown).toContain('[truncated]');
    expect(markdown).not.toContain('second starts');
    expect(markdown.match(/<details>/g)?.length ?? 0).toBe(
      markdown.match(/<\/details>/g)?.length ?? 0
    );
  });

  it('keeps details tags balanced when many large findings hit the size cap', () => {
    const findings = Array.from({ length: 40 }, (_, index) => ({
      severity: 'minor' as const,
      title: `Finding ${index + 1}`,
      message: 'x'.repeat(2_400),
      file: `src/f${index + 1}.ts`,
      line: index + 1,
    }));
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics: {
        totalFindings: findings.length,
        critical: 0,
        major: 0,
        minor: findings.length,
        providersUsed: 1,
        providersSuccess: 1,
      },
      findings,
    });

    expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThanOrEqual(60_000);
    expect(markdown).toContain('<!-- reviewrouter:review-status:complete -->');
    expect(markdown.match(/<details>/g)?.length ?? 0).toBe(
      markdown.match(/<\/details>/g)?.length ?? 0
    );
  });

  it('keeps planned provider counts separate from unknown measurements', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
    });
    expect(markdown).toContain('| Providers | 1/1 |');
    expect(markdown).not.toContain('| Duration |');
    expect(markdown).not.toContain('| Tokens |');
    expect(markdown).not.toContain('| Cost |');
    expect(markdown).not.toContain('OAuth subscription');
  });

  it('marks the status block incomplete without rewriting localized section headings', () => {
    for (const language of [
      'en',
      'ru',
      'uk',
      'es',
      'pt',
      'fr',
      'de',
      'it',
      'zh',
      'ja',
      'ko',
    ]) {
      const original = renderReviewerSummaryMarkdown({
        language,
        metrics,
        findings: [],
      });
      const revised = markReviewSummaryIncomplete({
        summary: original,
        language,
        preliminaryFindingCount: 1,
      });
      expect(revised).toContain(
        '<!-- reviewrouter:review-status:incomplete -->'
      );
      expect(revised).not.toContain(
        '<!-- reviewrouter:review-status:complete -->'
      );
      expect(revised.split('<!-- reviewrouter:summary-status -->')[0]).toBe(
        original
          .replace('review-status:complete', 'review-status:incomplete')
          .split('<!-- reviewrouter:summary-status -->')[0]
      );
    }
  });

  it('explains the concrete cause of an incomplete review in plain language', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics: {
        totalFindings: 0,
        critical: 0,
        major: 0,
        minor: 0,
        providersUsed: 1,
        providersSuccess: 0,
      },
      findings: [],
      incomplete: true,
      incompleteCauses: ['attempt_budget_exhausted', 'deadline_reached'],
    });

    expect(markdown).toContain('**Why the review is incomplete:**');
    expect(markdown).toContain(
      'The review provider did not return a result we could use'
    );
    expect(markdown).toContain(
      'The review ran out of its execution time budget'
    );
    expect(markdown).not.toContain('attempt_budget_exhausted');
  });

  it.each(['request_outcome_unknown', 'upstream_failure_unknown'] as const)(
    'does not report an unconfirmed provider request as a confirmed failure: %s',
    (providerFailure) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'English',
        metrics: { ...metrics, providersUsed: 2, providersSuccess: 0 },
        findings: [],
        incomplete: true,
        providerFailure,
      });
      expect(markdown).not.toContain('2 of 2 review providers failed');
      expect(markdown).toContain('ReviewRouter did not retry automatically');
      expect(markdown).toContain('The earlier request may still be running');
      expect(markdown).toContain('does not approve the changes');
      expect(markdown).toContain('| Providers | 0/2 |');
    }
  );

  it('still reports the provider failure count for a confirmed failure', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics: { ...metrics, providersUsed: 1, providersSuccess: 0 },
      findings: [],
      incomplete: true,
      providerFailure: 'upstream_failure',
    });
    expect(markdown).toContain('1 of 1 review providers failed');
  });

  it.each(['en', 'ru', 'uk', 'es', 'pt', 'fr', 'de', 'it', 'zh', 'ja', 'ko'])(
    'does not label an unknown request as a provider failure in %s',
    (language) => {
      const markdown = renderReviewerSummaryMarkdown({
        language,
        metrics: { ...metrics, providersUsed: 1, providersSuccess: 0 },
        findings: [],
        incomplete: true,
        providerFailure: 'request_outcome_unknown',
      });
      expect(markdown).not.toContain(
        reviewerSummaryCopy(language).providerFailures(1, 1)
      );
      expect(markdown).toContain('The request may have reached the provider.');
    }
  );

  it('keeps the count when an unknown notice is not rendered on a complete review', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics: { ...metrics, providersUsed: 2, providersSuccess: 1 },
      findings: [],
      incomplete: false,
      providerFailure: 'request_outcome_unknown',
    });
    expect(markdown).toContain('1 of 2 review providers failed');
  });

  it('keeps the attempt-budget explanation cause-neutral without claiming retries in every locale', () => {
    for (const language of [
      'en',
      'ru',
      'uk',
      'es',
      'pt',
      'fr',
      'de',
      'it',
      'zh',
      'ja',
      'ko',
    ]) {
      const copy = reviewerSummaryCopy(language);
      expect(copy.incompleteCauses.attempt_budget_exhausted).not.toMatch(
        /usually|обычно|зазвичай|normalmente|général|normalerweise|di solito|通常|보통/i
      );
      expect(copy.incompleteCauses.attempt_budget_exhausted).not.toMatch(
        /retr(?:y|ies)|исчерп|вичерп|agotó|esgotou|épuis|aufgebraucht|esaurito|重试|再試行|재시도/i
      );
    }
  });

  it.each(['en', 'ru', 'uk', 'es', 'pt', 'fr', 'de', 'it', 'zh', 'ja', 'ko'])(
    'renders finite review phase causes in %s without exposing codes',
    (language) => {
      const causes = [
        'review_main_incomplete',
        'review_round_incomplete',
        'review_phase_incomplete',
      ] as const;
      const copy = reviewerSummaryCopy(language);
      const markdown = renderReviewerSummaryMarkdown({
        language,
        metrics,
        findings: [],
        incomplete: true,
        incompleteCauses: causes,
      });
      for (const cause of causes) {
        expect(copy.incompleteCauses[cause].length).toBeGreaterThan(0);
        expect(markdown).toContain(copy.incompleteCauses[cause]);
        expect(markdown).not.toContain(cause);
      }
    }
  );

  it('keeps machine limitation tokens out of the posted summary', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      incomplete: true,
      incompleteCauses: ['deadline_reached'],
      coverage: {
        complete: false,
        totalFiles: 2,
        reviewedFiles: 1,
        unreviewedFiles: 1,
        mode: 'full',
        limitations: [
          'work_slot_exhausted:slot-1',
          'coverage_manifest_missing:slot-2',
          'A required file was not reviewed.',
        ],
        fullDiffFiles: 1,
        compactedFiles: 0,
        metadataOnlyFiles: 0,
        skippedFiles: 1,
        agenticContext: true,
      },
    });

    expect(markdown).not.toMatch(/work\\?_slot\\?_exhausted/);
    expect(markdown).not.toMatch(/coverage\\?_manifest\\?_missing/);
    expect(markdown).toContain('A required file was not reviewed.');
  });

  it('finishes the scope table before incomplete coverage details', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 2,
        reviewedFiles: 1,
        unreviewedFiles: 1,
        mode: 'full',
        limitations: ['A required file was not reviewed.'],
        fullDiffFiles: 1,
        compactedFiles: 0,
        metadataOnlyFiles: 0,
        skippedFiles: 1,
        agenticContext: true,
      },
    });

    expect(markdown).toContain(
      [
        '| Review mode | full |',
        '| Full diff in prompt | 1 |',
        '| Compacted in prompt | 0 |',
        '| Metadata-only or trimmed | 0 |',
        '| Skipped before LLM review | 1 |',
        '| Agentic context | ✓ |',
        '',
        '### Coverage not completed',
        '',
        '- A required file was not reviewed.',
      ].join('\n')
    );
  });

  it('explains policy-excluded files without changing completed coverage', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: true,
        totalFiles: 1,
        reviewedFiles: 0,
        unreviewedFiles: 0,
        mode: 'full',
        limitations: [],
      },
    });

    expect(markdown).toContain('| Files reviewed | 0/1 |');
    expect(markdown).toContain('| Not reviewed | 0 |');
    expect(markdown).toContain('| Excluded by review policy | 1 |');
    expect(markdown).toContain('<!-- reviewrouter:review-status:complete -->');
    expect(markdown).not.toContain('### Coverage not completed');
  });

  it('keeps missing coverage distinct from policy exclusions', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 5,
        reviewedFiles: 2,
        unreviewedFiles: 1,
        mode: 'full',
        limitations: ['A required file was not reviewed.'],
      },
    });

    expect(markdown).toContain('| Files reviewed | 2/5 |');
    expect(markdown).toContain('| Not reviewed | 1 |');
    expect(markdown).toContain('| Excluded by review policy | 2 |');
    expect(markdown).toContain(
      '<!-- reviewrouter:review-status:incomplete -->'
    );
    expect(markdown).toContain('A required file was not reviewed.');
  });

  it('does not label unchanged incremental files as excluded by policy', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: true,
        totalFiles: 5,
        reviewedFiles: 2,
        unreviewedFiles: 0,
        mode: 'incremental',
        limitations: [],
      },
    });

    expect(markdown).toContain('| Files reviewed | 2/5 |');
    expect(markdown).toContain('| Review mode | incremental |');
    expect(markdown).not.toContain('| Excluded by review policy |');
    expect(markdown).toContain('<!-- reviewrouter:review-status:complete -->');
  });

  it('lists reviewed and not-reviewed files in the incomplete coverage manifest', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 4,
        reviewedFiles: 3,
        unreviewedFiles: 1,
        mode: 'full',
        limitations: ['A required file was not reviewed.'],
        files: [
          { path: 'src/full-1.ts', status: 'full' },
          { path: 'src/full-2.ts', status: 'full' },
          {
            path: 'src/compacted.ts',
            status: 'compacted',
            reason: 'summary-only content in prompt',
          },
          {
            path: 'src/missed.ts',
            status: 'unreviewed',
            reason: 'no review work slot covered this file',
          },
        ],
      },
    });

    expect(markdown).toContain('### File coverage');
    expect(markdown).toContain('- <code>src/full-1.ts</code> - full');
    expect(markdown).toContain('- <code>src/full-2.ts</code> - full');
    expect(markdown).toContain(
      '- <code>src/compacted.ts</code> - compacted — summary-only content in prompt'
    );
    expect(markdown).toContain(
      '- <code>src/missed.ts</code> - unreviewed — no review work slot covered this file'
    );
    // Gaps surface before fully reviewed files.
    expect(markdown.indexOf('- <code>src/missed.ts</code>')).toBeLessThan(
      markdown.indexOf('- <code>src/full-1.ts</code>')
    );
    expect(markdown.indexOf('- <code>src/compacted.ts</code>')).toBeLessThan(
      markdown.indexOf('- <code>src/full-1.ts</code>')
    );
  });

  it('reports manifest overflow instead of dropping coverage lines silently', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 120,
        reviewedFiles: 120,
        unreviewedFiles: 0,
        mode: 'full',
        limitations: ['A required file was not reviewed.'],
        files: Array.from({ length: 120 }, (_, index) => ({
          path: `src/file-${String(index).padStart(3, '0')}.ts`,
          status: 'full',
        })),
      },
    });

    expect(markdown).toContain('- <code>src/file-000.ts</code> - full');
    expect(markdown).toContain('- <code>src/file-099.ts</code> - full');
    expect(markdown).not.toContain('- <code>src/file-100.ts</code> - full');
    expect(markdown).toContain('20 more files not shown.');
  });

  it('flags truncated non-full coverage lines in complete reports', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: true,
        totalFiles: 120,
        reviewedFiles: 120,
        unreviewedFiles: 0,
        mode: 'full',
        limitations: [],
        files: Array.from({ length: 120 }, (_, index) => ({
          path: `src/file-${String(index).padStart(3, '0')}.ts`,
          status: 'compacted',
          reason: 'summary-only content in prompt',
        })),
      },
    });

    expect(markdown).toContain('- <code>src/file-000.ts</code> - compacted');
    expect(markdown).not.toContain(
      '- <code>src/file-100.ts</code> - compacted'
    );
    expect(markdown).toContain('20 more files not shown.');
  });

  it('keeps the coverage block intact when manifest lines would exceed the summary byte budget', () => {
    const longPath = `src/${'a'.repeat(180)}.ts`;
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 300,
        reviewedFiles: 100,
        unreviewedFiles: 200,
        mode: 'full',
        limitations: Array.from(
          { length: 200 },
          (_, index) =>
            `path_coverage:src/${'b'.repeat(170)}-${String(index).padStart(3, '0')}.ts:metadata_only`
        ),
        files: Array.from({ length: 100 }, (_, index) => ({
          path: longPath.replace(
            '.ts',
            `-${String(index).padStart(3, '0')}.ts`
          ),
          status: 'metadata-only' as const,
          reason: 'metadata-only content in prompt',
        })),
      },
    });

    // The byte cap must fall between manifest lines, never inside the
    // coverage <details> block, or the whole block is dropped.
    expect(Buffer.byteLength(markdown, 'utf8')).toBeLessThanOrEqual(60_000);
    expect(markdown).toContain('| Files reviewed | 100/300 |');
    expect(markdown).toContain('### File coverage');
    expect(markdown).toContain('more files not shown.');
    expect(markdown).toContain('</details>');
  });

  it('neutralizes html and markdown breakout in manifest file paths', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'English',
      metrics,
      findings: [],
      coverage: {
        complete: false,
        totalFiles: 1,
        reviewedFiles: 0,
        unreviewedFiles: 1,
        mode: 'full',
        limitations: [],
        files: [
          {
            path: 'src/evil`<img src=x onerror=alert(1)>@mention\n- fake item.ts',
            status: 'unreviewed',
            reason: 'no review work slot covered this file',
          },
        ],
      },
    });

    expect(markdown).not.toContain('<img');
    expect(markdown).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(markdown).not.toMatch(/(^|[\s>])@mention/m);
    expect(markdown).not.toMatch(/^- fake item/m);
    expect(markdown).not.toContain('`src/evil');
  });

  it.each([
    ['English', '**1 more file not shown.**'],
    ['Russian', '**Ещё 1 файл не показано.**'],
    ['Ukrainian', '**Ще 1 файл не показано.**'],
    ['Spanish', '**1 archivo más no se muestra.**'],
    ['Portuguese', '**Mais 1 arquivo não exibido.**'],
    ['French', '**1 fichier supplémentaire non affiché.**'],
    ['German', '**1 weitere Datei wird nicht angezeigt.**'],
    ['Italian', '**1 file aggiuntivo non mostrato.**'],
  ])(
    'uses singular file wording when one manifest line is hidden: %s',
    (language, expected) => {
      expect(reviewerSummaryCopy(language).moreFiles(1)).toBe(expected);
    }
  );

  it.each([
    { totalFiles: 1, reviewedFiles: 1, unreviewedFiles: 0 },
    { totalFiles: 2, reviewedFiles: 1, unreviewedFiles: 1 },
    { totalFiles: 0, reviewedFiles: 0, unreviewedFiles: 0 },
    { totalFiles: 1, reviewedFiles: 2, unreviewedFiles: 0 },
    { totalFiles: Infinity, reviewedFiles: 0, unreviewedFiles: 0 },
    { totalFiles: 1, reviewedFiles: NaN, unreviewedFiles: 0 },
    { totalFiles: 1, reviewedFiles: -1, unreviewedFiles: 0 },
    { totalFiles: 1, reviewedFiles: 0, unreviewedFiles: -1 },
    { totalFiles: 1.5, reviewedFiles: 0, unreviewedFiles: 0 },
    {
      totalFiles: Number.MAX_SAFE_INTEGER + 1,
      reviewedFiles: 0,
      unreviewedFiles: 0,
    },
  ])(
    'does not invent policy exclusions for zero or invalid residuals: %j',
    (counts) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'English',
        metrics,
        findings: [],
        coverage: { ...counts, complete: true, mode: 'full', limitations: [] },
      });

      expect(markdown).not.toContain('| Excluded by review policy |');
    }
  );

  it('renders historical lifecycle leftovers as expandable details', () => {
    const markdown = renderReviewerLifecycleMarkdown({
      language: 'Russian',
      lines: [
        {
          kind: 'resolved',
          title: 'Старый баг',
          message: 'Больше не воспроизводится.',
          locationLabel: 'src/old.ts:3',
        },
      ],
    });

    expect(markdown).toContain(
      '<summary>снято · src/old.ts:3 · Старый баг</summary>'
    );
    expect(markdown).toContain('Больше не воспроизводится.');
  });
});

describe('compact summary publication contract', () => {
  const metrics = {
    totalFindings: 1,
    critical: 1,
    major: 0,
    minor: 0,
    providersUsed: 1,
    providersSuccess: 1,
  };
  const finding = {
    severity: 'critical' as const,
    title: 'Guard the tenant boundary',
    message: 'The tenant filter is missing. Requests can read another tenant.',
    file: 'src/auth.ts',
    line: 44,
  };
  // Severity groups are the scannable layer; everything else is optional.
  const outsideDetails = (markdown: string) =>
    markdown
      .replace(/<details>\n<summary>[🔴🟡🔵][^\n]*<\/summary>\n/gu, '')
      .replace(/<details>[\s\S]*?<\/details>/g, '');

  it('joins rechecked history by stable identity and keeps unknown history neutral', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [
        { ...finding, lineageId: 'new', title: 'New defect' },
        {
          ...finding,
          lineageId: 'prior',
          previous: true,
          title: 'Reconfirmed defect',
        },
        {
          ...finding,
          lineageId: 'changed',
          previous: true,
          title: 'Changed defect',
        },
      ],
      lifecycle: [
        {
          lineageId: 'prior',
          kind: 'active',
          title: 'Reconfirmed defect',
          message: 'Same occurrence in history.',
          locationLabel: 'src/auth.ts:44',
        },
        {
          kind: 'active',
          title: 'Legacy finding without a detailed counterpart',
          message: 'Still valid.',
          locationLabel: 'src/legacy.ts:2',
        },
        {
          lineageId: 'inconclusive',
          kind: 'uncertain',
          title: 'Previous inconclusive result',
          message:
            'The provider attempted revalidation but could not establish a result.',
          locationLabel: 'src/old.ts:3',
        },
        {
          lineageId: 'unattempted',
          kind: 'carried',
          title: 'Previous finding outside scope',
          message: 'Not attempted in this run.',
          locationLabel: 'src/other.ts:4',
        },
      ],
    });
    const visible = outsideDetails(markdown);
    const rechecked = visible
      .split('### 3 previous issues rechecked')[1]
      .split('### 2 previous issues not verified')[0];
    expect(visible).toContain('### 1 new');
    expect(visible.match(/Reconfirmed defect/g)).toHaveLength(1);
    expect(visible.match(/### 3 previous issues rechecked/g)).toHaveLength(1);
    expect(rechecked).toContain('Changed defect');
    expect(rechecked).toContain(
      'Legacy finding without a detailed counterpart'
    );
    expect(visible).toContain('### 2 previous issues not verified');
    expect(visible).toContain('Previous inconclusive result');
    expect(visible).toContain('Previous finding outside scope');
    expect(visible).not.toMatch(
      /needs attention|not rechecked|carried, not revalidated/
    );
    expect(markdown).toContain(
      'The provider attempted revalidation but could not establish a result.'
    );
    expect(markdown).toContain('Not attempted in this run.');
  });

  it('compacts an OCR paragraph-derived title without repeating it or changing the finding', () => {
    const message =
      'The `* line.quantity` factor was dropped, so the subtotal only sums unit prices. ' +
      'Any cart line with `quantity > 1` will be undercharged. ' +
      'Restore the multiplier so `total + line.price * line.quantity` preserves the cart contract. ' +
      'The existing test expects two units at twelve and three units at five to total thirty-nine. '.repeat(
        5
      );
    const normalized = normalizeOcrFindings({
      comments: [
        {
          path: 'src/cart.js',
          content: message,
          severity: 'critical',
          category: 'correctness',
          existingCode: null,
          suggestionCode: null,
          startLine: null,
          endLine: null,
        },
      ],
      headFiles: new Map(),
    }).findings[0];
    const original = JSON.stringify(normalized);
    expect(normalized.title).toHaveLength(512);
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [normalized],
    });
    const visible = outsideDetails(markdown);
    const headline = visible
      .split('\n')
      .find((line) => line.startsWith('- **critical'))!;
    expect(headline).toContain(
      'The \\* line.quantity factor was dropped, so the subtotal only sums unit prices.'
    );
    expect(headline).not.toContain('undercharged');
    expect(visible.match(/factor was dropped/g)).toHaveLength(1);
    expect(visible).toContain(
      'Any cart line with quantity &gt; 1 will be undercharged.'
    );
    expect(visible).toContain('total + line.price \\* line.quantity');
    expect(visible).not.toContain('`');
    expect(markdown).toContain(normalized.message);
    expect(JSON.stringify(normalized)).toBe(original);
  });

  it('starts the preview at a complete sentence after a long derived title', () => {
    const message =
      '`Math.round` rounds ties toward +Infinity, so tie cases are asymmetric between charges and credits: `Math.round(0.5) === 1` but `Math.round(-0.5) === -0`. For example, `calculateTax(1, 0.5)` returns `0.01` while `calculateTax(-1, 0.5)` returns `0` instead of `-0.01`.';
    const normalized = normalizeOcrFindings({
      comments: [
        {
          path: 'src/tax.js',
          content: message,
          severity: 'low',
          category: 'bug',
          existingCode: null,
          suggestionCode: null,
          startLine: null,
          endLine: null,
        },
      ],
      headFiles: new Map(),
    }).findings[0];
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics: { ...metrics, critical: 0, minor: 1 },
      findings: [normalized],
    });
    const visible = outsideDetails(markdown);
    expect(visible).toContain('Math.round rounds ties toward +Infinity');
    expect(visible).not.toMatch(/\n\n1 but/);
    expect(visible).toContain('\n\nFor example, calculateTax');
    expect(markdown).toContain(message);
  });

  it.each([
    ['the status !== paid check', 'the status !== paid check'],
    ['the `status !== paid` check', 'the status !== paid check'],
    ['the `error! Retry` label', 'the error! Retry label'],
  ])('keeps %s whole in a derived summary headline', (expression, plain) => {
    const title = `Inverting ${plain} allows failed payments. Use the success-only condition.`;
    const message = `Inverting ${expression} allows failed payments. Use the success-only condition.`;
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, title, message }],
    });
    const visible = outsideDetails(markdown);

    expect(visible).toContain(`Inverting ${plain} allows failed payments.**`);
    expect(visible).toContain('\n\nUse the success-only condition.');
  });

  it.each(['en', 'zh'])(
    'bounds independent long titles at word boundaries in %s without dropping the body',
    (language) => {
      const title =
        language === 'zh'
          ? '安全检查'.repeat(80)
          : 'Check the authorization boundary before reading tenant data '.repeat(
              8
            );
      const markdown = renderReviewerSummaryMarkdown({
        language,
        metrics,
        findings: [{ ...finding, title }],
      });
      const headline = outsideDetails(markdown)
        .split('\n')
        .find((line) => line.startsWith('- **critical'))!;
      const displayed = headline.split('critical · ')[1].split('**')[0];
      expect(Array.from(displayed).length).toBeLessThanOrEqual(120);
      expect(displayed).toMatch(/…$/);
      expect(title.startsWith(displayed.slice(0, -1))).toBe(true);
      if (language === 'en') expect(title[displayed.length - 1]).toMatch(/\s/);
      expect(outsideDetails(markdown)).toContain(finding.message);
      const lifecycleLine = {
        kind: 'carried' as const,
        title,
        message: finding.message,
        locationLabel: 'src/auth.ts:44',
      };
      const carried = renderReviewerSummaryMarkdown({
        language,
        metrics,
        findings: [],
        lifecycle: [lifecycleLine],
      });
      expect(outsideDetails(carried)).not.toContain(title);
      expect(carried).toContain(title);
      expect(
        renderReviewerLifecycleMarkdown({ language, lines: [lifecycleLine] })
      ).toContain(displayed);
    }
  );

  it('recognizes a title derived from the first physical line of soft-wrapped prose', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [
        {
          ...finding,
          title: 'The quantity multiplier was dropped',
          message:
            'The quantity multiplier was dropped\nfrom the subtotal calculation. Restore it for multi-unit carts.',
        },
      ],
    });
    const visible = outsideDetails(markdown);
    expect(visible.match(/quantity multiplier was dropped/g)).toHaveLength(1);
    expect(visible).toContain('calculation.**');
    expect(visible).toContain('\n\nRestore it for multi-unit carts.');
  });

  it('keeps preview code operators readable while escaping HTML and unmatched delimiters', () => {
    const message =
      'Use `Promise<void>` and ``a`b`` when `total * quantity > 1 && ready`. Escape <img src=x> and unmatched ` safely.';
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, message }],
    });
    const visible = outsideDetails(markdown);
    expect(visible).toContain('Use Promise&lt;void&gt; and a\\`b when total');
    expect(visible).toContain('Promise&lt;void&gt;');
    expect(visible).toContain('a\\`b');
    expect(visible).toContain('total \\* quantity &gt; 1 &amp;&amp; ready');
    expect(visible).toContain('unmatched \\` safely');
    expect(visible).not.toContain('<img');
    expect(markdown).toContain('`Promise<void>`');
  });

  it.each([
    ['# injected heading', '\\# injected heading'],
    ['---', '\\---'],
    ['1. injected list', '1\\. injected list'],
  ])(
    'keeps code-only preview text from becoming a Markdown block: %s',
    (code, escaped) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, message: `\`${code}\`` }],
      });
      expect(outsideDetails(markdown)).toContain(`\n\n${escaped}`);
    }
  );

  it('shows a bounded ordinary paragraph and retains the full original body and fix', () => {
    const paragraph =
      'A request can cross tenant boundaries without this filter. '
        .repeat(60)
        .trim();
    const original = {
      ...finding,
      message: `${paragraph}\n\nSecond paragraph with the full explanation.`,
      suggestion: 'return deny();',
    };
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [original],
    });
    const visible = outsideDetails(markdown);
    const excerpt = visible
      .split('\n\n')
      .find((block) => block.startsWith('A request'))!;

    expect(excerpt.length).toBeLessThanOrEqual(320);
    expect(excerpt).toMatch(/\S…$/);
    expect(paragraph.startsWith(excerpt.slice(0, -1))).toBe(true);
    expect(markdown).toContain(paragraph);
    expect(visible).not.toContain('Second paragraph');
    expect(visible).not.toContain('return deny();');
    expect(markdown).toContain('return deny();');
    expect(original.message).toBe(
      `${paragraph}\n\nSecond paragraph with the full explanation.`
    );
  });

  it.each([
    '    const indentedCode = true;',
    '<img\n src=x onerror=alert(1)>',
    '```ts\nconst x = 1;\n```',
    '| Name | Value |\n|---|---|\n| a | b |',
    '<div>Private HTML</div>',
  ])(
    'does not turn an initial non-prose block into a preview: %s',
    (message) => {
      const markdown = renderWithoutFixPrompt({
        language: 'en',
        metrics,
        findings: [{ ...finding, message }],
      });
      const visible = outsideDetails(markdown);
      expect(visible).not.toContain('const x');
      expect(visible).not.toContain('| Name');
      expect(visible).not.toContain('Private HTML');
      expect(visible).not.toContain('indentedCode');
      expect(markdown).not.toContain('<img\n');
      expect(markdown).not.toContain('<div>');
      expect(markdown).toContain(finding.title);
    }
  );

  it('preserves indented first-block code in full finding and lifecycle details without a prose preview', () => {
    const code = '    const tenant = getTenant();\n    return tenant;';
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, message: code, suggestion: code }],
    });
    expect(outsideDetails(markdown)).not.toContain('getTenant');
    expect(markdown).toContain(`\n\n${code}\n\n**Location:**`);
    expect(markdown).toContain(`\`\`\`\n${code}\n\`\`\``);
    const lifecycle = renderReviewerLifecycleMarkdown({
      language: 'en',
      lines: [
        {
          kind: 'active',
          title: 'Previous tenant issue',
          message: code,
          locationLabel: 'src/auth.ts:44',
        },
      ],
    });
    expect(lifecycle).toContain(`\n\n${code}\n\n<code>`);
  });

  it.each([
    'Use `Promise<void>` and `<T>` with `a & b`.',
    'Use ``a`<T>`` with an exact two-backtick delimiter.',
    'Use \\```Promise<void>`` with an escaped leading backtick.',
    'Treat `<img src=x>` as literal source.',
    'Use `Promise<\nvoid>` across a soft line break.',
  ])('preserves HTML characters inside matched inline code: %s', (message) => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, message: `${message}\n\n<b>Outside HTML</b>` }],
    });
    expect(markdown).toContain(message);
    expect(markdown).toContain('&lt;b&gt;Outside HTML&lt;/b&gt;');
    const lifecycle = renderReviewerLifecycleMarkdown({
      language: 'en',
      lines: [
        {
          kind: 'active',
          title: finding.title,
          locationLabel: 'src/<T>.ts:1',
          message,
        },
      ],
    });
    expect(lifecycle).toContain(message);
    expect(lifecycle).toContain('<code>src/&lt;T&gt;.ts:1</code>');
  });

  it.each([
    '`unmatched<T> with ``another<U>',
    '\\`<b>escaped backticks</b>\\`',
    '`first<T>\n\nsecond<U>`',
    '`before\n<div>unsafe token</div>\nafter`',
    '`before\n# Heading <b>unsafe token</b>\nafter`',
    '`before<T>\n===\nafter`',
  ])('escapes HTML outside valid inline code spans: %s', (message) => {
    const markdown = renderWithoutFixPrompt({
      language: 'en',
      metrics,
      findings: [{ ...finding, message }],
    });
    const details = markdown.slice(markdown.indexOf('<details>'));
    expect(details).not.toMatch(/<(?:T|U|b|div)>/);
    expect(details).toContain('&lt;');
  });

  it('keeps disclosure neutralization and fenced code safety around inline code', () => {
    const message =
      'Use `Promise<void>` and `</details>`.\n\n```ts\nconst value: Promise<void> = task();\n```';
    const markdown = renderWithoutFixPrompt({
      language: 'en',
      metrics,
      findings: [{ ...finding, message }],
    });
    expect(markdown).toContain('Use `Promise<void>` and `&lt;/details&gt;`.');
    expect(markdown).toContain(
      '```ts\nconst value: Promise<void> = task();\n```'
    );
    expect(markdown.match(/<details>/g)?.length).toBe(
      markdown.match(/<\/details>/g)?.length
    );
  });

  it.each([
    '```bad`info\n<img src=x alt=unsafeBoundary>\n```',
    '- container\n  ```html\n  code\n<img src=x alt=unsafeBoundary>\n  ```',
    '\t```html\n<img src=x alt=unsafeBoundary>\n```',
    '- container\n  ```html\n  code\n    ```\n  <img src=x alt=unsafeBoundary>',
    '  ```html\n  code\n    ```\n  <img src=x alt=unsafeBoundary>',
    '- container\n  ```html\n  code\n```\nAfter fence <img src=x alt=unsafeBoundary>',
    '  ```html\n  code\n```\nAfter fence <img src=x alt=unsafeBoundary>',
  ])('escapes HTML beyond an invalid or dedented fence: %s', (message) => {
    const markdown = renderWithoutFixPrompt({
      language: 'en',
      metrics,
      findings: [{ ...finding, message }],
    });
    expect(markdown).not.toContain('<img src=x alt=unsafeBoundary>');
    expect(markdown).toContain('&lt;img src=x alt=unsafeBoundary&gt;');
    if (message.includes('\n```\nAfter fence'))
      expect(markdown).toContain('  code\n  ```\nAfter fence');
    if (message.includes('\n    ```\n')) {
      expect(markdown).toContain('  code\n  ```\n  &lt;img');
      const limited = limitReviewerPostedMarkdown(markdown, 350);
      expect(limited.match(/<details>/g)?.length ?? 0).toBe(
        limited.match(/<\/details>/g)?.length ?? 0
      );
      expect(Buffer.byteLength(limited)).toBeLessThanOrEqual(350);
    }
    expect(markdown.match(/<details>/g)?.length).toBe(
      markdown.match(/<\/details>/g)?.length
    );
  });

  it.each(['```ts', '~~~info`allowed'])(
    'preserves valid zero-indent fences and inline code: %s',
    (opener) => {
      const closer = opener.startsWith('`') ? '```' : '~~~';
      const message = `Use \`Promise<void>\`.\n\n${opener}\nconst html = '<img src=x>';\n${closer}`;
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, message }],
      });
      expect(markdown).toContain(message);
    }
  );

  it('closes container fences at their original indent before dedents and at EOF', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [
        {
          ...finding,
          message:
            '- container\n  ~~~html\n  <b>inside</b>\n<img src=x>\n  ~~~text\n  remaining code',
        },
      ],
    });
    expect(markdown).toContain('  <b>inside</b>\n  ~~~\n&lt;img src=x&gt;');
    expect(markdown).toContain('  remaining code\n  ~~~\n\n**Location:**');
    const limited = limitReviewerPostedMarkdown(markdown, 350);
    expect(limited.match(/<details>/g)?.length ?? 0).toBe(
      limited.match(/<\/details>/g)?.length ?? 0
    );
    expect(Buffer.byteLength(limited)).toBeLessThanOrEqual(350);
  });

  it.each([
    '```ts\nconst hiddenBlock = true;\n```',
    '~~~ts\nconst hiddenBlock = true;\n~~~',
    '   ```ts\n   const hiddenBlock = true;\n   ```',
    '```text\n---\nhiddenBlock\n```',
    '<div>hiddenBlock</div>',
    '<!-- hiddenBlock -->',
    '<script>hiddenBlock</script>',
    '<?hiddenBlock?>',
    '<![CDATA[hiddenBlock]]>',
    '<!DOCTYPE hiddenBlock>',
    '</section>hiddenBlock',
    '# hiddenBlock',
    '> hiddenBlock',
    '- hiddenBlock',
    '1. hiddenBlock',
    '***\nhiddenBlock',
  ])(
    'stops the prose preview before an adjacent Markdown block: %s',
    (block) => {
      const prose = 'Requests can cross the tenant boundary.';
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, message: `${prose}\n${block}` }],
      });
      const visible = outsideDetails(markdown);
      expect(visible).toContain(prose);
      expect(visible).not.toContain('hiddenBlock');
      expect(markdown).toContain('hiddenBlock');
      if (block.includes('```') || block.includes('~~~'))
        expect(markdown).toContain(`${prose}\n${block}`);
    }
  );

  it.each(['===', '---', '|---|---|'])(
    'does not preview text that belongs to an adjacent heading or table: %s',
    (delimiter) => {
      const message = `Non-prose block title\n${delimiter}\nhiddenBlock`;
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, message }],
      });
      expect(outsideDetails(markdown)).not.toContain('Non-prose block title');
      expect(outsideDetails(markdown)).not.toContain('hiddenBlock');
      expect(markdown).toContain(message);
    }
  );

  it('keeps soft-wrapped prose and URLs together before an adjacent block', () => {
    const prose =
      'Read the tenant contract at\nhttps://example.com/tenant-boundary';
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, message: `${prose}\n~~~ts\nhiddenBlock\n~~~` }],
    });
    expect(outsideDetails(markdown)).toContain(prose.replace('\n', ' '));
    expect(outsideDetails(markdown)).not.toContain('hiddenBlock');
    expect(markdown).toContain(prose);
  });

  it.each([
    '<https://example.com/report>',
    '< 10 requests per second',
    '<custom-note>tenant evidence</custom-note>',
  ])(
    'keeps an inline angle-bracket continuation in prose: %s',
    (continuation) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [
          { ...finding, message: `Check the limit:\n${continuation}` },
        ],
      });
      const visible = outsideDetails(markdown);
      expect(visible).toContain(
        `Check the limit: ${continuation.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}`
      );
    }
  );

  it('uses word boundaries for a CJK paragraph without spaces', () => {
    const message = '安全检查'.repeat(100);
    const markdown = renderReviewerSummaryMarkdown({
      language: 'zh',
      metrics,
      findings: [{ ...finding, message }],
    });
    const excerpt = outsideDetails(markdown)
      .split('\n\n')
      .find((block) => block.startsWith('安全'));
    // 319 available code points end halfway through 检查; preserve the whole
    // preceding word 安全 and add the ellipsis within the 320-character cap.
    expect(excerpt).toBe(`${'安全检查'.repeat(79)}安全…`);
    expect(Array.from(excerpt!).length).toBeLessThanOrEqual(320);
    expect(markdown).toContain(message);
  });

  it.each([
    'LongEnglishIdentifier'.repeat(30),
    `https://example.com/${'segment/'.repeat(80)}`,
  ])(
    'keeps an oversized indivisible identifier or URL out of the preview',
    (message) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, message }],
      });
      expect(outsideDetails(markdown)).not.toContain(message.slice(0, 24));
      expect(markdown).toContain(message);
    }
  );

  it('keeps all same-location findings in severity/stable order and uses compact previews for four findings', () => {
    const findings = [
      { ...finding, title: 'Z last', severity: 'minor' as const },
      { ...finding, title: 'B second' },
      { ...finding, title: 'A first' },
      { ...finding, title: 'C third', severity: 'major' as const },
    ];
    const markdown = renderWithoutFixPrompt({
      language: 'en',
      metrics: {
        ...metrics,
        totalFindings: 4,
        critical: 2,
        major: 1,
        minor: 1,
      },
      findings,
    });
    const visible = outsideDetails(markdown);
    expect(visible).not.toContain(finding.message);
    expect(visible.match(/<code>src\/auth.ts:44<\/code>/g)).toHaveLength(4);
    expect(visible.indexOf('A first')).toBeLessThan(
      visible.indexOf('B second')
    );
    expect(visible.indexOf('B second')).toBeLessThan(
      visible.indexOf('C third')
    );
    expect(visible.indexOf('C third')).toBeLessThan(visible.indexOf('Z last'));
    expect(markdown.match(/The tenant filter is missing/g)).toHaveLength(4);
  });

  it('reserves visible incomplete, provider, coverage and lifecycle warnings against oversized Unicode/code/evidence blocks', () => {
    const markdown = renderWithoutFixPrompt({
      language: 'en',
      metrics: { ...metrics, providersUsed: 2 },
      findings: [
        {
          ...finding,
          message: `\`\`\`ts\n${'😀'.repeat(30_000)}\n\`\`\``,
          evidence: {
            confidence: 0.9,
            badge: 'High',
            reasoning: 'я'.repeat(70_000),
          },
        },
      ],
      coverage: {
        complete: false,
        totalFiles: 3,
        reviewedFiles: 1,
        unreviewedFiles: 2,
        mode: 'full',
        limitations: ['Required auth.ts was not reviewed.'],
      },
      lifecycleAttention: true,
      lifecycleWarnings: ['A human reply requires attention.'],
      lifecycle: [
        ...Array.from({ length: 100 }, (_, index) => ({
          kind: 'active' as const,
          title: `Known previous issue ${index}: ${'Rechecked evidence '.repeat(12)}`,
          message: 'The issue was rechecked and remains valid.',
          locationLabel: 'src/prior.ts:1',
        })),
        {
          kind: 'uncertain',
          title: 'Previous authentication issue',
          message: 'Still needs a decision.',
          locationLabel: `src/${'old-'.repeat(50)}.ts:2`,
        },
      ],
    });
    const visible = outsideDetails(markdown);
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(60_000);
    expect(visible).toContain('Review incomplete');
    expect(visible).toContain('1 of 2 review providers failed.');
    expect(visible).toContain('Required auth.ts was not reviewed.');
    expect(visible).toContain('A human reply requires attention.');
    expect(visible).toContain('1 previous issue not verified');
    expect(visible).not.toContain('needs attention');
    expect(visible).toContain('Previous authentication issue');
    expect(visible).toContain('- **critical · Guard the tenant boundary**');
    expect(visible.indexOf('### 1 new')).toBeLessThan(
      visible.indexOf('### 100 previous issues rechecked')
    );
    expect(visible).toContain(
      'Full findings remain in the review JSON artifact.'
    );
    expect(markdown.match(/<details>/g)?.length ?? 0).toBe(
      markdown.match(/<\/details>/g)?.length ?? 0
    );
    expect(markdown.match(/^`{3,}/gm)?.length ?? 0).toBe(0);
  });

  it('keeps code fences balanced and all diagnostics under one unnested disclosure', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [
        {
          ...finding,
          message: 'Explanation\n\n```ts\nconst x = 1;',
          suggestion: '```\nconst y = 2;\n```',
        },
      ],
      analysis: {
        averageLikelihood: 0.5,
        consensus: 'Mixed',
        providerEstimates: { one: 0.5 },
      },
      diagram: 'graph TD\nA --> B',
      measurements: { durationSeconds: 2, tokens: 100, providers: [] },
      coverage: {
        complete: true,
        totalFiles: 1,
        reviewedFiles: 1,
        unreviewedFiles: 0,
        mode: 'full',
        limitations: [],
      },
    });
    expect(markdown.match(/<summary>Review details<\/summary>/g)).toHaveLength(
      1
    );
    const reviewDetails = markdown.slice(
      markdown.indexOf('<summary>Review details</summary>')
    );
    expect(reviewDetails).not.toContain('<details>');
    expect(reviewDetails.match(/<\/details>/g)).toHaveLength(1);
    expect(markdown).toContain('const x = 1;\n```');
    expect(markdown).toContain('````\n```\nconst y = 2;\n```\n````');
    expect(markdown).toContain('### Review Scope');
    expect(markdown).toContain('### Performance Metrics');
    expect(markdown).toContain('### AI-Generated Code Analysis');
    expect(markdown).toContain('### Impact Analysis Graph');
  });

  it('links only safe files at the reviewed head and keeps paths escaped in the fallback', () => {
    const file = "src/a #](x)' файл.ts";
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [{ ...finding, file, startLine: 40, endLine: 44 }],
      source: {
        repositoryHtmlUrl: 'https://github.com/owner/repo',
        headSha: 'a'.repeat(40),
      },
    });
    expect(markdown).toContain(
      `/blob/${'a'.repeat(40)}/src/a%20%23%5D%28x%29%27%20%D1%84%D0%B0%D0%B9%D0%BB.ts#L40-L44`
    );
    for (const source of [
      { repositoryHtmlUrl: 'javascript:alert(1)', headSha: 'a'.repeat(40) },
      { repositoryHtmlUrl: 'https://github.com/owner/repo', headSha: 'main' },
      {
        repositoryHtmlUrl: 'https://github.com/owner/repo?token=secret',
        headSha: 'a'.repeat(40),
      },
      {
        repositoryHtmlUrl: 'https://github.com/owner/repo',
        headSha: 'a'.repeat(40),
        availablePaths: [],
      },
    ]) {
      const fallback = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [finding],
        source,
      });
      expect(fallback).not.toContain('/blob/');
      expect(fallback).toContain('<code>src/auth.ts:44</code>');
    }
  });

  it.each([{ startLine: 8 }, { endLine: 12 }])(
    'uses the displayed line for a partial range: %j',
    (partial) => {
      const markdown = renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [{ ...finding, line: 10, ...partial }],
        source: {
          repositoryHtmlUrl: 'https://github.com/owner/repo',
          headSha: 'a'.repeat(40),
        },
      });
      expect(markdown).toContain(
        `[<code>src/auth.ts:10</code>](https://github.com/owner/repo/blob/${'a'.repeat(40)}/src/auth.ts#L10)`
      );
    }
  );

  it('renders truthful update counters and responsive images from the same presentation', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [finding],
      bannerBaseUrl: 'https://reviewrouter.org',
      reviewPresentation: {
        variant: 'update',
        state: 'incomplete',
        severity: { critical: 1, major: 1, minor: 0, info: 0 },
        coverage: { reviewed: 2, total: 3 },
        changes: { new: 1, resolved: 2, open: 2, unverified: 1 },
      },
    });
    expect(markdown).toContain(
      '<!-- reviewrouter:review-status:incomplete -->'
    );
    expect(markdown).toContain('## Review incomplete');
    expect(markdown).toContain(
      '1 new · 2 resolved · 1 confirmed open · 1 previous issue not verified'
    );
    expect(markdown).toContain('width="100%"');
    expect(markdown).not.toMatch(/height=|width="640"/);
    expect(markdown.match(/<source /g)).toHaveLength(1);
    expect(markdown).toContain('media="(max-width: 600px)"');
    expect(markdown).not.toContain('prefers-color-scheme');
    const urls = [...markdown.matchAll(/(?:src|srcset)="([^"]+)"/g)].map(
      (match) => new URL(match[1].replaceAll('&amp;', '&'))
    );
    expect(urls.map((url) => url.searchParams.get('layout'))).toEqual([
      'compact',
      'wide',
    ]);
    for (const url of urls) {
      expect(url.pathname).toBe('/review-banner/v1.svg');
      expect(Object.fromEntries(url.searchParams)).toEqual(
        expect.objectContaining({
          variant: 'update',
          state: 'incomplete',
          reviewed: '2',
          total: '3',
          new: '1',
          resolved: '2',
          open: '2',
          unverified: '1',
          theme: 'auto',
        })
      );
    }
    expect(outsideDetails(markdown)).toContain('Guard the tenant boundary');
  });

  it('uses only public count/enumeration parameters in optional theme banners and rewrites their incomplete state', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'Russian',
      metrics,
      findings: [finding],
      bannerBaseUrl: 'https://reviewrouter.org',
      previousCounts: { critical: 2, major: 0, minor: 0 },
    });
    const urls = [...markdown.matchAll(/(?:src|srcset)="([^"]+)"/g)].map(
      (match) => new URL(match[1].replaceAll('&amp;', '&'))
    );
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url.pathname).toBe('/review-banner/v1.svg');
      expect([...url.searchParams.keys()]).toEqual([
        'state',
        'variant',
        'critical',
        'major',
        'minor',
        'info',
        'theme',
        'layout',
      ]);
      expect(url.searchParams.get('critical')).toBe('3');
      expect(url.searchParams.get('variant')).toBe('first');
      expect(url.searchParams.get('state')).toBe('complete');
      expect(url.href).not.toContain('auth');
    }
    expect(urls.map((url) => url.searchParams.get('theme'))).toEqual([
      'auto',
      'auto',
    ]);
    const revised = markReviewSummaryIncomplete({
      summary: markdown,
      language: 'ru',
      preliminaryFindingCount: 1,
    });
    expect(revised).not.toContain('state=complete');
    expect(revised.match(/state=incomplete/g)).toHaveLength(2);
    expect(outsideDetails(revised)).toContain('Guard the tenant boundary');
    expect(
      renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [finding],
      })
    ).not.toContain('<picture>');
  });

  it.each([
    'http://reviewrouter.org',
    'https://secret@reviewrouter.org',
    'https://reviewrouter.org?token=secret',
    'https://reviewrouter.org/path',
  ])('omits an unsafe optional banner origin: %s', (bannerBaseUrl) => {
    expect(
      renderReviewerSummaryMarkdown({
        language: 'en',
        metrics,
        findings: [finding],
        bannerBaseUrl,
      })
    ).not.toContain('<picture>');
  });

  it.each([-1, 1.5, 10_000, NaN, Infinity])(
    'falls back to text for out-of-contract banner counts: %s',
    (critical) => {
      expect(
        renderReviewerSummaryMarkdown({
          language: 'en',
          metrics: { ...metrics, critical },
          findings: [finding],
          bannerBaseUrl: 'https://reviewrouter.org',
        })
      ).not.toContain('<picture>');
    }
  );
});

describe('compact summary sections', () => {
  const metrics = {
    totalFindings: 2,
    critical: 1,
    major: 0,
    minor: 1,
    providersUsed: 2,
    providersSuccess: 2,
  };
  const base = {
    severity: 'critical' as const,
    title: 'Tenant filter missing',
    message: 'The tenant filter is missing.',
    file: 'src/auth.ts',
    line: 44,
  };
  const fixPrompt = (markdown: string) =>
    markdown.match(/<summary>🤖[^\n]*\n\n([`]{3,})text\n([\s\S]*?)\n\1\n/u);

  it('fences the fix prompt beyond any backtick run and keeps one line per finding', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [
        {
          ...base,
          message:
            'Close it:\n\n````\n```\n</details><img src=x>\n```\n````\nthen `x`.',
        },
        {
          ...base,
          severity: 'minor',
          title: 'Second',
          message: 'Line\r\ntwo\u0085three',
        },
      ],
    });
    const prompt = fixPrompt(markdown);
    expect(prompt).not.toBeNull();
    const [, fence, body] = prompt!;
    expect(fence.length).toBeGreaterThan(
      Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length))
    );
    expect(body).not.toMatch(/`{3,}/);
    const lines = body.split('\n').slice(2);
    expect(lines).toEqual([
      expect.stringMatching(
        /^1\. \[critical\] src\/auth\.ts:44 - Tenant filter missing: Close it: .*<\/details><img src=x>.* then `x`\.$/
      ),
      '2. [minor] src/auth.ts:44 - Second: Line two three',
    ]);
    // Nothing after the prompt is swallowed by an unterminated fence.
    expect(markdown.slice(markdown.indexOf(fence + 'text'))).toContain(
      '<summary>Review details</summary>'
    );
  });

  it('never lets the fix prompt displace the review details disclosure', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics: { ...metrics, totalFindings: 45, critical: 45, minor: 0 },
      findings: Array.from({ length: 45 }, (_, index) => ({
        ...base,
        title: `Finding ${index}`,
        message: 'x '.repeat(400),
      })),
      reviewInfo: { headSha: 'abcdef1234567890abcdef1234567890abcdef12' },
      coverage: {
        complete: true,
        totalFiles: 40,
        reviewedFiles: 40,
        unreviewedFiles: 0,
        mode: 'full',
        limitations: [],
        files: Array.from({ length: 40 }, (_, index) => ({
          path: `src/compacted-${index}.ts`,
          status: 'compacted',
        })),
      },
    });
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(59_000);
    expect(markdown).toContain(
      '<summary>🤖 Prompt to fix all issues</summary>'
    );
    const details = markdown.slice(
      markdown.indexOf('<summary>Review details</summary>')
    );
    expect(details).toContain('<h6>Review info</h6>');
    expect(details).toContain('src/compacted-39.ts');
  });

  it('groups findings by severity under counted disclosures', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'ru',
      metrics,
      findings: [base, { ...base, severity: 'minor', title: 'Minor one' }],
    });
    expect(markdown).toContain('<summary>🔴 Критичные (1)</summary>');
    expect(markdown).toContain('<summary>🔵 Незначительные (1)</summary>');
    expect(markdown).not.toContain('🟡 Серьёзные');
    expect(markdown.indexOf('🔴 Критичные')).toBeLessThan(
      markdown.indexOf('🔵 Незначительные')
    );
    expect(markdown.match(/<details>/g)?.length).toBe(
      markdown.match(/<\/details>/g)?.length
    );
  });

  it('hides verification without nonzero facts and phrases the rest', () => {
    const render = (
      verification: Parameters<
        typeof renderReviewerSummaryMarkdown
      >[0]['verification'],
      language = 'en'
    ) =>
      renderReviewerSummaryMarkdown({
        language,
        metrics: { ...metrics, totalFindings: 0, critical: 0, minor: 0 },
        findings: [],
        verification,
      });
    expect(
      render({ confirmedOpen: 0, unverified: 0, fixesVerified: 0 })
    ).not.toMatch(/Verification|confirmed open|fixes verified/);
    expect(
      render({
        confirmedOpen: 1,
        unverified: 0,
        fixesVerified: 2,
        closureStatuses: ['pending', 'pending'],
      })
    ).toContain(
      '**Verification:** 2 fixes verified (closure planned) · 1 previous issue still open'
    );
    expect(
      render({ confirmedOpen: 0, unverified: 5, fixesVerified: 0 }, 'ru')
    ).toContain('**Проверка:** 5 предыдущих замечаний не проверено');
    expect(
      render({ confirmedOpen: 3, unverified: 0, fixesVerified: 0 }, 'de')
    ).toContain('**Prüfung:** Frühere Probleme weiterhin offen: 3');
  });

  it('puts review info inside the single review details disclosure', () => {
    const markdown = renderReviewerSummaryMarkdown({
      language: 'en',
      metrics,
      findings: [base],
      reviewInfo: {
        headSha: 'ABCDEF1234567890abcdef1234567890abcdef12',
        baseSha: 'not-a-sha<b>',
        reviewerModels: ['gpt-5.5', 'evil`<b>@x', 'gpt-5.5'],
      },
    });
    const details = markdown.slice(
      markdown.indexOf('<summary>Review details</summary>')
    );
    expect(markdown.match(/<summary>Review details<\/summary>/g)).toHaveLength(
      1
    );
    expect(details).toContain('<h6>Review info</h6>');
    expect(details).toContain('- **Commit:** <code>abcdef1</code>');
    expect(details).not.toContain('Compared');
    expect(details).toContain(
      '- **Reviewers:** <code>gpt-5.5</code>, <code>evil&#96;&lt;b&gt;&#64;x</code>'
    );
    expect(details).not.toContain('<b>');
  });
});
