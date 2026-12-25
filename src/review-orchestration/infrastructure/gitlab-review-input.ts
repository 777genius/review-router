import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { loadPullRequestFilesFromGit } from '../../github/local-git-diff';
import { PullRequestLoadStatus, type PRContext } from '../../types';
import { extractFilePatches } from '../../utils/diff';

const exec = promisify(execFile);
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const SHA = /^[a-f0-9]{40}$/;

/** Metadata is read by the trusted parent; GitLab credentials never enter this adapter. */
export type GitLabReviewInput = Readonly<{
  workspace: string;
  number: number;
  title: string;
  body: string;
  author: string;
  draft: boolean;
  labels: readonly string[];
  baseSha: string;
  mergeBaseSha: string;
  headSha: string;
}>;

/** Build the existing full review context from the admitted GitLab revision. */
export async function loadGitLabReviewInput(
  input: GitLabReviewInput
): Promise<PRContext> {
  if (
    !isAbsolute(input.workspace) ||
    !Number.isSafeInteger(input.number) ||
    input.number < 1 ||
    ![input.baseSha, input.mergeBaseSha, input.headSha].every((sha) =>
      SHA.test(sha)
    ) ||
    typeof input.title !== 'string' ||
    input.title.length > 1000 ||
    typeof input.body !== 'string' ||
    input.body.length > 1_000_000 ||
    typeof input.author !== 'string' ||
    input.author.length > 255 ||
    typeof input.draft !== 'boolean' ||
    !Array.isArray(input.labels) ||
    input.labels.length > 256 ||
    input.labels.some(
      (label) => typeof label !== 'string' || label.length > 255
    )
  )
    throw new Error('gitlab_review_input_invalid');

  try {
    const options = {
      cwd: input.workspace,
      encoding: 'utf8' as const,
      timeout: 30_000,
      maxBuffer: MAX_DIFF_BYTES,
    };
    const mergeBase = await exec(
      'git',
      ['merge-base', input.baseSha, input.headSha],
      options
    );
    if (mergeBase.stdout.trim() !== input.mergeBaseSha) throw new Error();
    const [files, result] = await Promise.all([
      loadPullRequestFilesFromGit(
        input.mergeBaseSha,
        input.headSha,
        input.workspace
      ),
      exec(
        'git',
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          '--find-renames',
          input.mergeBaseSha,
          input.headSha,
          '--',
        ],
        options
      ),
    ]);
    if (
      !files ||
      files.length === 0 ||
      !result.stdout ||
      Buffer.byteLength(result.stdout, 'utf8') > MAX_DIFF_BYTES
    )
      throw new Error();
    // Local git metadata has no per-file patch. Findings are anchored to lines
    // through it, so without it every GitLab finding would lose its line.
    const patches = extractFilePatches(result.stdout, files);
    return {
      number: input.number,
      title: input.title,
      body: input.body,
      author: input.author,
      draft: input.draft,
      labels: [...input.labels],
      files: files.map((file) => {
        const patch = patches.get(file.filename);
        return patch === undefined ? file : { ...file, patch };
      }),
      diff: result.stdout,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      baseSha: input.baseSha,
      headSha: input.headSha,
      loadCompleteness: {
        status: PullRequestLoadStatus.Complete,
        omissions: [],
      },
    };
  } catch {
    // Git diagnostics may contain repository paths; keep the error bounded.
    throw new Error('gitlab_review_input_unavailable');
  }
}
