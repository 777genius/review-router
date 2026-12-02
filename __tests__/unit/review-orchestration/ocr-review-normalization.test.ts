/**
 * Plan 56, §8.2 normalization fixtures: verified-span-vs-HEAD before inline
 * placement or suggestion, ambiguous anchors never get inline suggestions,
 * invalid items are skipped with reasons, and output bounds fail explicitly.
 */

import {
  OcrOutputTooLargeError,
  normalizeOcrFindings,
  normalizeOcrRepoPath,
  verifyOcrSpan,
} from '../../../src/review-orchestration/infrastructure/ocr-review-normalization';
import type { OcrNativeComment } from '../../../src/review-orchestration/infrastructure/ocr-review-outcome-contract';

function comment(overrides: Partial<OcrNativeComment> = {}): OcrNativeComment {
  return {
    path: 'calc.ts',
    content: 'Subtraction looks unintended in add().',
    suggestionCode: 'return a + b;',
    existingCode: 'function add(a, b) { return a - b }',
    startLine: 1,
    endLine: 1,
    category: 'correctness',
    severity: 'high',
    ...overrides,
  };
}

function headFiles(map: Record<string, string>) {
  return { get: (path: string) => map[path] };
}

describe('verifyOcrSpan (verified span vs authorized HEAD)', () => {
  const content = [
    'function add(a, b) { return a - b }',
    'function mul(a, b) { return a * b }',
  ].join('\n');

  it('verifies an exact single-line span', () => {
    const span = verifyOcrSpan({
      comment: comment(),
      headContent: content,
    });
    expect(span).toEqual({ verified: true, startLine: 1, endLine: 1 });
  });

  it('verifies an exact multi-line range', () => {
    const span = verifyOcrSpan({
      comment: comment({
        existingCode:
          'function add(a, b) { return a - b }\nfunction mul(a, b) { return a * b }',
        startLine: 1,
        endLine: 2,
      }),
      headContent: content,
    });
    expect(span).toEqual({ verified: true, startLine: 1, endLine: 2 });
  });

  it('rejects a colliding identical block as ambiguous', () => {
    const duplicated = `${content}\n${content.split('\n')[0]}`;
    const span = verifyOcrSpan({
      comment: comment(),
      headContent: duplicated,
    });
    expect(span).toEqual({ verified: false, reason: 'ambiguous_match' });
  });

  it('rejects a single matching line number without matching content', () => {
    const span = verifyOcrSpan({
      comment: comment({ existingCode: 'function sub(a, b) { return a - b }' }),
      headContent: content,
    });
    expect(span).toEqual({ verified: false, reason: 'content_mismatch' });
  });

  it('rejects a competing nearby added line outside the diff positions', () => {
    const span = verifyOcrSpan({
      comment: comment(),
      headContent: content,
      // Line 1 exists in HEAD but is not part of the current PR diff.
      diffPositions: new Map([[2, 2]]),
    });
    expect(span).toEqual({ verified: false, reason: 'outside_diff' });
  });

  it('repairs a grounded quote to its true span even when the claimed range is invalid', () => {
    // The quoted block is real HEAD content; model line arithmetic may not
    // be. Grounding decides the anchor (plan 56, §8.2 verified HEAD span).
    expect(
      verifyOcrSpan({
        comment: comment({ startLine: 0, endLine: 1 }),
        headContent: content,
      })
    ).toEqual({ verified: true, startLine: 1, endLine: 1 });
    expect(
      verifyOcrSpan({
        comment: comment({ startLine: 2, endLine: 1 }),
        headContent: content,
      })
    ).toEqual({ verified: true, startLine: 1, endLine: 1 });
    expect(
      verifyOcrSpan({
        comment: comment({ startLine: 1, endLine: Number.MAX_SAFE_INTEGER }),
        headContent: content,
        diffPositions: new Map([[1, 2]]),
      })
    ).toEqual({ verified: true, startLine: 1, endLine: 1 });
    expect(
      verifyOcrSpan({
        comment: comment({ existingCode: null }),
        headContent: content,
      })
    ).toEqual({ verified: false, reason: 'missing_existing_code' });
  });
});

