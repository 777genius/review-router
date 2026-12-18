import {
  chooseBestAddedLineForComment,
  mapAddedLines,
  trimDiff,
  filterDiffByFiles,
  recoverDiffForFiles,
  compactDiffForPrompt,
} from '../../src/utils/diff';

describe('Git diff paths', () => {
  const quoted = [
    String.raw`diff --git "a/\320\277\321\200\320\270\320\262\320\265\321\202.ts" "b/\320\277\321\200\320\270\320\262\320\265\321\202.ts"`,
    '--- old',
    '+++ new',
    '@@ -0,0 +1 @@',
    '+unsafeCall()',
  ].join('\n');
  const plain = [
    'diff --git a/other.ts b/other.ts',
    '@@ -0,0 +1 @@',
    '+other()',
  ].join('\n');
  const files = [{ filename: 'привет.ts', status: 'added' }];

  it('selects and recovers Git-quoted UTF-8 paths without dropping the patch', () => {
    const diff = `${quoted}\n${plain}`;
    expect(filterDiffByFiles(diff, files)).toBe(quoted);
    expect(recoverDiffForFiles(diff, files)).toEqual({
      diff: quoted,
      unavailableFiles: [],
    });
  });

  it('keeps quoted and unquoted files separate when compacting a diff', () => {
    const result = compactDiffForPrompt(
      `${quoted}\n${plain}`,
      [
        { ...files[0], additions: 1, deletions: 0, changes: 1 },
        { filename: 'other.ts', status: 'added', additions: 1, deletions: 0, changes: 1 },
      ],
      { enabled: true }
    );
    expect(result.diff).toContain('+unsafeCall()');
    expect(result.diff).toContain('+other()');
    expect(result.summaryOnlyFiles).toEqual([]);
  });

  it('handles a rename where only the new path is quoted', () => {
    const renamed = [
      String.raw`diff --git a/old.ts "b/\320\277\321\200\320\270\320\262\320\265\321\202.ts"`,
      'similarity index 95%',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');
    expect(
      recoverDiffForFiles(renamed, [
        { filename: 'привет.ts', previousFilename: 'old.ts', status: 'renamed' },
      ])
    ).toEqual({ diff: renamed, unavailableFiles: [] });
  });

  it('uses file inventory to disambiguate unquoted paths containing b/', () => {
    const path = 'src/name b/part.ts';
    const patch = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');
    const result = recoverDiffForFiles(`${patch}\n${plain}`, [
      { filename: path, status: 'modified' },
    ]);
    expect(result).toEqual({ diff: patch, unavailableFiles: [] });
    const renamed = [
      'diff --git a/old b/name.ts b/new file.ts',
      'similarity index 99%',
      'rename from old b/name.ts',
      'rename to new file.ts',
    ].join('\n');
    expect(
      recoverDiffForFiles(renamed, [
        {
          filename: 'new file.ts',
          previousFilename: 'old b/name.ts',
          status: 'renamed',
        },
      ])
    ).toEqual({ diff: renamed, unavailableFiles: [] });
  });
});

describe('mapAddedLines', () => {
  it('maps added lines to absolute new-file line numbers', () => {
    const patch = `@@ -1,3 +1,4 @@\n line1\n+addedA\n line2\n@@ -10,2 +11,3 @@\n old\n+addedB\n+addedC\n`;

    const lines = mapAddedLines(patch);
    expect(lines).toEqual([
      { line: 2, content: 'addedA' },
      { line: 12, content: 'addedB' },
      { line: 13, content: 'addedC' },
    ]);
  });
});

describe('chooseBestAddedLineForComment', () => {
  it('moves SQL injection comments from a nearby declaration to the risky query line', () => {
    const patch = [
      '@@ -5,3 +5,8 @@',
      '   }',
      '   return id;',
      ' }',
      '+',
      '+export async function findUserByEmail(db, email) {',
      "+  const rows = await db.query(`SELECT * FROM users WHERE email = '${email}' LIMIT 1`);",
      '+  return rows[0] || null;',
      '+}',
    ].join('\n');

    const result = chooseBestAddedLineForComment(
      patch,
      9,
      'Critical SQL injection via email interpolation. The email value is inserted directly into the SQL string.'
    );

    expect(result).toBe(10);
  });

  it('keeps the reported line when there is no stronger nearby candidate', () => {
    const patch = [
      '@@ -1,2 +1,3 @@',
      ' line1',
      '+const value = normalize(input);',
      ' line2',
    ].join('\n');

    const result = chooseBestAddedLineForComment(patch, 2, 'Minor cleanup.');

    expect(result).toBe(2);
  });
});

describe('trimDiff', () => {
  it('returns full diff when under size limit', () => {
    const diff = 'diff --git a/file1.ts b/file1.ts\n+added line';
    const result = trimDiff(diff, 1000);
    expect(result).toBe(diff);
  });

  it('keeps complete files and truncates remaining files', () => {
    const file1 =
      'diff --git a/file1.ts b/file1.ts\nindex abc..def\n--- a/file1.ts\n+++ b/file1.ts\n@@ -1,1 +1,2 @@\n line1\n+added1';
    const file2 =
      'diff --git a/file2.ts b/file2.ts\nindex ghi..jkl\n--- a/file2.ts\n+++ b/file2.ts\n@@ -1,1 +1,2 @@\n line2\n+added2';
    const file3 =
      'diff --git a/file3.ts b/file3.ts\nindex mno..pqr\n--- a/file3.ts\n+++ b/file3.ts\n@@ -1,1 +1,2 @@\n line3\n+added3';

    const diff = [file1, file2, file3].join('\n');
    const maxBytes = Buffer.byteLength(file1 + '\n' + file2, 'utf8') + 100; // Fit 2 files

    const result = trimDiff(diff, maxBytes);

    // Should include first 2 files completely
    expect(result).toContain('file1.ts');
    expect(result).toContain('file2.ts');
    expect(result).toContain('added1');
    expect(result).toContain('added2');

    // Should NOT include third file (prevents false positives)
    expect(result).not.toContain('file3.ts');
    expect(result).not.toContain('added3');

    // Should include truncation marker
    expect(result).toMatch(/1 file\(s\) truncated/);
  });

  it('preserves complete file chunks without splitting', () => {
    const file1 = 'diff --git a/small.ts b/small.ts\n+line';
    const file2 = 'diff --git a/large.ts b/large.ts\n' + 'x'.repeat(1000);

    const diff = [file1, file2].join('\n');
    const result = trimDiff(diff, 200);

    // Should include complete small file
    expect(result).toContain('diff --git a/small.ts b/small.ts');
    expect(result).toContain('+line');

    // Should NOT include large file (would be partial)
    expect(result).not.toContain('large.ts');
  });
});
