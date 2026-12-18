import { startGitLabManagedEntry } from '../../src/gitlab-managed-entry';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { transform } from 'esbuild';

function fixture() {
  let onMessage: (value: unknown) => void = () => {},
    disconnect = () => {};
  const send = jest.fn();
  const port = {
    send,
    onMessage: (callback: typeof onMessage) => {
      onMessage = callback;
    },
    onDisconnect: (callback: () => void) => {
      disconnect = callback;
    },
  };
  return {
    port,
    send,
    message: (value: unknown) => onMessage(value),
    disconnect: () => disconnect(),
  };
}
const payload = {
  apiUrl: 'https://reviewrouter.example',
  audience: 'reviewrouter',
  repository: 'group/project',
  workspacePath: '/tmp/review',
  workflowSchemaVersion: 1,
  receipt: { authorizationToken: 'scoped' },
  runtimeConfig: {},
};
async function probe(f: ReturnType<typeof fixture>) {
  f.message({ type: 'sandbox-probe' });
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.send).toHaveBeenCalledWith({ type: 'sandbox-ready', version: 1 });
}

describe('GitLab managed engine IPC', () => {
  (process.platform === 'linux' ? it : it.skip)(
    'does not enable the Node inspector when another same-UID process signals it',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'rr-managed-signal-'));
      try {
        const source = await readFile(
          resolve('src/gitlab-managed-entry.ts'),
          'utf8'
        );
        const entry = join(dir, 'entry.cjs');
        await writeFile(
          entry,
          (
            await transform(source, {
              platform: 'node',
              format: 'cjs',
              loader: 'ts',
            })
          ).code
        );
        await mkdir(join(dir, 'codex-oauth'));
        await writeFile(
          join(dir, 'codex-oauth/gitlab-account-gateway-runtime.js'),
          'exports.runGitLabAccountGatewayRuntime = async () => ({});'
        );
        await writeFile(
          join(dir, 'gitlab-model-sandbox.js'),
          'exports.verifyGitLabModelSandbox = async () => {};'
        );
        const child = fork(entry, [], {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        let diagnostic = '';
        child.stderr!.setEncoding('utf8');
        child.stderr!.on('data', (chunk: string) => {
          diagnostic += chunk;
        });
        try {
          await wait(500);
          expect(child.connected).toBe(true);
          process.kill(child.pid!, 'SIGUSR1');
          await wait(500);
          expect(child.connected).toBe(true);
          expect(diagnostic).not.toContain('Debugger listening');
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<void>((done) =>
              child.once('exit', () => done())
            );
            child.kill('SIGKILL');
            await exited;
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000
  );
  it('relays only scoped renewal data and returns the engine result', async () => {
    const f = fixture();
    const run = jest.fn().mockImplementation(async (input) => {
      const oidc = await input.oidc.getToken();
      expect(oidc).toBe('gitlab-protected-parent');
      const response = await input.renewAuthorization({
        authorization: {
          authorizationId: 'run',
          authorizationToken: 'scoped',
          mutationEpoch: '1',
        },
        idempotencyKey: 'idem',
        renewalRequestId: 'renew',
        requestedTtlMs: 60_000,
        oidcToken: oidc,
      });
      expect(response.result.authorizationToken).toBe('new-scoped');
      return { outcome: 'completed' };
    });
    startGitLabManagedEntry(f.port, run as never, async () => {});
    await probe(f);
    f.message({ type: 'start', payload });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'renew',
        id: 1,
        input: expect.objectContaining({
          authorizationId: 'run',
          authorizationToken: 'scoped',
        }),
      })
    );
    expect(JSON.stringify(f.send.mock.calls)).not.toContain(
      'gitlab-protected-parent'
    );
    f.message({
      type: 'renew-result',
      id: 1,
      ok: true,
      value: { result: { authorizationToken: 'new-scoped' } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.send).toHaveBeenCalledWith({
      type: 'result',
      result: { outcome: 'completed' },
    });
  });
  it('rejects unexpected startup fields without running the engine', async () => {
    const f = fixture(),
      run = jest.fn();
    startGitLabManagedEntry(f.port, run as never, async () => {});
    await probe(f);
    f.message({ type: 'start', payload: { ...payload, jobToken: 'secret' } });
    expect(run).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledWith({
      type: 'error',
      code: 'gitlab_review_runtime_input_invalid',
    });
  });
  it('rejects a start without a verified sandbox even when no root is set', () => {
    const previous = process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
    delete process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
    try {
      const f = fixture(),
        run = jest.fn();
      startGitLabManagedEntry(f.port, run as never);
      f.message({ type: 'start', payload });
      expect(run).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledWith({
        type: 'error',
        code: 'gitlab_model_sandbox_unavailable',
      });
    } finally {
      if (previous === undefined)
        delete process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
      else process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = previous;
    }
  });
  it('allows a failed probe to be retried while rejecting concurrent probes', async () => {
    const f = fixture();
    const verify = jest
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(undefined);
    startGitLabManagedEntry(f.port, jest.fn() as never, verify);
    f.message({ type: 'sandbox-probe' });
    f.message({ type: 'sandbox-probe' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledWith({
      type: 'error',
      code: 'gitlab_model_sandbox_unavailable',
    });
    await probe(f);
    expect(verify).toHaveBeenCalledTimes(2);
  });
  it('cancels outstanding work when the trusted parent disconnects', async () => {
    const f = fixture();
    const run = jest
      .fn()
      .mockImplementation(
        (input) =>
          new Promise((_resolve, reject) =>
            input.signal.addEventListener('abort', () =>
              reject(new Error('aborted'))
            )
          )
      );
    startGitLabManagedEntry(f.port, run as never, async () => {});
    await probe(f);
    f.message({ type: 'start', payload });
    f.disconnect();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.send).toHaveBeenCalledWith({
      type: 'error',
      code: 'gitlab_review_runtime_failed',
    });
  });
});