describe('normalizeOcrFindings (§8.2)', () => {
  const content = 'function add(a, b) { return a - b }';

  it('maps verified spans with line=end, start_line=start and the suggestion', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [comment({ severity: 'critical' })],
      headFiles: headFiles({ 'calc.ts': content }),
      diffPositions: new Map([['calc.ts', new Map([[1, 4]])]]),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: 'calc.ts',
      line: 1,
      startLine: 1,
      endLine: 1,
      severity: 'critical',
      suggestion: 'return a + b;',
    });
    expect(diagnostics.partialFlagsRequired).toBe(false);
    expect(findings[0].title.length).toBeLessThanOrEqual(512);
    expect(findings[0].title).not.toContain('`');
  });

  it('takes the first meaningful title after stripping markdown-only lines', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [comment({ content: '###\n**Broken arithmetic**\nDetails.' })],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings[0].title).toBe('Broken arithmetic');
    expect(findings[0].message).toBe('###\n**Broken arithmetic**\nDetails.');
    expect(diagnostics.partialFlagsRequired).toBe(false);
  });

  it.each([
    [
      '### **Keep `foo_bar` compatible with C#**',
      'Keep foo_bar compatible with C#',
    ],
    ['foo_bar must preserve C# and a*b', 'foo_bar must preserve C# and a*b'],
    ['---\n___\n* * *\nFix `foo_bar` with _care_', 'Fix foo_bar with care'],
  ])(
    'preserves meaningful punctuation in the title from %s',
    (message, title) => {
      const { findings, diagnostics } = normalizeOcrFindings({
        comments: [comment({ content: message })],
        headFiles: headFiles({ 'calc.ts': content }),
      });
      expect(findings[0].title).toBe(title);
      expect(findings[0].message).toBe(message);
      expect(diagnostics.partialFlagsRequired).toBe(false);
    }
  );

  it('skips an empty normalized title while preserving valid sibling findings', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [comment({ content: '###\n**' }), comment()],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toBe(comment().content);
    expect(diagnostics.skipped).toEqual([
      { index: 0, reason: 'invalid_native_finding' },
    ]);
    expect(diagnostics.partialFlagsRequired).toBe(true);
  });

  it.each([
    ['category', { category: 'x'.repeat(129) }],
    ['suggestion', { suggestionCode: 'x'.repeat(16385) }],
  ])(
    'rejects an oversized %s before producing an evidence payload',
    (bound, overrides) => {
      expect(() =>
        normalizeOcrFindings({
          comments: [comment(overrides)],
          headFiles: headFiles({ 'calc.ts': content }),
        })
      ).toThrow(new OcrOutputTooLargeError(bound));
    }
  );

  it('preserves category and verified suggestion at the consumer limits', () => {
    const category = 'x'.repeat(128);
    const suggestionCode = 'x'.repeat(16384);
    const { findings } = normalizeOcrFindings({
      comments: [comment({ category, suggestionCode })],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings[0]).toMatchObject({ category, suggestion: suggestionCode });
  });

  it('omits an oversized suggestion when its span is unverified', () => {
    const { findings } = normalizeOcrFindings({
      comments: [
        comment({ existingCode: null, suggestionCode: 'x'.repeat(16385) }),
      ],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].suggestion).toBeUndefined();
  });

  it.each([
    ['critical', 'critical'],
    ['high', 'major'],
    ['medium', 'minor'],
    ['low', 'minor'],
    ['unknown-severity', 'minor'],
  ])('maps native severity %s to %s', (native, expected) => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [comment({ severity: native })],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings[0].severity).toBe(expected);
    if (native === 'unknown-severity') {
      expect(diagnostics.reasons).toContain('unclassified_native_severity');
      expect(diagnostics.partialFlagsRequired).toBe(true);
    }
  });

  it('never anchors or patches an unverified span, even with a suggestion', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [
        comment({
          // Verified-looking suggestion with a competing identical block:
          // the span is ambiguous so no inline suggestion may survive.
          existingCode: content,
        }),
      ],
      headFiles: headFiles({ 'calc.ts': `${content}\n${content}` }),
    });
    expect(findings[0].line).toBe(0);
    expect(findings[0].startLine).toBeUndefined();
    expect(findings[0].endLine).toBeUndefined();
    expect(findings[0].suggestion).toBeUndefined();
    expect(diagnostics.reasons).toContain('unverified_native_span');
    expect(diagnostics.partialFlagsRequired).toBe(true);
  });

  it('keeps multi-line verified ranges exact and drops colliding ranges', () => {
    const twoLines = 'line one\nline two';
    const verified = normalizeOcrFindings({
      comments: [
        comment({
          existingCode: twoLines,
          startLine: 1,
          endLine: 2,
          suggestionCode: 'fixed\nlines',
        }),
      ],
      headFiles: headFiles({ 'calc.ts': `${twoLines}\nline three` }),
    });
    expect(verified.findings[0]).toMatchObject({
      startLine: 1,
      line: 1,
      endLine: 2,
      suggestion: 'fixed\nlines',
    });
    const collided = normalizeOcrFindings({
      comments: [
        comment({ existingCode: 'same\nsame', startLine: 1, endLine: 2 }),
      ],
      headFiles: headFiles({ 'calc.ts': 'same\nsame\nsame\nsame' }),
    });
    expect(collided.findings[0].suggestion).toBeUndefined();
    expect(collided.findings[0].line).toBe(0);
    expect(collided.diagnostics.partialFlagsRequired).toBe(true);
  });

  it('skips invalid items with reason and keeps the valid remainder', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [
        comment({ path: '/etc/passwd' }),
        comment({ path: 'a/../../b.ts' }),
        comment({ content: '   ' }),
        comment(),
      ],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe('calc.ts');
    expect(diagnostics.skipped).toHaveLength(3);
    expect(
      diagnostics.skipped.every(
        (item) => item.reason === 'invalid_native_finding'
      )
    ).toBe(true);
    expect(diagnostics.partialFlagsRequired).toBe(true);
  });

  it('normalizes repository paths defensively', () => {
    expect(normalizeOcrRepoPath('./src/a.ts')).toBe('src/a.ts');
    expect(normalizeOcrRepoPath('C:\\evil')).toBeNull();
    expect(normalizeOcrRepoPath('a//b')).toBeNull();
    expect(normalizeOcrRepoPath('x'.repeat(1025))).toBeNull();
    expect(normalizeOcrRepoPath('a\0b')).toBeNull();
  });

  it('truncates the title to 512 characters', () => {
    const { findings } = normalizeOcrFindings({
      comments: [comment({ content: `${'T'.repeat(600)}\nbody` })],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(findings[0].title).toHaveLength(512);
    expect(findings[0].message.length).toBe(600 + 1 + 4);
  });

  it('fails explicitly on oversized output instead of truncating', () => {
    expect(() =>
      normalizeOcrFindings({
        comments: Array.from({ length: 201 }, (_, index) =>
          comment({ path: `f${index}.ts` })
        ),
        headFiles: headFiles({ 'calc.ts': content }),
      })
    ).toThrow(new OcrOutputTooLargeError('findings'));
    expect(() =>
      normalizeOcrFindings({
        comments: [comment({ content: 'x'.repeat(16385) })],
        headFiles: headFiles({ 'calc.ts': content }),
      })
    ).toThrow(new OcrOutputTooLargeError('message'));
  });
});

