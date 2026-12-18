import { spawn } from 'node:child_process';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { chmod, chown, readFile, mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AccountGatewayModelTransport,
  startLocalGatewayModelTransport,
} from '../../src/review-orchestration/infrastructure/account-gateway-model-transport';

const enabled = process.env.GITLAB_GATEWAY_MODEL_LIVE === '1';
if (
  enabled &&
  (process.env.CI !== 'true' ||
    process.env.CI_PROJECT_ID !== '90292267' ||
    !process.env.CI_COMMIT_REF_NAME?.startsWith('gitlab-live-model-gateway-'))
)
  throw new Error('disposable_gitlab_model_gateway_required');

(enabled ? describe : describe.skip)('real model through the account gateway transport', () => {
  it('runs the pinned Codex process without giving it the provider credential', async () => {
    const branch = process.env.CI_COMMIT_REF_NAME!;
    const jobToken = process.env.CI_JOB_TOKEN;
    const certificate = process.env.GITLAB_GATEWAY_CERT;
    const certificateKey = process.env.GITLAB_GATEWAY_CERT_KEY;
    const binary = process.env.GITLAB_GATEWAY_CODEX_BINARY;
    const buildsDirectory = process.env.CI_BUILDS_DIR;
    if (!jobToken || !certificate || !certificateKey || !binary || buildsDirectory !== '/builds')
      throw new Error('disposable_gitlab_model_gateway_required');
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 4096,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    process.stdout.write(
      `GITLAB_GATEWAY_MODEL_READY ${JSON.stringify({ publicKey: keys.publicKey.toString('base64') })}\n`
    );
    const file = `https://gitlab.com/api/v4/projects/90292267/repository/files/${encodeURIComponent('rr-gateway-key.enc')}/raw?ref=${encodeURIComponent(branch)}`;
    let encrypted: string | undefined;
    const deadline = Date.now() + 360_000;
    while (Date.now() < deadline) {
      const response = await fetch(file, {
        headers: { 'JOB-TOKEN': jobToken },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        encrypted = await response.text();
        break;
      }
      if (response.status !== 404)
        throw new Error('disposable_gitlab_model_key_delivery_failed');
      await delay(1_500);
    }
    if (!encrypted) throw new Error('disposable_gitlab_model_key_missing');
    const providerKey = privateDecrypt(
      {
        key: keys.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      Buffer.from(encrypted.trim(), 'base64')
    ).toString('utf8');
    if (!/^sk-[A-Za-z0-9_-]{20,250}$/.test(providerKey))
      throw new Error('disposable_gitlab_model_key_invalid');

    let requests = 0;
    const relay = createServer(
      { key: await readFile(certificateKey), cert: await readFile(certificate) },
      (incoming, outgoing) => {
        if (
          incoming.method !== 'POST' ||
          incoming.url !== '/api/action/v2/account-gateway/responses' ||
          incoming.headers.authorization !== 'Bearer synthetic-run-capability' ||
          ++requests > 4
        ) {
          incoming.resume();
          outgoing.writeHead(403).end();
          return;
        }
        const upstream = httpsRequest(
          'https://api.openai.com/v1/responses',
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${providerKey}`,
              'content-type': 'application/json',
              accept: 'text/event-stream',
            },
          },
          (response) => {
            outgoing.writeHead(response.statusCode ?? 502, {
              'content-type': response.headers['content-type'] ?? 'application/json',
            });
            response.pipe(outgoing);
          }
        );
        upstream.on('error', () => outgoing.destroy());
        incoming.pipe(upstream);
      }
    );
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    if (!address || typeof address === 'string')
      throw new Error('disposable_gitlab_model_gateway_unavailable');
    const home = await mkdtemp(join('/tmp', 'TEST-gitlab-model-gateway-'));
    const transport = new AccountGatewayModelTransport(
      `https://127.0.0.1:${address.port}`,
      () => 'synthetic-run-capability'
    );
    const bridge = await startLocalGatewayModelTransport(transport);
    const buildsInfo = await stat(buildsDirectory);
    if (!buildsInfo.isDirectory() || buildsInfo.uid !== 0)
      throw new Error('disposable_gitlab_model_gateway_required');
    const buildsMode = buildsInfo.mode & 0o7777;
    try {
      await chmod(buildsDirectory, buildsMode & ~0o077);
      const codexHome = join(home, '.codex');
      await mkdir(codexHome, { mode: 0o700 });
      await writeFile(join(codexHome, 'config.toml'), bridge.configuration.join('\n') + '\n', {
        mode: 0o600,
      });
      await chown(home, 65534, 65534);
      await chown(codexHome, 65534, 65534);
      await chown(join(codexHome, 'config.toml'), 65534, 65534);
      const output = join(home, 'last-message.txt');
      const agent = spawn(
        '/usr/bin/setpriv',
        [
          '--reuid=65534', '--regid=65534', '--clear-groups',
          '--no-new-privs', '--', binary,
          'exec', '--model', 'gpt-5.5', '--sandbox', 'read-only',
          '--config', 'approval_policy="never"', '--ephemeral',
          '--skip-git-repo-check', '--color', 'never', '--cd', home,
          '--output-last-message', output, '-',
        ],
        {
          cwd: home,
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: home,
            CODEX_HOME: codexHome,
            ...bridge.environment,
          },
          stdio: ['pipe', 'ignore', 'ignore'],
        }
      );
      agent.stdin.end(
        'Review this synthetic code for a security issue: function run(input) { return eval(input); }. Use no tools. If it is unsafe, reply UNSAFE_EVAL and one short reason.'
      );
      const exit = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          agent.kill('SIGKILL');
          reject(new Error('disposable_gitlab_model_timeout'));
        }, 180_000);
        agent.once('error', () => {
          clearTimeout(timer);
          reject(new Error('disposable_gitlab_model_process_failed'));
        });
        agent.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      if (exit !== 0) throw new Error('disposable_gitlab_model_process_failed');
      const answer = await readFile(output, 'utf8');
      if (!answer.includes('UNSAFE_EVAL') || requests < 1 || !bridge.requestCount?.())
        throw new Error('disposable_gitlab_model_review_unconfirmed');
    } finally {
      try {
        await bridge.dispose();
        relay.closeAllConnections();
        await new Promise<void>((resolve) => relay.close(() => resolve()));
        await rm(home, { recursive: true, force: true });
      } finally {
        await chmod(buildsDirectory, buildsMode);
      }
    }
  }, 480_000);
});
