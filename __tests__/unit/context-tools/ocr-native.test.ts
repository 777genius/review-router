import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AccountGatewayModelTransport,
  startLocalGatewayModelTransport,
} from '../../../src/review-orchestration/infrastructure/account-gateway-model-transport';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  canonicalJson,
  sha256,
} from '../../../src/context-gateway/context-gateway-contract';
import { startContextToolsBroker } from '../../../src/context-tools/broker';
import {
  parseContextToolsPlan,
  contextToolsError,
} from '../../../src/context-tools/contract';

type RemoteScenario = {
  id: string;
  url: string;
  tool: string;
  args: Record<string, string>;
  expectedText: RegExp;
};
const remoteScenarios: RemoteScenario[] = [
  {
    id: 'deepwiki',
    url: 'https://mcp.deepwiki.com/mcp',
    tool: 'read_wiki_structure',
    args: { repoName: 'microsoft/TypeScript' },
    expectedText: /TypeScript|Overview/i,
  },
  {
    id: 'learn',
    url: 'https://learn.microsoft.com/api/mcp',
    tool: 'microsoft_docs_search',
    args: {
      query:
        'Azure Blob Storage JavaScript uploadData conditions ifNoneMatch overwrite',
    },
    expectedText: /learn\.microsoft\.com/i,
  },
  {
    id: 'cloudflare',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    tool: 'search_cloudflare_documentation',
    args: { query: 'Workers KV expirationTtl minimum 60 seconds' },
    expectedText: /developers\.cloudflare\.com/i,
  },
];
const liveMcp = process.env.REVIEWROUTER_TEST_LIVE_MCP === '1';
const liveDeepWiki = process.env.REVIEWROUTER_TEST_LIVE_DEEPWIKI === '1';
const binary = process.env.REVIEWROUTER_TEST_APPROVED_OCR_BINARY;
if ((liveMcp || liveDeepWiki) && !binary)
  throw new Error('Live MCP qualification requires the approved OCR binary');
