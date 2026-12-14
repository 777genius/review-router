import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGitLabReviewInput } from '../../src/review-orchestration/infrastructure/gitlab-review-input';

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
});
