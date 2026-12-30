import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { renderOcrRelatedTargetSuffix } from '../../src/control-plane/generated/review-action-v2/review-ocr-related-context-rule';
import { buildCodexRelatedReviewOutputSchema } from '../../src/control-plane/generated/review-action-v2/review-codex-related-output-schema';
import { isAbsolute, join } from 'node:path';
import { CodexProvider } from '../../src/providers/codex';
import profiles from '../../src/control-plane/review-agent-profiles.json';
import { parseReviewAgentProfiles } from '../../src/control-plane/generated/review-action-v2/review-agent-profile';
import { prepareCodexCliBeforeAuthRead } from '../../src/codex-oauth/codex-cli';
import { createCapturedReviewSkills } from '../../src/control-plane/generated/review-action-v2/review-skills-contract';
import {
  createMaterializedReviewSkills,
  assertReviewSkillsExecutionInput,
} from '../../src/review-skills/review-skills';
import { PromptBuilder } from '../../src/analysis/llm/prompt-builder';
import { DEFAULT_CONFIG } from '../../src/config/defaults';
import type { ReviewConfig } from '../../src/types';
import { CodexReviewInvocationAdapter } from '../../src/review-orchestration/infrastructure/codex-review-invocation-adapter';
import {
  ReviewExecutionProviderKind,
  ReviewTaskKind,
} from '../../src/review-orchestration/application';
import { canonicalJson } from '../../src/context-gateway/context-gateway-contract';

const enabled = process.env.REVIEWROUTER_CODEX_RELATED_REQUIRED === '1';
const targetId = 'rrt_0000000000000001';
const expectedBinarySha =
  'cb0a15567e9a60a5820d54b0f6ae86d504dc3805c1eab21a47f70e3eb7b73a40';
if (enabled && process.platform !== 'linux')
  throw new Error('linux_codex_required');