const nativeTest = binary ? test : test.skip;
const candidateManifest = fs.readFileSync(
  path.resolve(
    __dirname,
    '../../../tools/ocr/qualifications/related-target-context-v1.manifest'
  ),
  'utf8'
);
const candidateDigest = /^binary_sha256=([a-f0-9]{64})$/m.exec(
  candidateManifest
)?.[1];
if (!candidateDigest) throw new Error('qualified_ocr_manifest_digest_missing');
const approvedDigests = new Set([
  // Keep the previously qualified immutable rr.3 executable valid.
  '2f62d6fbb326e74d0fe9377f0224f1b56520bcefee688c58073fa1a30e45f1c9',
  // Previously qualified rr.6 remains supported.
  '9dd5f115747d24100f0767133a3288d268f3bc399675f5b826e7a867d101ee5c',
  candidateDigest,
]);
/** Uses a synthetic local model endpoint; external opt-in MCP servers are real. */
const scenarios: Array<{
  valid: boolean;
  label: string;
  remote?: RemoteScenario;
}> = [
  { valid: true, label: 'builtin' },
  { valid: false, label: 'invalid capability' },
  ...(liveMcp
    ? remoteScenarios
    : liveDeepWiki
      ? remoteScenarios.slice(0, 1)
      : []
  ).map((remote) => ({ valid: true, label: remote.id, remote })),
];
nativeTest.each(scenarios)(
  'approved OCR invokes MCP and reuses its result; valid=$valid server=$label',
  async ({ valid, remote }) => {
    expect(
      approvedDigests.has(
        createHash('sha256').update(fs.readFileSync(binary!)).digest('hex')
      )
    ).toBe(true);
    fs.mkdirSync('tmp', { recursive: true });
    const scratch = fs.mkdtempSync(path.resolve('tmp/native-mcp-'));
    const repo = path.join(scratch, 'repo');
    const home = path.join(scratch, 'home');
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(home, '.opencodereview'), {
      recursive: true,
      mode: 0o700,
    });
    fs.chmodSync(home, 0o700);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'iliya',
          GIT_AUTHOR_EMAIL: 'iliyazelenkog@gmail.com',
          GIT_COMMITTER_NAME: 'iliya',
          GIT_COMMITTER_EMAIL: 'iliyazelenkog@gmail.com',
        },
      }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'test.ts'), 'export const n=1;\n');
    git('add', '.');
    git('commit', '-qm', 'test: baseline');
    const base = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'test.ts'), 'export const n=2;\n');
    git('add', '.');
    git('commit', '-qm', 'test: change');
    const head = git('rev-parse', 'HEAD');
    const preimage = {
      version: 1,
      builtinTools: remote ? [] : ['repository.docs.read'],
      servers: remote
        ? [
            {
              id: remote.id,
              version: 1,
              url: remote.url,
              headers: {},
              tools: [remote.tool],
              credentials: {},
            },
          ]
        : [],
      limits: {
        startupTimeoutMs: 30000,
        callTimeoutMs: 30000,
        responseBytes: 1048576,
        maxCalls: 128,
      },
    };
    const plan = parseContextToolsPlan(
      JSON.stringify({
        ...preimage,
        planDigest: `sha256:${sha256(canonicalJson(preimage))}`,
      })
    );
    const broker = await startContextToolsBroker({
      plan,
      mask: () => undefined,
      deadlineMs: Date.now() + (remote ? 90000 : 15000),
      builtins: {
        'repository.docs.read': {
          definition: { name: 'docs', inputSchema: { type: 'object' } },
          call: async () => ({
            content: [{ type: 'text', text: 'MCP_NATIVE_CONTEXT_USED' }],
          }),
        },
      },
    });
    let firstModelReceipt: ReturnType<typeof broker.receipt> | undefined;
    let requestCount = 0;
    let nativeDiagnostic = '';
    let sentContextCall = false;
    let postCallRequestSeen = false;
    let stubModelRequests = 0;
    let resultUsed = false;
    const selectedTool = remote
      ? `rr_mcp_${remote.id}_${remote.tool}`
      : 'rr_repository_docs_read';
    let remoteResult: unknown;
    // Inspect the actual next native model request, not a direct test-client call.
    function findToolOutput(value: unknown): void {
      if (Array.isArray(value)) {
        value.forEach(findToolOutput);
        return;
      }
      if (!value || typeof value !== 'object') return;
      const item = value as Record<string, unknown>;
      if (item.type === 'function_call_output' && item.call_id === 'call_1') {
        remoteResult = item.output;
      }
      Object.values(item).forEach(findToolOutput);
    }
    let nativeExitCode: number | null = null;
    const controller = new AbortController();
    const upstream = new AccountGatewayModelTransport(
      'https://api.reviewrouter.org',
      () => 'synthetic-run-token'
    );
    const dispatch = jest
      .spyOn(upstream, 'responses')
      .mockImplementation(async (bytes) => {
        const chunks: Buffer[] = [];
        if (bytes instanceof Uint8Array) chunks.push(Buffer.from(bytes));
        else for await (const chunk of bytes) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ name?: string }>;
          input?: unknown;
        };
        if (sentContextCall && !postCallRequestSeen) {
          postCallRequestSeen = true;
          resultUsed = JSON.stringify(body.input).includes(
            'MCP_NATIVE_CONTEXT_USED'
          );
          if (remote) findToolOutput(body.input);
        }
        const available =
          body.tools?.some((tool) => tool.name === selectedTool) ?? false;
        const name = available && !sentContextCall ? selectedTool : 'task_done';
        if (name === selectedTool) sentContextCall = true;
        const index = ++stubModelRequests;
        const payload = {
          type: 'response.completed',
          response: {
            id: `resp_${index}`,
            object: 'response',
            status: 'completed',
            model: 'test-model',
            output: [
              {
                type: 'function_call',
                id: `fc_${index}`,
                call_id: `call_${index}`,
                name,
                arguments:
                  name === selectedTool && remote
                    ? JSON.stringify(remote.args)
                    : '{}',
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        };
        return {
          httpStatus: 200,
          contentType: 'text/event-stream',
          body: Readable.from([
            `event: response.completed\ndata: ${JSON.stringify(payload)}\n\n`,
          ]),
          cancel: () => undefined,
        };
      });
    const model = await startLocalGatewayModelTransport(upstream);
    model.setContextToolsGuard!(() => {
      requestCount++;
      firstModelReceipt ??= broker.receipt();
      if (!broker.receipt().nativeConnected) {
        controller.abort();
        throw contextToolsError('required_context_unavailable');
      }
    });
    fs.writeFileSync(
      path.join(home, '.opencodereview', 'config.json'),
      JSON.stringify({
        provider: 'reviewrouter',
        custom_providers: {
          reviewrouter: {
            protocol: 'openai-responses',
            url: model.baseUrl,
            api_key: model.environment.REVIEWROUTER_LOCAL_MODEL_TOKEN!.slice(
              'Bearer '.length
            ),
            model: 'test-model',
            timeout_sec: remote ? 45 : 5,
          },
        },
        telemetry: { enabled: false },
        mcp_servers: {
          reviewrouter_context: {
            type: 'remote',
            url: broker.config.url,
            headers: {
              Authorization: `Bearer ${valid ? broker.config.capability : 'wrong'}`,
            },
            tools: broker.config.tools,
          },
        },
      }),
      { mode: 0o600 }
    );
    const rule = path.join(scratch, 'rule.json');
    fs.writeFileSync(
      rule,
      JSON.stringify({
        merge_system_rule: true,
        include: ['test.ts'],
        rules: [{ id: 'test', content: 'Review introduced changes.' }],
      })
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          binary!,
          [
            'review',
            '--reviewrouter-managed',
            '--repo',
            repo,
            '--from',
            base,
            '--to',
            head,
            '--provider',
            'reviewrouter',
            '--model',
            'test-model',
            '--rule',
            rule,
            '--concurrency',
            '1',
            '--format',
            'json',
            '--audience',
            'agent',
            '--output',
            path.join(scratch, 'result.json'),
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: home,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
            signal: controller.signal,
          }
        );
        child.stderr.on('data', (chunk: Buffer) => {
          nativeDiagnostic = (nativeDiagnostic + chunk.toString()).slice(-4096);
        });
        const timeout = setTimeout(
          () => {
            child.kill('SIGKILL');
            reject(new Error('native grouping deadline'));
          },
          remote ? 85000 : 12000
        );
        child.once('error', (error) => {
          if (error.name !== 'AbortError') {
            clearTimeout(timeout);
            reject(error);
          }
        });
        child.once('close', (code) => {
          nativeExitCode = code;
          clearTimeout(timeout);
          resolve();
        });
      });
      if (!requestCount)
        throw new Error(
          nativeDiagnostic.replaceAll(broker.config.capability, '[CAPABILITY]')
        );
      expect(requestCount).toBeGreaterThanOrEqual(1);
      expect(firstModelReceipt?.nativeConnected).toBe(valid);
      expect(firstModelReceipt?.calls).toBe(0);
      if (valid) {
        if (nativeExitCode !== 0)
          throw new Error(
            nativeDiagnostic.replaceAll(
              broker.config.capability,
              '[CAPABILITY]'
            )
          );
        expect(nativeExitCode).toBe(0);
        expect(sentContextCall).toBe(true);
        expect(postCallRequestSeen).toBe(true);
        if (remote) {
          // A connected server or tools/list alone cannot satisfy these assertions.
          // OCR flattens MCP text blocks into its function_call_output string.
          expect(typeof remoteResult).toBe('string');
          expect((remoteResult as string).length).toBeGreaterThan(100);
          expect(remoteResult).toMatch(remote.expectedText);
          expect(remoteResult).not.toMatch(
            /context_tools_|Error calling tool/i
          );
        } else expect(resultUsed).toBe(true);
        expect(broker.receipt()).toMatchObject({
          nativeConnected: true,
          calls: 1,
          hadFailure: false,
        });
        expect(dispatch.mock.calls.length).toBeGreaterThanOrEqual(2);
      } else {
        expect(model.requestCount?.()).toBe(0);
        expect(dispatch).not.toHaveBeenCalled();
      }
      if (!valid)
        expect(model.failureFact()).toEqual({
          code: 'context_tools_unavailable',
          effect: 'not_dispatched',
        });
    } finally {
      await broker.close();
      await model.dispose();
      dispatch.mockRestore();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
  100000
);
