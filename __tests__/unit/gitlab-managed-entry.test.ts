import { startGitLabManagedEntry } from '../../src/gitlab-managed-entry';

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

describe('GitLab managed engine IPC', () => {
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
    startGitLabManagedEntry(f.port, run as never);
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
  it('rejects unexpected startup fields without running the engine', () => {
    const f = fixture(),
      run = jest.fn();
    startGitLabManagedEntry(f.port, run as never);
    f.message({ type: 'start', payload: { ...payload, jobToken: 'secret' } });
    expect(run).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledWith({
      type: 'error',
      code: 'gitlab_review_runtime_input_invalid',
    });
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
    startGitLabManagedEntry(f.port, run as never);
    f.message({ type: 'start', payload });
    f.disconnect();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.send).toHaveBeenCalledWith({
      type: 'error',
      code: 'gitlab_review_runtime_failed',
    });
  });
});