(enabled ? describe : describe.skip)(
  'qualified managed Codex related-target discovery',
  () => {
    it('runs the real CLI with a synthetic loopback model and private output files', async () => {
      const binary = process.env.REVIEWROUTER_CODEX_RELATED_BINARY;
      if (!binary || !isAbsolute(binary))
        throw new Error('fixture_codex_binary_required');
      const digest = createHash('sha256')
        .update(await readFile(binary))
        .digest('hex');
      expect(digest).toBe(expectedBinarySha);
      const profile = parseReviewAgentProfiles(profiles).find(
        (item) => item.profileRef === 'codex-default'
      );
      if (!profile) throw new Error('qualified_codex_profile_missing');
      expect(profile.agentKind).toBe('codex');
      expect(profile.binarySha256).toBe(expectedBinarySha);
      expect(profile.packageVersion).toBe('0.147.0');
      const preparedBinary = await prepareCodexCliBeforeAuthRead({
        approvedAgent: profile,
        preinstalledBinaryPath: binary,
      });
      expect(preparedBinary.binaryPath).toBe(binary);
      expect(preparedBinary.clear).toBeUndefined();
      expect(
        execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim()
      ).toBe('codex-cli 0.147.0');
      const root = await mkdtemp(join(tmpdir(), 'reviewrouter-codex-related-'));
      const workspace = join(root, 'workspace');
      const temp = join(root, 'tmp');
      const home = join(temp, 'reviewrouter-reviewer-fixture');
      const codexHome = join(home, '.codex');
      await mkdir(workspace);
      await mkdir(codexHome, { recursive: true });
      execFileSync('/usr/bin/git', ['init', '--quiet', workspace]);
      const oldTemp = process.env.TMPDIR;
      process.env.TMPDIR = temp;
      let requests = 0;
      const requestBodies: string[] = [];
      const server = createServer((request, response) => {
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ object: 'list', data: [] }));
          return;
        }
        let requestBody = '';
        request.on('data', (chunk) => {
          requestBody += String(chunk);
        });
        request.on('end', () => {
          requestBodies.push(requestBody);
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
                      related_target_comparisons: [
                        { target_id: targetId, verdict: 'same' },
                      ],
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
          binaryPath: preparedBinary.binaryPath,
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
          const relatedTargets = [
            {
              targetId,
              path: 'fixture.ts',
              line: 1,
              title: 'Prior issue',
              message: 'Still unsafe',
              fingerprint: 'a'.repeat(64),
              threadStateHash: 'b'.repeat(64),
              parentUpdatedAt: '2026-01-01T00:00:00Z',
            },
          ];
          const suffix = renderOcrRelatedTargetSuffix(relatedTargets);
          const invocation = await provider.prepareInvocation(
            'Review the synthetic fixture.',
            60_000,
            undefined,
            undefined,
            [targetId],
            suffix
          );
          const review = await provider.executePreparedInvocation(invocation);
          expect(review.findings).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                file: 'fixture.ts',
                line: 1,
                severity: 'major',
                relatedTargetComparisons: [{ targetId, verdict: 'same' }],
              }),
            ])
          );
          const skillsProfile = parseReviewAgentProfiles(profiles).find(
            (item) => item.profileRef === 'codex-skills-v1'
          );
          if (!skillsProfile)
            throw new Error('qualified_codex_skills_profile_missing');
          expect(skillsProfile.agentKind).toBe('codex');
          expect(skillsProfile.packageVersion).toBe('0.147.0');
          expect(skillsProfile.reviewSkillsVersion).toBe(1);
          expect(skillsProfile.binarySha256).toBe(expectedBinarySha);
          expect(
            (
              await prepareCodexCliBeforeAuthRead({
                approvedAgent: skillsProfile,
                preinstalledBinaryPath: binary,
              })
            ).binaryPath
          ).toBe(binary);
          const baseSha = '1'.repeat(40),
            headSha = '3'.repeat(40),
            revisionHash = 'd'.repeat(64);
          const capture = createCapturedReviewSkills({
            baseSha,
            webSkills: [
              {
                skillId: 'fixture-skill',
                revisionId: 'revision-1',
                sourceWorkspaceId: 'test',
                name: 'fixture',
                description: 'fixture',
                instructions: 'SYNTHETIC_SKILL_INSTRUCTION',
                includePaths: ['fixture.ts'],
                excludePaths: [],
              },
            ],
            gitSources: [],
          });
          const reviewSkills = createMaterializedReviewSkills(capture, []);
          assertReviewSkillsExecutionInput(
            reviewSkills,
            skillsProfile,
            baseSha
          );
          const workSlot = {
            workSlotId: 'slot-1',
            taskKind: ReviewTaskKind.FindingDiscovery,
            providerKind: ReviewExecutionProviderKind.Codex,
            providerVoteIdentityHash: 'c'.repeat(64),
            shardKey: 'fixture',
            required: true,
            attemptBudget: 1,
            retryPolicyVersion: 'v1',
          };
          const assignment = {
            workSlot,
            reviewRevisionHash: revisionHash,
            mergeBaseSha: '2'.repeat(40),
            lifecycleTargets: [],
            liveLifecycleStateHash: 'e'.repeat(64),
            context: {
              number: 1,
              title: 'Fixture PR',
              body: '',
              author: 'test',
              draft: false,
              labels: [],
              files: [
                {
                  filename: 'fixture.ts',
                  status: 'modified' as const,
                  additions: 1,
                  deletions: 0,
                  changes: 1,
                  patch: '@@ -1 +1 @@\n-old\n+new',
                },
              ],
              diff: '',
              additions: 1,
              deletions: 0,
              baseSha,
              headSha,
            },
          };
          const context = canonicalJson({
            version: 1,
            reviewedHeadSha: headSha,
            reviewRevisionHash: revisionHash,
            lifecycleStateHash: 'e'.repeat(64),
            targets: [{ targetId }],
          });
          const contextHash = createHash('sha256')
            .update('rr.related-target-context.v1\0' + context)
            .digest('hex');
          const adapter = new CodexReviewInvocationAdapter(
            provider,
            new PromptBuilder(
              DEFAULT_CONFIG as ReviewConfig,
              'standard',
              undefined,
              undefined,
              undefined,
              reviewSkills
            ),
            [assignment],
            60_000,
            false,
            undefined,
            false,
            'xhigh',
            undefined,
            undefined,
            undefined,
            {
              issue: async () => ({
                canonicalContext: context,
                contextHash,
                targets: relatedTargets,
              }),
              profile: {
                profileRef: skillsProfile.profileRef,
                binarySha256: skillsProfile.binarySha256,
                packageVersion: skillsProfile.packageVersion,
              },
            }
          );
          const skillsInvocation = await adapter.prepare({
            workSlot,
            attemptOrdinal: 1,
            executionId: 'execution-1',
          });
          const skillsObservation = await adapter.execute({
            invocation: skillsInvocation,
            manifest: {
              manifestCanonicalJson: '{}',
              manifestKey: 'a'.repeat(64),
              providerInvocationKey: 'b'.repeat(64),
              providerVoteIdentityHash: 'c'.repeat(64),
            },
            lease: {
              leaseId: 'lease-1',
              attemptId: 'attempt-1',
              leaseCapability: 'lease.capability',
              fencingToken: '1',
              expiresAt: '2126-01-01T00:00:00Z',
              resultReportUntil: '2126-01-01T01:00:00Z',
              renewalCeilingReached: false,
            },
            sourceExecutionId: 'execution-1',
            sourceReviewRevisionHash: revisionHash,
            signal: new AbortController().signal,
          });
          expect(skillsObservation.relatedTargetComparisons).toEqual([
            { findingIndex: 0, targetId, verdict: 'same' },
          ]);
          expect(
            JSON.parse(skillsObservation.payloadCanonicalJson)
              .normalizedFindings[0].relatedTargetComparisons
          ).toEqual([{ targetId, verdict: 'same' }]);
          expect(
            JSON.parse(skillsInvocation.relatedTargetAdmission!.ruleText).prompt
          ).toContain('SYNTHETIC_SKILL_INSTRUCTION');
        } finally {
          cwd.mockRestore();
        }
        expect(requests).toBe(3);
        const skillsWire = JSON.parse(requestBodies[2]);
        expect(skillsWire.text.format.schema).toEqual(
          buildCodexRelatedReviewOutputSchema([targetId])
        );
        expect(JSON.stringify(skillsWire.input)).toContain(
          'SYNTHETIC_SKILL_INSTRUCTION'
        );
        expect(JSON.stringify(skillsWire.input)).toContain(
          '[ReviewRouter related-target-context.v1]'
        );
        const wire = JSON.parse(requestBodies[1]);
        expect(wire.text.format.schema).toEqual(
          buildCodexRelatedReviewOutputSchema([targetId])
        );
        expect(JSON.stringify(wire.input)).toContain(
          '[ReviewRouter related-target-context.v1]'
        );
        expect(requestBodies[1]).toContain('related_target_comparisons');
        expect(requestBodies[1]).toContain(
          '[ReviewRouter related-target-context.v1]'
        );
        expect(requestBodies[1]).toContain(targetId);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (oldTemp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = oldTemp;
        await rm(root, { recursive: true, force: true });
      }
    }, 90_000);
  }
);
