import { runGitLabAccountGatewayRuntime } from './codex-oauth/gitlab-account-gateway-runtime';

type RuntimeInput = Parameters<typeof runGitLabAccountGatewayRuntime>[0];
type StartInput = Omit<
  RuntimeInput,
  'oidc' | 'renewAuthorization' | 'signal' | 'fetchImpl'
>;
type MessagePort = {
  readonly send: (message: unknown) => void;
  readonly onMessage: (callback: (message: unknown) => void) => void;
  readonly onDisconnect: (callback: () => void) => void;
};

/** An unprivileged engine exchanges only scoped run capabilities with its trusted parent. */
export function startGitLabManagedEntry(
  port: MessagePort,
  run: typeof runGitLabAccountGatewayRuntime = runGitLabAccountGatewayRuntime
): void {
  const abort = new AbortController();
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let started = false,
    sequence = 0;
  const stop = () => {
    abort.abort();
    for (const request of pending.values())
      request.reject(new Error('gitlab_runtime_parent_disconnected'));
    pending.clear();
  };
  port.onDisconnect(stop);
  port.onMessage((message) => {
    if (!isRecord(message)) return;
    if (!started && message.type === 'start') {
      started = true;
      let payload: StartInput;
      try {
        payload = parseStart(message.payload);
      } catch {
        port.send({
          type: 'error',
          code: 'gitlab_review_runtime_input_invalid',
        });
        return;
      }
      const renewAuthorization: RuntimeInput['renewAuthorization'] = async (
        request
      ) => {
        if (abort.signal.aborted)
          throw new Error('gitlab_runtime_parent_disconnected');
        const id = ++sequence;
        const result = new Promise<unknown>((resolve, reject) =>
          pending.set(id, { resolve, reject })
        );
        port.send({
          type: 'renew',
          id,
          input: {
            authorizationId: request.authorization.authorizationId,
            authorizationToken: request.authorization.authorizationToken,
            mutationEpoch: request.authorization.mutationEpoch,
            idempotencyKey: request.idempotencyKey,
            renewalRequestId: request.renewalRequestId,
            requestedTtlMs: request.requestedTtlMs,
          },
        });
        return (await result) as Awaited<
          ReturnType<RuntimeInput['renewAuthorization']>
        >;
      };
      void run({
        ...payload,
        signal: abort.signal,
        // The parent substitutes the real GitLab ID token during renewal.
        oidc: { getToken: async () => 'gitlab-protected-parent' },
        renewAuthorization,
      }).then(
        (result) => port.send({ type: 'result', result }),
        () => port.send({ type: 'error', code: 'gitlab_review_runtime_failed' })
      );
      return;
    }
    if (message.type !== 'renew-result' || !Number.isSafeInteger(message.id))
      return;
    const request = pending.get(Number(message.id));
    if (!request) return;
    pending.delete(Number(message.id));
    if (message.ok === true) request.resolve(message.value);
    else request.reject(new Error('gitlab_review_run_renewal_unavailable'));
  });
}

function parseStart(value: unknown): StartInput {
  if (
    !isRecord(value) ||
    Buffer.byteLength(JSON.stringify(value), 'utf8') > 200_000 ||
    Object.keys(value).sort().join(',') !==
      'apiUrl,audience,receipt,repository,runtimeConfig,workflowSchemaVersion,workspacePath' ||
    typeof value.apiUrl !== 'string' ||
    typeof value.audience !== 'string' ||
    typeof value.repository !== 'string' ||
    typeof value.workspacePath !== 'string' ||
    !Number.isSafeInteger(value.workflowSchemaVersion) ||
    !isRecord(value.receipt) ||
    !isRecord(value.runtimeConfig)
  )
    throw new Error('gitlab_review_runtime_input_invalid');
  return value as unknown as StartInput;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

if (require.main === module && process.send) {
  startGitLabManagedEntry({
    send: (message) => {
      if (process.connected) process.send!(message as never);
    },
    onMessage: (callback) => {
      process.on('message', callback);
    },
    onDisconnect: (callback) => {
      process.on('disconnect', callback);
    },
  });
}
