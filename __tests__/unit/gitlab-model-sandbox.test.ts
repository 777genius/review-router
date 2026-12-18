import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  prepareGitLabModelSandbox,
  verifyGitLabModelSandbox,
} from '../../src/gitlab-model-sandbox';
import {
  forgetGitLabApprovedBinary,
  registerGitLabApprovedBinary,
} from '../../src/gitlab-approved-binary';
import {
  NodeReviewAgentProcessRunner,
  ReviewAgentProcessTermination,
} from '../../src/review-investigation/infrastructure/review-agent-process-runner';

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
        const schema = join(scratch, 'schema.json');
        writeFileSync(schema, '{}');
        const withSchema = prepareGitLabModelSandbox({
          ...command,
          readonlyFiles: [schema],
        });
        expect(withSchema.args).toEqual(
          expect.arrayContaining([schema, '--ro-bind'])
        );
        expect(() =>
          prepareGitLabModelSandbox({
            ...command,
            readonlyFiles: ['/etc/passwd'],
          })
        ).toThrow();
        const context = join(temp, 'reviewrouter-context-gateway-test');
        mkdirSync(context);
        const gateway = join(context, 'context-gateway.cjs');
        writeFileSync(gateway, 'fixture');
        const withContext = prepareGitLabModelSandbox({
          ...command,
          environment: {
            ...command.environment,
            REVIEWROUTER_CONTEXT_ROOT: workspace,
            REVIEWROUTER_CONTEXT_TRANSCRIPT_PATH: join(
              context,
              'transcript.json'
            ),
            REVIEWROUTER_CONTEXT_REPLAY_MATERIAL_PATH: join(
              context,
              'replay-material.json'
            ),
          },
        });
        expect(withContext.args).toEqual(
          expect.arrayContaining([context, gateway, '--ro-bind'])
        );
        expect(() =>
          prepareGitLabModelSandbox({
            ...command,
            environment: {
              ...command.environment,
              REVIEWROUTER_CONTEXT_TRANSCRIPT_PATH: '/tmp/other',
            },
          })
        ).toThrow();
        expect(() =>
          prepareGitLabModelSandbox({ ...command, cwd: '/tmp' })
        ).toThrow();
        const ocrRun = join(temp, 'reviewrouter-ocr-run-test');
        const ocrHome = join(ocrRun, 'home');
        const ocrSubdir = join(ocrRun, 'work');
        mkdirSync(ocrHome, { recursive: true });
        mkdirSync(ocrSubdir);
        const ocr = {
          ...command,
          cwd: ocrRun,
          environment: { HOME: ocrHome },
        };
        expect(prepareGitLabModelSandbox(ocr).args).toEqual(
          expect.arrayContaining(['--bind', ocrRun, '--chdir', ocrRun])
        );
        expect(prepareGitLabModelSandbox({ ...ocr, cwd: ocrSubdir }).cwd).toBe(
          ocrSubdir
        );
        expect(() => prepareGitLabModelSandbox({ ...ocr, cwd: temp })).toThrow();
        const ocrLink = join(ocrRun, 'link');
        symlinkSync(workspace, ocrLink);
        expect(() =>
          prepareGitLabModelSandbox({ ...ocr, cwd: ocrLink })
        ).toThrow();
        const binaryDir = join(
          temp,
          'reviewrouter-approved-agent-abcdef',
          'node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin'
        );
        mkdirSync(binaryDir, { recursive: true });
        const binary = join(binaryDir, 'codex');
        writeFileSync(binary, 'approved');
        const fallback = { ...command, binary };
        expect(() => prepareGitLabModelSandbox(fallback)).toThrow();
        registerGitLabApprovedBinary(
          binary,
          createHash('sha256').update('approved').digest('hex')
        );
        expect(prepareGitLabModelSandbox(fallback).args).toEqual(
          expect.arrayContaining(['--ro-bind', binaryDir])
        );
        writeFileSync(binary, 'changed');
        expect(() => prepareGitLabModelSandbox(fallback)).toThrow();
        forgetGitLabApprovedBinary(binary);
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
  (process.platform === 'linux' && process.env.GITLAB_SANDBOX_LIVE_TEST === '1'
    ? it
    : it.skip)(
    'isolates the actual agent process runner from the engine process and private files',
    async () => {
      const root = mkdtempSync('/tmp/reviewrouter-gitlab-engine-');
      try {
        const workspace = join(root, 'workspace');
        const home = join(root, 'tmp', 'reviewrouter-reviewer-test');
        mkdirSync(workspace);
        mkdirSync(home, { recursive: true });
        writeFileSync(join(root, 'private-secret'), 'synthetic');
        process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = root;
        await expect(verifyGitLabModelSandbox()).resolves.toBeUndefined();
        const result = await new NodeReviewAgentProcessRunner().run({
          invocationId: 'fixture',
          fencingToken: 'fence',
          binary: realpathSync('/usr/bin/dash'),
          args: [
            '-c',
            `test ! -e /proc/${process.pid} && test ! -e "${root}/private-secret" && echo isolated`,
          ],
          cwd: workspace,
          environment: { HOME: home, PATH: '/usr/bin:/bin' },
          stdin: '',
          timeoutMs: 10_000,
          maxOutputBytes: 1024,
        });
        expect(result.termination).toBe(ReviewAgentProcessTermination.Exited);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe('isolated');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000
  );
  (process.platform === 'linux' && process.env.GITLAB_SANDBOX_LIVE_TEST === '1'
    ? it
    : it.skip)(
    'stops detached agent descendants on cancellation',
    async () => {
      const root = mkdtempSync('/tmp/reviewrouter-gitlab-engine-');
      try {
        const workspace = join(root, 'workspace');
        const home = join(root, 'tmp', 'reviewrouter-reviewer-test');
        mkdirSync(workspace);
        mkdirSync(home, { recursive: true });
        process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = root;
        const abort = new AbortController();
        const run = new NodeReviewAgentProcessRunner().run({
          invocationId: 'fixture',
          fencingToken: 'fence',
          binary: realpathSync('/usr/bin/dash'),
          args: [
            '-c',
            `setsid /usr/bin/dash -c 'sleep 3; touch "${workspace}/escaped"' & wait`,
          ],
          cwd: workspace,
          environment: { HOME: home, PATH: '/usr/bin:/bin' },
          stdin: '',
          timeoutMs: 10_000,
          maxOutputBytes: 1024,
          signal: abort.signal,
        });
        await wait(800);
        abort.abort();
        expect((await run).termination).toBe(
          ReviewAgentProcessTermination.Cancelled
        );
        await wait(3500);
        expect(existsSync(join(workspace, 'escaped'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000
  );
});
