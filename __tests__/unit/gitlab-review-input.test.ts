import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGitLabReviewInput } from '../../src/review-orchestration/infrastructure/gitlab-review-input';
import { createGitLabProductionReviewSourceFactory } from '../../src/review-orchestration/infrastructure/gitlab-production-review-source';
import { normalizeOcrFindings } from '../../src/review-orchestration/infrastructure/ocr-review-normalization';
import { mapLinesToPositions, recoverDiffForFiles } from '../../src/utils/diff';

describe('GitLab admitted review input', () => {
  let workspace: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'TEST-gitlab-review-input-'));
    git('init', '-q');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
  });
  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  it('uses merge-base to construct the actual MR file inventory and diff when the target advances', async () => {
    writeFileSync(join(workspace, 'shared.txt'), 'original\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const mergeBaseSha = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature');
    writeFileSync(join(workspace, 'feature.txt'), 'new feature\n');
    git('add', '.');
    git('commit', '-qm', 'feature');
    const headSha = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'target', mergeBaseSha);
    writeFileSync(join(workspace, 'target-only.txt'), 'target advancement\n');
    git('add', '.');
    git('commit', '-qm', 'target');
    const baseSha = git('rev-parse', 'HEAD');
    const input = {
      workspace,
      number: 7,
      title: 'Test MR',
      body: '',
      author: 'author',
      draft: false,
      labels: ['review'],
      baseSha,
      mergeBaseSha,
      headSha,
    };
    const result = await loadGitLabReviewInput(input);
    expect(result.files.map((file) => file.filename)).toEqual(['feature.txt']);
    expect(result.diff).toContain('+new feature');
    expect(result.diff).not.toContain('target-only.txt');
    expect(result).toMatchObject({
      number: 7,
      baseSha,
      headSha,
      loadCompleteness: { status: 'complete' },
    });
    await expect(
      loadGitLabReviewInput({ ...input, mergeBaseSha: baseSha })
    ).rejects.toThrow('gitlab_review_input_unavailable');

    const revision = {
      baseSha,
      mergeBaseSha,
      headSha,
      reviewRevisionHash: 'd'.repeat(64),
      pullRequestState: 'open' as const,
    };
    const guard = jest
      .fn()
      .mockResolvedValueOnce(revision)
      .mockResolvedValueOnce({ ...revision, headSha: 'e'.repeat(40) });
    const factory = createGitLabProductionReviewSourceFactory({
      createRevisionGuard: () => ({ loadCurrentRevision: guard }),
      createLifecycleInventory: () => ({}) as never,
      oidc: { getToken: async () => 'fixture' },
      readMetadata: async () => input,
    });
    const source = await factory({
      authorization: { facts: { ...revision, pullRequestNumber: 7 } } as never,
      workspacePath: workspace,
    });
    await expect(source.loadPullRequest(7)).rejects.toThrow(
      'review_action_v2_revision_guard_failed'
    );
  });

  it('rejects invalid revision inputs before running git', async () => {
    await expect(
      loadGitLabReviewInput({
        workspace,
        number: 1,
        title: '',
        body: '',
        author: '',
        draft: false,
        labels: [],
        baseSha: 'bad',
        mergeBaseSha: 'b'.repeat(40),
        headSha: 'c'.repeat(40),
      })
    ).rejects.toThrow('gitlab_review_input_invalid');
  });

  it('passes a real Git-quoted Unicode file through to the review batch', async () => {
    git('config', 'core.quotePath', 'true');
    git('config', 'diff.noprefix', 'true');
    writeFileSync(join(workspace, 'base.txt'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(workspace, 'привет.ts'), 'unsafeCall()\n');
    git('add', '.');
    git('commit', '-qm', 'feature');
    const headSha = git('rev-parse', 'HEAD');
    const result = await loadGitLabReviewInput({
      workspace,
      number: 1,
      title: 'Unicode file',
      body: '',
      author: 'author',
      draft: false,
      labels: [],
      baseSha,
      mergeBaseSha: baseSha,
      headSha,
    });
    expect(result.files.map((file) => file.filename)).toEqual(['привет.ts']);
    expect(result.diff).toContain('"a/\\320');
    const recovered = recoverDiffForFiles(result.diff, result.files);
    expect(recovered.unavailableFiles).toEqual([]);
    expect(recovered.diff).toContain('+unsafeCall()');
  });

  it('keeps the line of a finding quoted from a changed file', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(workspace, 'old name.py'), `${lines.join('\n')}\n`);
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    lines[19] = 'return totals / 0';
    const head = `${lines.join('\n')}\n`;
    git('mv', 'old name.py', 'new name.py');
    writeFileSync(join(workspace, 'new name.py'), head);
    writeFileSync(join(workspace, 'orders.py'), 'def a():\n    return 1 / 0\n');
    writeFileSync(join(workspace, 'logo.bin'), Buffer.from([0, 1, 2, 0]));
    git('add', '.');
    git('commit', '-qm', 'feature');
    const { files } = await loadGitLabReviewInput({
      workspace,
      number: 1,
      title: 'Lines',
      body: '',
      author: 'author',
      draft: false,
      labels: [],
      baseSha,
      mergeBaseSha: baseSha,
      headSha: git('rev-parse', 'HEAD'),
    });
    const patches = new Map(files.map((file) => [file.filename, file.patch]));
    expect(patches.get('logo.bin')).toBeUndefined();
    expect(patches.get('orders.py')).toBe(
      '@@ -0,0 +1,2 @@\n+def a():\n+    return 1 / 0'
    );
    // Only lines shown in the hunk may carry a comment.
    expect([...mapLinesToPositions(patches.get('new name.py')).keys()]).toEqual(
      [17, 18, 19, 20, 21, 22, 23]
    );

    const comment = (path: string, existingCode: string) => ({
      path,
      content: 'Division by zero',
      suggestionCode: null,
      existingCode,
      startLine: null,
      endLine: null,
      category: 'bug',
      severity: 'high',
    });
    const { findings } = normalizeOcrFindings({
      comments: [
        comment('orders.py', '    return 1 / 0'),
        comment('new name.py', 'return totals / 0'),
        comment('new name.py', 'line 30'),
      ],
      headFiles: new Map([
        ['orders.py', 'def a():\n    return 1 / 0\n'],
        ['new name.py', head],
      ]),
      diffPositions: new Map(
        files.map((file) => [file.filename, mapLinesToPositions(file.patch)])
      ),
    });
    expect(findings.map((finding) => finding.line)).toEqual([2, 20, 0]);
  });
});
