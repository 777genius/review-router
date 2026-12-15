import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { prepareGitLabModelSandbox } from '../../src/gitlab-model-sandbox';

describe('GitLab model sandbox planning', () => {
  const previous = process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
  afterEach(() => {
    if (previous === undefined)
      delete process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
    else process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = previous;
  });
  it('preserves existing non-GitLab execution', () => {
    delete process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
    const command = {
      binary: 'codex',
      args: ['--version'],
      cwd: '/workspace',
      environment: {},
    };
    expect(prepareGitLabModelSandbox(command)).toBe(command);
  });
  (process.platform === 'linux' && existsSync('/usr/bin/bwrap') ? it : it.skip)(
    'mounts only the private reviewer and workspace directories',
    () => {
      const root = mkdtempSync('/tmp/reviewrouter-gitlab-engine-');
      try {
        const workspace = join(root, 'workspace');
        const temp = join(root, 'tmp');
        const home = join(temp, 'reviewrouter-reviewer-test');
        const scratch = join(temp, 'reviewrouter-model-io-test');
        mkdirSync(workspace);
        mkdirSync(home, { recursive: true });
        mkdirSync(scratch);
        process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = root;
        const command = {
          binary: realpathSync('/usr/bin/true'),
          args: [],
          cwd: workspace,
          environment: { HOME: home, PATH: '/usr/bin:/bin' },
          scratchDirectory: scratch,
        };
        const plan = prepareGitLabModelSandbox(command);
        expect(plan.binary).toBe('/usr/bin/bwrap');
        expect(plan.args).toEqual(
          expect.arrayContaining([
            '--unshare-user',
            '--unshare-pid',
            '--die-with-parent',
            '--proc',
            workspace,
            home,
            scratch,
          ])
        );
        expect(plan.environment.TMPDIR).toBe('/tmp');
        expect(() =>
          prepareGitLabModelSandbox({ ...command, cwd: '/tmp' })
        ).toThrow();
        expect(() =>
          prepareGitLabModelSandbox({ ...command, environment: { HOME: temp } })
        ).toThrow();
        const link = join(temp, 'reviewrouter-reviewer-link');
        symlinkSync(home, link);
        expect(() =>
          prepareGitLabModelSandbox({ ...command, environment: { HOME: link } })
        ).toThrow();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
