import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { CodexProvider } from '../../src/providers/codex';

const enabled = process.env.GITLAB_SANDBOX_CODEX_TEST === '1';
if (enabled && (process.env.CI !== 'true' || process.platform !== 'linux'))
  throw new Error('disposable_gitlab_sandbox_required');

(enabled ? describe : describe.skip)('GitLab isolated Codex provider', () => {
  it('runs the real CLI with a synthetic loopback model and private output files', async () => {
    const binary = process.env.GITLAB_SANDBOX_CODEX_BINARY;
    if (!binary || !isAbsolute(binary))
      throw new Error('fixture_codex_binary_required');
    const root = await mkdtemp('/tmp/reviewrouter-gitlab-engine-');
    const workspace = join(root, 'workspace');
    const temp = join(root, 'tmp');
    const home = join(temp, 'reviewrouter-reviewer-fixture');
    const codexHome = join(home, '.codex');
    await mkdir(workspace);
    await mkdir(codexHome, { recursive: true });
    execFileSync('/usr/bin/git', ['init', '--quiet', workspace]);
    const oldRoot = process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
    const oldTemp = process.env.TMPDIR;
    process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = root;
    process.env.TMPDIR = temp;
    let requests = 0;
    const server = createServer((request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      request.resume();
      request.on('end', () => {
        requests++;
        const text =
          requests === 1
            ? '{"ok":true}'
            : JSON.stringify({
                findings: [
                  {
                    file: 'fixture.ts',
                    startLine: null,
                    line: 1,
                    endLine: null,
                    severity: 'major',
                    title: 'Synthetic finding',
                    message: 'Synthetic review result.',
                    suggestion: null,
                  },
                ],
                revalidations: [],
              });
        const item = {
          id: 'msg_fixture',
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }],
        };
        const result = {
          id: 'resp_fixture',
          object: 'response',
          created_at: 1730000000,
          status: 'completed',
          model: 'gpt-5.5',
          output: [item],
          usage: {
            input_tokens: 5,
            output_tokens: 3,
            total_tokens: 8,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        };
        const events = [
          {
            type: 'response.created',
            response: { ...result, status: 'in_progress', output: [] },
          },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          {
            type: 'response.content_part.added',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          },
          {
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text,
          },
          {
            type: 'response.output_text.done',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            text,
          },
          {
            type: 'response.content_part.done',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: item.content[0],
          },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: result },
        ];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [sequence_number, event] of events.entries())
          response.write(
            `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`
          );
        response.end();
      });
    });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('fixture_relay_unavailable');
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const provider = new CodexProvider('gpt-5.5', {
        binaryPath: binary,
        agenticContext: false,
        accountGateway: {
          baseUrl,
          configuration: [
            'model_provider="fixture"',
            'model_providers.fixture.name="Fixture"',
            `model_providers.fixture.base_url="${baseUrl}"`,
            'model_providers.fixture.wire_api="responses"',
            'model_providers.fixture.env_key="RR_FAKE_KEY"',
          ],
          environment: {
            HOME: home,
            CODEX_HOME: codexHome,
            RR_FAKE_KEY: 'synthetic',
          },
          actualModel: () => 'gpt-5.5',
        } as never,
      });
      const output = await provider.runStructuredPrompt(
        'Return the fixture response.',
        {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
        60_000,
        { cwd: workspace, skipGitRepoCheck: true }
      );
      expect(JSON.parse(output)).toEqual({ ok: true });
      const cwd = jest.spyOn(process, 'cwd').mockReturnValue(workspace);
      try {
        const review = await provider.review(
          'Review the synthetic fixture.',
          60_000
        );
        expect(review.findings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              file: 'fixture.ts',
              line: 1,
              severity: 'major',
            }),
          ])
        );
      } finally {
        cwd.mockRestore();
      }
      expect(requests).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (oldRoot === undefined)
        delete process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
      else process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT = oldRoot;
      if (oldTemp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = oldTemp;
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