describe('verifyOcrSpan grounded-content repair', () => {
  const content = [
    'function add(a, b) { return a - b }',
    'function mul(a, b) { return a * b }',
  ].join('\n');

  it('anchors a grounded quote at its true span when the claimed range is wrong', () => {
    const span = verifyOcrSpan({
      comment: comment({
        existingCode: 'function mul(a, b) { return a * b }',
        startLine: 1,
        endLine: 1,
      }),
      headContent: content,
    });
    expect(span).toEqual({ verified: true, startLine: 2, endLine: 2 });
  });

  it('anchors a grounded code fragment to the line that contains it', () => {
    const span = verifyOcrSpan({
      comment: comment({
        existingCode: 'return a - b',
        startLine: 9,
        endLine: 9,
      }),
      headContent: content,
    });
    expect(span).toEqual({ verified: true, startLine: 1, endLine: 1 });
  });

  it('keeps rejecting a quote that matches no HEAD content', () => {
    expect(
      verifyOcrSpan({
        comment: comment({
          existingCode: 'function sub(a, b) { return a - b }',
          startLine: 0,
          endLine: 1,
        }),
        headContent: content,
      })
    ).toEqual({ verified: false, reason: 'content_mismatch' });
  });
});

describe('normalizeOcrFindings placement vs degradation (§8.2)', () => {
  const content = 'function add(a, b) { return a - b }';

  it('treats a grounded off-diff comment as natural file placement, not a degradation', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [comment()],
      headFiles: headFiles({ 'calc.ts': content }),
      // The quoted span is real HEAD content but not part of the PR diff.
      diffPositions: new Map([['calc.ts', new Map([[7, 7]])]]),
    });
    expect(findings[0].line).toBe(0);
    expect(findings[0].suggestion).toBeUndefined();
    expect(diagnostics.reasons).not.toContain('unverified_native_span');
    expect(diagnostics.partialFlagsRequired).toBe(false);
  });

  it('repairs a grounded quote to its true diff span without degrading the review', () => {
    const { findings, diagnostics } = normalizeOcrFindings({
      comments: [
        comment({
          existingCode: 'line two',
          startLine: 1,
          endLine: 1,
          suggestionCode: 'line two fixed',
        }),
      ],
      headFiles: headFiles({ 'calc.ts': 'line one\nline two' }),
      diffPositions: new Map([['calc.ts', new Map([[2, 9]])]]),
    });
    expect(findings[0]).toMatchObject({
      startLine: 2,
      line: 2,
      endLine: 2,
      suggestion: 'line two fixed',
    });
    expect(diagnostics.partialFlagsRequired).toBe(false);
  });

  it('still degrades the review when quoted code cannot be grounded', () => {
    const { diagnostics } = normalizeOcrFindings({
      comments: [comment({ existingCode: 'function ghost() {}' })],
      headFiles: headFiles({ 'calc.ts': content }),
    });
    expect(diagnostics.reasons).toContain('unverified_native_span');
    expect(diagnostics.partialFlagsRequired).toBe(true);
  });
});
