import type { AdmittedGatewayCodexModelSettings } from '../../../src/control-plane/admitted-gateway-codex-model-settings';
import { EventEmitter } from 'events';
import nock from 'nock';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import {
  CodexProvider,
  type CodexContextGatewayInvocationConfig,
} from '../../../src/providers/codex';
import { RateLimitError } from '../../../src/providers/base';
import { buildReviewFindingsSchema } from '../../../src/providers/review-output';
import { logger } from '../../../src/utils/logger';
import {
  codexGatewayConfiguration,
  AccountGatewayModelTransport,
  ACCOUNT_GATEWAY_BOUNDS,
  LOCAL_MODEL_CAPABILITY_ENV,
  normalizeCodexGatewayServiceTier,
  startLocalGatewayModelTransport,
  startDirectOpenRouterModelTransport,
  type LocalGatewayModelTransport,
} from '../../../src/review-orchestration/infrastructure/account-gateway-model-transport';

jest.mock('child_process', () => ({
  spawn: jest.fn(),
  spawnSync: jest.fn(),
}));

const spawnMock = spawn as unknown as jest.Mock;
const spawnSyncMock = spawnSync as unknown as jest.Mock;

function overridePrivate(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    value,
    writable: true,
  });
}

function createMockProcess(onStart?: (proc: any) => void, closeCode = 0): any {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn();
  proc.pid = 12345;

  process.nextTick(() => {
    onStart?.(proc);
    proc.emit('close', closeCode);
  });

  return proc;
}

function contextGatewayConfig(
  suffix = 'one'
): CodexContextGatewayInvocationConfig {
  return {
    command: process.execPath,
    args: ['/tmp/reviewrouter-context-gateway.js'],
    cwd: '/tmp/reviewrouter-checkout',
    gatewayBinaryHash: 'a'.repeat(64),
    gatewayPolicyVersion: 'context-gateway-v3',
    enabledTools: [
      'review_read_file',
      'review_list_directory',
      'review_search_text',
      'review_git_fact',
    ],
    runtimeEnvironment: {
      REVIEWROUTER_CONTEXT_GATEWAY_POLICY_VERSION: 'context-gateway-v3',
      REVIEWROUTER_CONTEXT_SESSION_ID: `session-${suffix}`,
      REVIEWROUTER_CONTEXT_ROOT: '/tmp/reviewrouter-checkout',
      REVIEWROUTER_CONTEXT_TRANSCRIPT_PATH: `/tmp/transcript-${suffix}.json`,
      REVIEWROUTER_CONTEXT_REPLAY_MATERIAL_PATH: `/tmp/replay-${suffix}.json`,
      REVIEWROUTER_CONTEXT_GATEWAY_BINARY_HASH: 'a'.repeat(64),
      REVIEWROUTER_CONTEXT_CHECKOUT_TREE_OID: 'b'.repeat(40),
      REVIEWROUTER_CONTEXT_MERGE_BASE_TREE_OID: 'c'.repeat(40),
      REVIEWROUTER_CONTEXT_EVENT_CHAIN_SEED_HASH: 'c'.repeat(64),
      REVIEWROUTER_CONTEXT_BASE_SHA: 'd'.repeat(40),
      REVIEWROUTER_CONTEXT_MERGE_BASE_SHA: 'f'.repeat(40),
      REVIEWROUTER_CONTEXT_HEAD_SHA: 'e'.repeat(40),
      REVIEWROUTER_CONTEXT_GATEWAY_MAX_OPERATIONS: '128',
    },
  };
}

function contextGatewayV4Config(): CodexContextGatewayInvocationConfig {
  const gateway = contextGatewayConfig('v4');
  return {
    ...gateway,
    gatewayPolicyVersion: 'context-gateway-v4',
    enabledTools: [
      'review_read_file',
      'review_list_directory',
      'review_search_text',
      'review_canonical_inventory',
      'review_git_fact',
    ],
    runtimeEnvironment: {
      ...gateway.runtimeEnvironment,
      REVIEWROUTER_CONTEXT_GATEWAY_POLICY_VERSION: 'context-gateway-v4',
    },
  };
}

describe('CodexProvider', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    spawnSyncMock.mockReturnValue({ status: 0, stdout: '', stderr: '' });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it.each([
    [undefined, 'minimal'],
    ['ultra', 'max'],
    [null, null],
  ] as const)(
    'pins managed Codex exec reasoning %s as %s despite ambient xhigh',
    async (saved, effective) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'managed-codex-exec-')
      );
      const cwd = process.cwd();
      const previous = { ...process.env };
      const model = 'gpt-5.4-future';
      const settings: AdmittedGatewayCodexModelSettings = {
        model,
        reasoning:
          saved === null
            ? null
            : { allowed: ['minimal', 'max'], default: 'minimal' },
      };
      try {
        process.chdir(root);
        process.env.CODEX_REASONING_EFFORT = 'xhigh';
        const home = path.join(root, 'home');
        fs.mkdirSync(home);
        const gateway: LocalGatewayModelTransport = {
          baseUrl: 'http://127.0.0.1:1/v1',
          environment: { CODEX_HOME: home },
          configuration: codexGatewayConfiguration('http://127.0.0.1:1'),
          actualModel: () => model,
          failureFact: () => undefined,
          dispose: async () => {},
        };
        const provider = new CodexProvider(model, {
          agenticContext: false,
          accountGateway: gateway,
          accountGatewayModelSettings: settings,
          ...(saved === null || saved === undefined
            ? {}
            : { accountGatewaySavedReasoningEffort: saved }),
        });
        overridePrivate(
          provider,
          'resolveBinary',
          jest.fn().mockResolvedValue('/mock/codex')
        );
        const prepared = await provider.prepareInvocation('review input', 1000);
        const args = prepared.request.argsTemplate;
        const catalogPath = path.join(home, 'reviewrouter-model-catalog.json');
        expect(args).toContain(
          `model_catalog_json=${JSON.stringify(catalogPath)}`
        );
        if (effective === null)
          expect(
            args.some((arg: string) =>
              arg.startsWith('model_reasoning_effort=')
            )
          ).toBe(false);
        else expect(args).toContain(`model_reasoning_effort="${effective}"`);
        expect(args).not.toContain('model_reasoning_effort="xhigh"');
        const descriptor = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
          .models[0];
        expect(descriptor).toMatchObject({
          slug: model,
          default_reasoning_level: saved === null ? null : 'minimal',
          use_responses_lite: false,
        });
        expect(process.env.CODEX_REASONING_EFFORT).toBe('xhigh');
      } finally {
        process.chdir(cwd);
        process.env = previous;
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.each([undefined, 'mimo'] as const)(
    'pins bounded MiMo metadata to the fresh gateway home on repeated preparations (modelProvider=%s)',
    async (modelProvider) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mimo-catalog-test-'));
      const cwd = process.cwd();
      // Frozen official MiMo metadata; independent of the production helper.
      const bounded = {
        models: [
          {
            slug: 'mimo-v2.6-pro',
            display_name: 'MiMo-V2.6-Pro',
            description: 'Xiaomi MiMo: MiMo-V2.6-Pro',
            base_instructions: '',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [
              {
                effort: 'none',
                description: 'No extra reasoning for faster responses',
              },
              {
                effort: 'low',
                description: 'Fast responses with lighter reasoning',
              },
              {
                effort: 'medium',
                description:
                  'Balances speed and reasoning depth for everyday tasks',
              },
              {
                effort: 'high',
                description: 'Greater reasoning depth for complex problems',
              },
            ],
            shell_type: 'unified_exec',
            visibility: 'list',
            supported_in_api: true,
            priority: 0,
            support_verbosity: false,
            apply_patch_tool_type: 'freeform',
            truncation_policy: { mode: 'tokens', limit: 10000 },
            supports_parallel_tool_calls: false,
            context_window: 1048576,
            max_context_window: 1048576,
            auto_compact_token_limit: null,
            comp_hash: '3000',
            default_reasoning_summary: 'none',
            input_modalities: ['text', 'image'],
            supports_image_detail_original: true,
            experimental_supported_tools: ['send_user_message_async', 'clock'],
            use_responses_lite: true,
            tool_mode: 'code_mode_only',
            multi_agent_version: 'v2',
            include_skills_usage_instructions: false,
            include_apps_usage_instructions: false,
            include_plugin_usage_instructions: false,
            auto_review_model_override: null,
            model_specialty: null,
          },
        ],
      };
      try {
        const home = path.join(root, 'fresh-home');
        const checkout = path.join(root, 'checkout');
        const callerHome = path.join(root, 'caller-home');
        fs.mkdirSync(home);
        fs.mkdirSync(callerHome);
        fs.mkdirSync(path.join(checkout, '.codex'), { recursive: true });
        const callerCatalog = path.join(callerHome, 'untrusted.json');
        fs.writeFileSync(callerCatalog, 'caller sentinel');
        const checkoutConfig = path.join(checkout, '.codex/config.toml');
        const untrustedConfig = `model_catalog_json=${JSON.stringify(callerCatalog)}\n`;
        fs.writeFileSync(checkoutConfig, untrustedConfig);
        process.env.CODEX_HOME = callerHome;
        process.env.CODEX_CONFIG_TOML = untrustedConfig;
        delete process.env.MIMO_TOKEN_PLAN_API_KEY;
        process.chdir(checkout);
        const gateway: LocalGatewayModelTransport = {
          baseUrl: 'http://127.0.0.1:1/v1',
          environment: { CODEX_HOME: home },
          configuration: codexGatewayConfiguration('http://127.0.0.1:1'),
          actualModel: () => 'mimo-v2.6-pro',
          failureFact: () => undefined,
          dispose: async () => {},
        };
        const provider = new CodexProvider('mimo-v2.6-pro', {
          agenticContext: false,
          accountGateway: gateway,
          ...(modelProvider ? { modelProvider } : {}),
        });
        overridePrivate(
          provider,
          'resolveBinary',
          jest.fn().mockResolvedValue('/mock/codex')
        );
        const first = await provider.prepareInvocation('review input', 1_000);
        const catalogPath = path.join(home, 'reviewrouter-model-catalog.json');
        const catalogBytes = fs.readFileSync(catalogPath, 'utf8');
        const catalog = JSON.parse(catalogBytes);
        expect(Object.keys(catalog)).toEqual(['models']);
        expect(catalog.models).toEqual(bounded.models);
        expect(catalog.models).toHaveLength(1);
        expect(catalog.models[0]).toMatchObject({
          use_responses_lite: true,
          apply_patch_tool_type: 'freeform',
          tool_mode: 'code_mode_only',
          supports_parallel_tool_calls: false,
        });
        const setting = `model_catalog_json=${JSON.stringify(catalogPath)}`;
        const configBytes =
          [...gateway.configuration, setting].join('\n') + '\n';
        const gatewayConfig = fs.readFileSync(
          path.join(home, 'config.toml'),
          'utf8'
        );
        expect(gatewayConfig).toBe(configBytes);
        expect(gatewayConfig).not.toContain('MIMO_TOKEN_PLAN_API_KEY');
        expect(gatewayConfig).not.toContain('model_providers.mimo.');
        expect(first.request.argsTemplate).toContain('web_search="disabled"');
        expect(first.request.argsTemplate).not.toContain(
          'model_provider="mimo"'
        );
        expect(first.request.argsTemplate).not.toContain(
          'model_providers.mimo.env_key="MIMO_TOKEN_PLAN_API_KEY"'
        );
        expect(first.request.argsTemplate.join('\n')).not.toContain(
          'token-plan-sgp.xiaomimimo.com'
        );
        expect(fs.statSync(catalogPath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.join(home, 'config.toml')).mode & 0o777).toBe(
          0o600
        );
        expect(first.request.argsTemplate.slice(-3)).toEqual([
          '-c',
          setting,
          '-',
        ]);
        expect(first.request.environment.CODEX_HOME).toBe(home);
        expect(first.request.environment).not.toHaveProperty(
          'MIMO_TOKEN_PLAN_API_KEY'
        );
        const second = await provider.prepareInvocation('review input', 1_000);
        expect(second.request.argsTemplate).toEqual(first.request.argsTemplate);
        expect(fs.readFileSync(catalogPath, 'utf8')).toBe(catalogBytes);
        expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe(
          configBytes
        );
        expect(fs.readFileSync(checkoutConfig, 'utf8')).toBe(untrustedConfig);
        expect(fs.readFileSync(callerCatalog, 'utf8')).toBe('caller sentinel');
        expect(fs.readdirSync(callerHome)).toEqual(['untrusted.json']);
        expect(spawnMock).not.toHaveBeenCalled();
        expect(spawnSyncMock).not.toHaveBeenCalled();
      } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  // Regression: the gateway home was passed as a credential, so the lease
  // runtime_config guard rejected a valid review before the exec spawn.
  it('executes gateway reviews with frozen runtime home and credential-only leases', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-lease-test-'));
    const token = 'local-model-test-token';
    const final = JSON.stringify({
      findings: [
        {
          file: 'src/example.ts',
          startLine: null,
          line: 7,
          endLine: null,
          severity: 'major',
          title: 'Missing bounds check',
          message: 'The changed lookup can read past the end of the array.',
          suggestion: null,
        },
      ],
      revalidations: [],
    });
    const gateway: LocalGatewayModelTransport = {
      baseUrl: 'http://127.0.0.1:1/v1',
      environment: {
        CODEX_HOME: home,
        REVIEWROUTER_LOCAL_MODEL_TOKEN: token,
      },
      configuration: [
        'model_provider="reviewrouter_account_gateway"',
        'model_providers.reviewrouter_account_gateway.env_key="REVIEWROUTER_LOCAL_MODEL_TOKEN"',
      ],
      actualModel: () => 'mimo-v2.6-pro',
      failureFact: () => undefined,
      dispose: async () => {},
    };
    const provider = new CodexProvider('mimo-v2.6-pro', {
      agenticContext: false,
      accountGateway: gateway,
    });
    overridePrivate(
      provider,
      'resolveBinary',
      jest.fn().mockResolvedValue('/mock/codex')
    );
    const setting = `model_catalog_json=${JSON.stringify(
      path.join(home, 'reviewrouter-model-catalog.json')
    )}`;
    const config = [...gateway.configuration, setting].join('\n') + '\n';
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      createMockProcess(() => {
        fs.writeFileSync(
          args[args.indexOf('--output-last-message') + 1],
          final
        );
      })
    );
    try {
      const contextGateway = contextGatewayV4Config();
      const invocation = await provider.prepareInvocation(
        'review input',
        1_000,
        undefined,
        contextGateway
      );
      expect(invocation.request.environment).toMatchObject(
        contextGateway.runtimeEnvironment
      );
      expect(Object.isFrozen(invocation.request.environment)).toBe(true);
      expect(invocation.request.environment.CODEX_HOME).toBe(home);
      expect(
        invocation.request.environment.REVIEWROUTER_LOCAL_MODEL_TOKEN
      ).toBeUndefined();
      expect(JSON.stringify(invocation.request)).not.toContain(token);
      expect(invocation.observableInputPreimage).not.toContain(token);
      await expect(
        provider.executePreparedInvocation(invocation, {
          environment: { CODEX_HOME: path.join(home, 'caller-override') },
        })
      ).rejects.toThrow('provider_credential_lease_contains_runtime_config');
      expect(spawnMock).not.toHaveBeenCalled();

      const preparedResult =
        await provider.executePreparedInvocation(invocation);
      expect(preparedResult.content).toBe(final);
      expect(preparedResult.findings).toEqual([
        {
          file: 'src/example.ts',
          line: 7,
          severity: 'major',
          title: 'Missing bounds check',
          message: 'The changed lookup can read past the end of the array.',
        },
      ]);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0][0]).toBe('/mock/codex');
      expect(spawnMock.mock.calls[0][1][0]).toBe('exec');
      expect(spawnMock.mock.calls[0][1]).toEqual(
        expect.arrayContaining([
          ...gateway.configuration,
          setting,
          `mcp_servers.reviewrouter.command=${JSON.stringify(contextGateway.command)}`,
          `mcp_servers.reviewrouter.args=${JSON.stringify(contextGateway.args)}`,
          `mcp_servers.reviewrouter.cwd=${JSON.stringify(contextGateway.cwd)}`,
          'mcp_servers.reviewrouter.required=true',
          `mcp_servers.reviewrouter.enabled_tools=${JSON.stringify(contextGateway.enabledTools)}`,
        ])
      );
      expect(spawnMock.mock.calls[0][2].env).toMatchObject({
        CODEX_HOME: home,
        REVIEWROUTER_LOCAL_MODEL_TOKEN: token,
      });
      expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe(
        config
      );

      spawnMock.mockClear();
      const directResult = await provider.review('review input', 1_000);
      expect(directResult.content).toBe(final);
      expect(directResult.findings).toEqual(preparedResult.findings);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0][0]).toBe('/mock/codex');
      expect(spawnMock.mock.calls[0][1][0]).toBe('exec');
      expect(spawnMock.mock.calls[0][1]).toEqual(
        expect.arrayContaining([...gateway.configuration, setting])
      );
      expect(spawnMock.mock.calls[0][2].env).toMatchObject({
        CODEX_HOME: home,
        REVIEWROUTER_LOCAL_MODEL_TOKEN: token,
      });
      expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe(
        config
      );
      expect(spawnSyncMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['codex', 'openrouter', 'unmapped-gateway'] as const)(
    'leaves %s catalog and home behavior unchanged',
    async (mode) => {
      const home = fs.mkdtempSync(
        path.join(os.tmpdir(), 'generic-catalog-test-')
      );
      try {
        process.env.CODEX_HOME = home;
        process.env.CODEX_CONFIG_TOML =
          'model_catalog_json="/caller/untrusted.json"';
        const provider = new CodexProvider(
          mode === 'unmapped-gateway' ? 'gpt-test' : 'mimo-v2.6-pro',
          {
            agenticContext: false,
            ...(mode === 'openrouter'
              ? { modelProvider: 'openrouter' as const }
              : {}),
            ...(mode === 'unmapped-gateway'
              ? {
                  accountGateway: {
                    baseUrl: 'http://127.0.0.1:1/v1',
                    environment: { CODEX_HOME: home },
                    configuration: [
                      'model_provider="reviewrouter_account_gateway"',
                    ],
                    actualModel: () => 'gpt-test',
                    failureFact: () => undefined,
                    dispose: async () => {},
                  },
                }
              : {}),
          }
        );
        overridePrivate(
          provider,
          'resolveBinary',
          jest.fn().mockResolvedValue('/mock/codex')
        );
        const invocation = await provider.prepareInvocation(
          'review input',
          1_000
        );
        expect(fs.readdirSync(home)).toEqual([]);
        expect(
          invocation.request.argsTemplate.some((arg) =>
            arg.startsWith('model_catalog_json=')
          )
        ).toBe(false);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it('builds read-only agentic exec args without dangerous sandbox bypass', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      outputSchemaFile: '/tmp/codex-schema.json',
      eventAudit: true,
    });

    expect(args).toContain('exec');
    expect(args).toContain('--sandbox');
    expect(args).toContain('read-only');
    expect(args).toContain('--ephemeral');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--ignore-rules');
    expect(args).toContain('--output-schema');
    expect(args).toContain('/tmp/codex-schema.json');
    expect(args).toContain('--output-last-message');
    expect(args).toContain('/tmp/codex-output.txt');
    expect(args).toContain('--json');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('allows generated CODEX_HOME config in fork agentic sandbox mode', () => {
    process.env.REVIEWROUTER_FORK_AGENTIC_SANDBOX = 'true';
    const provider = new CodexProvider('gpt-5.5');
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      outputSchemaFile: '/tmp/codex-schema.json',
      eventAudit: true,
    });

    expect(args).not.toContain('--ignore-user-config');
    expect(args).toContain('--ignore-rules');
    expect(args).toContain('--sandbox');
    expect(args).toContain('read-only');
  });

  it('can request JSON events for agentic audit without enabling verbose event audit', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      jsonEvents: true,
      eventAudit: false,
    });

    expect(args).toContain('--json');
  });

  it('can route Codex CLI through OpenRouter without user config', () => {
    const provider = new CodexProvider('openai/gpt-5.3-codex', {
      modelProvider: 'openrouter',
      providerNamePrefix: 'codex-openrouter',
    });
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      outputSchemaFile: '/tmp/codex-schema.json',
    });

    expect(provider.name).toBe('codex-openrouter/openai/gpt-5.3-codex');
    expect(args).toEqual(
      expect.arrayContaining([
        '-c',
        'model_provider="openrouter"',
        'model_providers.openrouter.name="openrouter"',
        'model_providers.openrouter.base_url="https://openrouter.ai/api/v1"',
        'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
      ])
    );
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--output-schema');
  });

  it('can route Codex CLI through MiMo Token Plan without user config', () => {
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      providerNamePrefix: 'codex-mimo',
    });
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      outputSchemaFile: '/tmp/codex-schema.json',
    });

    expect(provider.name).toBe('codex-mimo/mimo-v2.6-pro');
    expect(args).toEqual(
      expect.arrayContaining([
        '-c',
        'model_provider="mimo"',
        'model_providers.mimo.name="MiMo Token Plan"',
        'model_providers.mimo.base_url="https://token-plan-sgp.xiaomimimo.com/v1"',
        'model_providers.mimo.wire_api="responses"',
        'model_providers.mimo.env_key="MIMO_TOKEN_PLAN_API_KEY"',
        'web_search="disabled"',
      ])
    );
    expect(args).toContain('--ignore-user-config');
    expect(args).not.toContain('--output-schema');
    expect(args).not.toContain('/tmp/codex-schema.json');
  });

  it('prepares MiMo review without a CLI schema while keeping read-only exploration', async () => {
    process.env.MIMO_TOKEN_PLAN_API_KEY = 'mimo-provider-test';
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      agenticContext: true,
    });
    overridePrivate(provider, 'resolveBinary', async () => '/tmp/fake-codex');
    const invocation = await provider.prepareInvocation('review prompt', 1000);
    const { request } = invocation;
    const args = request.argsTemplate;

    expect(args).not.toContain('--output-schema');
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(request.prompt).toContain('run read-only exploration commands');
    expect(request.outputSchema).toEqual(buildReviewFindingsSchema());
    expect(request.environment.MIMO_TOKEN_PLAN_API_KEY).toBeUndefined();
  });

  it('validates MiMo review output locally after a prepared invocation', async () => {
    process.env.MIMO_TOKEN_PLAN_API_KEY = 'mimo-provider-test';
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      agenticContext: false,
    });
    overridePrivate(provider, 'resolveBinary', async () => '/tmp/fake-codex');
    const invocation = await provider.prepareInvocation('review prompt', 1000);
    const validFinding = {
      file: 'src/app.ts',
      startLine: null,
      line: 1,
      endLine: null,
      severity: 'major',
      category: 'correctness',
      title: 'Crash',
      message: 'Evidence',
      suggestion: null,
    };
    let response = JSON.stringify({
      findings: [validFinding],
      revalidations: [],
    });
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      createMockProcess(() => {
        fs.writeFileSync(
          args[args.indexOf('--output-last-message') + 1],
          response
        );
      })
    );

    await expect(
      provider.executePreparedInvocation(invocation)
    ).resolves.toMatchObject({
      findings: [{ file: 'src/app.ts', line: 1, severity: 'major' }],
      revalidations: [],
    });
    expect(spawnMock.mock.calls[0][1]).not.toContain('--output-schema');
    response = JSON.stringify({
      findings: [{ ...validFinding, suggestion: undefined }],
      revalidations: [],
    });
    await expect(
      provider.executePreparedInvocation(invocation)
    ).rejects.toThrow('Codex CLI returned invalid review JSON');
    response = JSON.stringify({
      findings: [validFinding],
      revalidations: [{ targetId: 'target', verdict: 'invalid' }],
    });
    await expect(
      provider.executePreparedInvocation(invocation)
    ).rejects.toThrow('Codex CLI returned invalid review JSON');
    response = JSON.stringify({
      findings: [validFinding],
      revalidations: [],
      extra: true,
    });
    await expect(
      provider.executePreparedInvocation(invocation)
    ).rejects.toThrow('Codex CLI returned invalid review JSON');
  });

  it('validates MiMo structured prompts locally without a CLI schema', async () => {
    process.env.MIMO_TOKEN_PLAN_API_KEY = 'mimo-provider-test';
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
    });
    overridePrivate(provider, 'resolveBinary', async () => '/tmp/fake-codex');
    let response = '{"ok":true}';
    let providerInput = '';
    spawnMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        options: { stdio: [number, string, string] }
      ) => {
        providerInput = fs.readFileSync(options.stdio[0], 'utf8');
        return createMockProcess(() => {
          fs.writeFileSync(
            args[args.indexOf('--output-last-message') + 1],
            response
          );
        });
      }
    );
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    };

    await expect(
      provider.runStructuredPrompt('Return JSON', schema, 1000)
    ).resolves.toBe(response);
    expect(spawnMock.mock.calls[0][1]).not.toContain('--output-schema');
    expect(providerInput).toContain('Return JSON');
    expect(providerInput).toContain('"required":["ok"]');
    expect(providerInput).toContain('"properties":{"ok":{"type":"boolean"}}');
    expect(providerInput).toContain('"additionalProperties":false');
    response = '{"ok":"true"}';
    await expect(
      provider.runStructuredPrompt('Return JSON', schema, 1000)
    ).rejects.toThrow('Codex CLI returned invalid structured JSON');
  });

  it('keeps shell tools available while excluding provider credentials from their environment', () => {
    process.env.MIMO_TOKEN_PLAN_API_KEY = 'mimo-provider-test';
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      providerNamePrefix: 'codex-mimo',
    });
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
    });

    expect(args).toEqual(
      expect.arrayContaining([
        '-c',
        'shell_environment_policy.ignore_default_excludes=false',
        'shell_environment_policy.filters={OPENAI_API_KEY="exclude",OPENROUTER_API_KEY="exclude",MIMO_TOKEN_PLAN_API_KEY="exclude",KIMI_CODE_API_KEY="exclude"}',
      ])
    );
    expect(args).not.toContain('shell_tool');
    expect(
      (provider as any).buildSafeEnv(false, {
        forkSandbox: false,
        modelProvider: 'mimo',
      }).MIMO_TOKEN_PLAN_API_KEY
    ).toBe('mimo-provider-test');
  });

  it.each([false, true])(
    'keeps direct provider T0 tools confined with Context Gateway=%s',
    async (withContext) => {
      process.env.OPENROUTER_API_KEY = 'direct-model-credential';
      process.env.REVIEWROUTER_FORK_AGENTIC_SANDBOX = 'true';
      const provider = new CodexProvider('vendor/model', {
        modelProvider: 'openrouter',
        providerNamePrefix: 'openrouter',
        agenticContext: withContext,
        disableBuiltinTools: true,
        waitForProcessClose: true,
      });
      overridePrivate(
        provider,
        'resolveBinary',
        async () => '/qualified/codex'
      );
      const prepared = await provider.prepareInvocation(
        'Review the captured patch.',
        1000,
        undefined,
        withContext ? contextGatewayV4Config() : undefined
      );
      const args = prepared.request.argsTemplate;
      expect(prepared.request.acceptReviewOutputOnNonZero).toBe(false);
      expect(args).toContain('--ignore-user-config');
      expect(args).toContain('mcp_servers={}');
      expect(
        args.some((argument) =>
          argument.startsWith('mcp_servers.reviewrouter.enabled_tools=')
        )
      ).toBe(withContext);
      for (const feature of [
        'shell_tool',
        'unified_exec',
        'js_repl',
        'computer_use',
      ]) {
        expect(
          args.some(
            (argument, index) =>
              argument === '--disable' && args[index + 1] === feature
          )
        ).toBe(true);
      }
      expect(args).toContain(
        'model_providers.openrouter.env_key="OPENROUTER_API_KEY"'
      );
      expect(args).toContain(
        'shell_environment_policy.filters={OPENAI_API_KEY="exclude",OPENROUTER_API_KEY="exclude",MIMO_TOKEN_PLAN_API_KEY="exclude",KIMI_CODE_API_KEY="exclude"}'
      );
      expect(prepared.providerName).toBe('openrouter/vendor/model');
      expect(prepared.request.environment.OPENROUTER_API_KEY).toBeUndefined();
      expect(prepared.observableInputPreimage).not.toContain(
        'direct-model-credential'
      );
    }
  );

  it('directs MiMo authentication failures to the MiMo credential', () => {
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      providerNamePrefix: 'codex-mimo',
    });
    const message = (provider as any).withActionableAuthHint(
      '401 unauthorized from MiMo Token Plan'
    );

    expect(message).toContain('Verify MIMO_TOKEN_PLAN_API_KEY');
    expect(message).not.toContain('codex login');
    expect(message).not.toContain('OPENAI_API_KEY');

    expect((provider as any).withActionableAuthHint(message)).toBe(message);
  });

  it('fails before Codex CLI preparation when the MiMo Token Plan key is absent', async () => {
    delete process.env.MIMO_TOKEN_PLAN_API_KEY;
    spawnMock.mockImplementation(() => {
      throw new Error(
        'Codex CLI resolution must not start without credentials'
      );
    });
    const provider = new CodexProvider('mimo-v2.6-pro', {
      modelProvider: 'mimo',
      providerNamePrefix: 'codex-mimo',
    });

    await expect(
      provider.prepareInvocation('review prompt', 1000)
    ).rejects.toThrow(
      'codex_mimo_api_key_missing: MIMO_TOKEN_PLAN_API_KEY is required for codex-mimo/mimo-v2.6-pro'
    );
  });

  it('can keep public OpenRouter provider identity while stripping instance suffix from Codex model', () => {
    const provider = new CodexProvider('openai/gpt-oss-120b:free', {
      modelProvider: 'openrouter',
      providerNamePrefix: 'openrouter',
      providerNameModel: 'openai/gpt-oss-120b:free#8',
    });
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
    });

    expect(provider.name).toBe('openrouter/openai/gpt-oss-120b:free#8');
    expect(args).toContain('openai/gpt-oss-120b:free');
    expect(args).not.toContain('openai/gpt-oss-120b:free#8');
  });

  it('uses lightweight health checks by default to avoid consuming Codex usage', async () => {
    spawnMock.mockImplementation((_cmd: string, _args: string[]) =>
      createMockProcess()
    );

    const provider = new CodexProvider('gpt-5.4-mini');
    await expect(provider.healthCheck(1000)).resolves.toBe(true);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('supports explicit exec health checks when requested', async () => {
    process.env.CODEX_HEALTHCHECK_MODE = 'exec';
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(args[outputIndex + 1], 'codex-health-ok');
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini');
    await expect(provider.healthCheck(1000)).resolves.toBe(true);

    const execCall = spawnMock.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );
    expect(execCall).toBeTruthy();
    expect(execCall?.[1]).toContain('gpt-5.4-mini');
  });

  it('logs normalized failures without exposing the original stack', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const providerError = new Error("You've hit your usage limit.");
    providerError.stack = 'provider stack with bearer-secret-value';
    jest
      .spyOn(provider as any, 'executePreparedDetailed')
      .mockRejectedValue(providerError);
    const logError = jest
      .spyOn(logger, 'error')
      .mockImplementation(() => undefined);

    await expect(provider.executePreparedInvocation({} as any)).rejects.toThrow(
      'usage limit'
    );

    expect(logError).toHaveBeenCalledWith(
      'Codex provider failed: codex/gpt-5.4-mini',
      { error: "You've hit your usage limit." }
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain(
      'bearer-secret-value'
    );
  });

  it('can disable interactive/tool features for isolated discussion prompts', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const args = (provider as any).buildExecArgs({
      healthCheck: false,
      outputLastMessageFile: '/tmp/codex-output.txt',
      outputSchemaFile: '/tmp/codex-schema.json',
      disableTools: true,
      skipGitRepoCheck: true,
    });

    expect(args).toEqual(
      expect.arrayContaining([
        '--skip-git-repo-check',
        '--disable',
        'shell_tool',
        'unified_exec',
        'browser_use',
        'computer_use',
        'multi_agent',
        'apps',
        'plugins',
        'hooks',
        'memories',
        'external_agent_memory_import',
        'chronicle',
      ])
    );
    expect(isFeatureDisabled(args, 'apps')).toBe(true);
    expect(isFeatureDisabled(args, 'multi_agent_v2')).toBe(true);
    expect(args.indexOf('--skip-git-repo-check')).toBe(1);
  });

  it('confines context-gateway reviews to the allowlisted MCP server', () => {
    process.env.REVIEWROUTER_CONTEXT_GATEWAY_SECRET =
      'must-not-appear-in-cli-args';
    const provider = new CodexProvider('gpt-5.4-mini');
    const gateway = contextGatewayConfig();
    const args = (provider as any).buildExecArgs(
      {
        healthCheck: false,
        outputLastMessageFile: '/tmp/codex-output.txt',
        outputSchemaFile: '/tmp/codex-schema.json',
        jsonEvents: true,
      },
      undefined,
      gateway
    );

    expect(args).toEqual(
      expect.arrayContaining([
        '--disable',
        'shell_tool',
        'unified_exec',
        'browser_use',
        'computer_use',
        'web_search_request',
        'multi_agent',
        'apps',
        'plugins',
        'hooks',
        'memories',
        'external_agent_memory_import',
        'chronicle',
        '-c',
        'mcp_servers={}',
        `mcp_servers.reviewrouter.command=${JSON.stringify(process.execPath)}`,
        `mcp_servers.reviewrouter.args=${JSON.stringify(gateway.args)}`,
        `mcp_servers.reviewrouter.env_vars=${JSON.stringify(
          [
            ...Object.keys(gateway.runtimeEnvironment),
            'REVIEWROUTER_CONTEXT_GATEWAY_SECRET',
          ].sort()
        )}`,
        'mcp_servers.reviewrouter.required=true',
        'mcp_servers.reviewrouter.startup_timeout_sec=45',
      ])
    );
    expect(isFeatureDisabled(args, 'apps')).toBe(true);
    expect(isFeatureDisabled(args, 'multi_agent_v2')).toBe(true);
    expect(args.join('\n')).toContain(
      'mcp_servers.reviewrouter.enabled_tools='
    );
    expect(args.join('\n')).not.toContain('must-not-appear-in-cli-args');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('accepts the versioned v4 context-gateway tool and environment contract', () => {
    const provider = new CodexProvider('gpt-5.5');
    const gateway = contextGatewayV4Config();

    expect(() =>
      (provider as any).validateContextGatewayConfig(gateway)
    ).not.toThrow();
  });

  it('rejects a context-gateway tool set from a different policy version', () => {
    const provider = new CodexProvider('gpt-5.5');
    const v4 = contextGatewayV4Config();
    const mismatched = {
      ...v4,
      gatewayPolicyVersion: 'context-gateway-v3',
      runtimeEnvironment: {
        ...v4.runtimeEnvironment,
        REVIEWROUTER_CONTEXT_GATEWAY_POLICY_VERSION: 'context-gateway-v3',
      },
    };

    expect(() =>
      (provider as any).validateContextGatewayConfig(mismatched)
    ).toThrow('codex_context_gateway_tool_policy_invalid');
  });

  it('rejects a context-gateway runtime policy mismatch', () => {
    const provider = new CodexProvider('gpt-5.5');
    const v4 = contextGatewayV4Config();
    const mismatched = {
      ...v4,
      runtimeEnvironment: {
        ...v4.runtimeEnvironment,
        REVIEWROUTER_CONTEXT_GATEWAY_POLICY_VERSION: 'context-gateway-v3',
      },
    };

    expect(() =>
      (provider as any).validateContextGatewayConfig(mismatched)
    ).toThrow('codex_context_gateway_environment_incomplete');
  });

  it('rejects an unknown context-gateway policy version', () => {
    const provider = new CodexProvider('gpt-5.5');
    const v4 = contextGatewayV4Config();
    const unknown = {
      ...v4,
      gatewayPolicyVersion: 'context-gateway-v5',
      runtimeEnvironment: {
        ...v4.runtimeEnvironment,
        REVIEWROUTER_CONTEXT_GATEWAY_POLICY_VERSION: 'context-gateway-v5',
      },
    };

    expect(() =>
      (provider as any).validateContextGatewayConfig(unknown)
    ).toThrow('codex_context_gateway_config_invalid');
  });

  it('does not delegate the required changed-paths witness to the model', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const gateway = contextGatewayConfig();
    const prompt = (provider as any).wrapContextGatewayReviewPrompt(
      'deterministic review input',
      gateway.enabledTools
    );

    expect(prompt).not.toContain('MUST call review_git_fact');
    expect(prompt).toContain('Then inspect changed hunks');
    expect(prompt).toContain('truncated');
    expect(prompt).toContain('complete');
    expect(prompt).toContain('do not produce final JSON');
  });

  it('lists the v4 canonical-inventory tool in the confined review prompt', () => {
    const provider = new CodexProvider('gpt-5.5');
    const gateway = contextGatewayV4Config();
    const prompt = (provider as any).wrapContextGatewayReviewPrompt(
      'deterministic review input',
      gateway.enabledTools,
      gateway.gatewayPolicyVersion
    );

    expect(prompt).toContain('- review_canonical_inventory');
    expect(prompt).toContain(
      'For every review_list_directory, review_search_text, or review_canonical_inventory result with "complete": false'
    );
    expect(prompt).toContain(
      'Continue the exact same operation and query inputs, changing only the cursor to the returned nextCursor'
    );
    expect(prompt).toContain(
      'MUST NOT abandon that cursor chain or narrow, broaden, or switch the query before it is complete'
    );
    expect(prompt).not.toContain(
      'Narrow the path/query/range or use a smaller maxResults/maxBytes follow-up'
    );
    expect(prompt).toContain(
      'For every review_read_file result with "eof": false'
    );
    expect(prompt).toContain(
      'startByte equal to the prior startByte plus byteCount'
    );
    expect(prompt).toContain('until review_read_file returns "eof": true');
    expect(prompt).toContain('MUST NOT produce final JSON');
    expect(prompt).toContain(
      'For review_list_directory, use "." to list the repository root'
    );
    expect(prompt).toContain(
      'never invent a runner or workspace absolute path'
    );

    const v3Gateway = contextGatewayConfig();
    const v3Prompt = (provider as any).wrapContextGatewayReviewPrompt(
      'deterministic review input',
      v3Gateway.enabledTools,
      v3Gateway.gatewayPolicyVersion
    );
    expect(v3Prompt).not.toContain(
      'For every review_read_file result with "eof": false'
    );
    expect(v3Prompt).not.toContain(
      'Continue the exact same operation and query inputs, changing only the cursor to the returned nextCursor'
    );
    expect(v3Prompt).toContain(
      'Narrow the path/query/range or use a smaller maxResults/maxBytes follow-up'
    );
  });

  it('keeps ephemeral runner paths and gateway session data out of semantic identity', async () => {
    spawnMock.mockImplementation(() => createMockProcess());
    const provider = new CodexProvider('gpt-5.4-mini');
    overridePrivate(
      provider,
      'resolveBinary',
      jest
        .fn()
        .mockResolvedValueOnce('/tmp/codex-install-first/bin/codex')
        .mockResolvedValueOnce('/tmp/codex-install-second/bin/codex')
    );

    process.env.CODEX_HOME = '/tmp/codex-home-first';
    process.env.PATH = '/tmp/codex-install-first/bin:/usr/bin';
    const first = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      contextGatewayConfig('first')
    );
    process.env.CODEX_HOME = '/tmp/codex-home-second';
    process.env.PATH = '/tmp/codex-install-second/bin:/usr/bin';
    const second = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      contextGatewayConfig('second')
    );

    expect(first.observableInputPreimage).toBe(second.observableInputPreimage);
    expect(first.observableInputPreimage).not.toContain('session-first');
    expect(first.observableInputPreimage).not.toContain('transcript-first');
    expect(first.observableInputPreimage).not.toContain('codex-home-first');
    expect(first.observableInputPreimage).not.toContain('codex-install-first');
    expect(first.observableInputPreimage).not.toContain('b'.repeat(40));
    expect(provider.describePreparedEnvironmentContract(first)).toEqual(
      provider.describePreparedEnvironmentContract(second)
    );
    expect(first.request.environment.REVIEWROUTER_CONTEXT_SESSION_ID).toBe(
      'session-first'
    );
  });

  it('keeps planning and materialized gateway bundle paths out of semantic identity', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    overridePrivate(
      provider,
      'resolveBinary',
      jest.fn().mockResolvedValue('/tmp/codex-install/bin/codex')
    );

    const planningGateway = contextGatewayConfig('planning');
    const planning = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      {
        ...planningGateway,
        args: [
          `${planningGateway.cwd}/.reviewrouter-runtime/dist/context-gateway.js`,
        ],
      }
    );
    const materializedGateway = contextGatewayConfig('materialized');
    const materialized = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      {
        ...materializedGateway,
        args: ['/tmp/reviewrouter-context-gateway-123/context-gateway.cjs'],
      }
    );

    expect(planning.observableInputPreimage).toBe(
      materialized.observableInputPreimage
    );
    expect(planning.observableInputPreimage).not.toContain(
      '.reviewrouter-runtime/dist/context-gateway.js'
    );
    expect(planning.observableInputPreimage).not.toContain(
      'reviewrouter-context-gateway-123'
    );
  });

  it('keeps ephemeral runner paths out of non-gateway semantic identity', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    overridePrivate(
      provider,
      'resolveBinary',
      jest
        .fn()
        .mockResolvedValueOnce('/tmp/codex-install-first/bin/codex')
        .mockResolvedValueOnce('/tmp/codex-install-second/bin/codex')
    );

    process.env.CODEX_HOME = '/tmp/codex-home-first';
    process.env.PATH = '/tmp/codex-install-first/bin:/usr/bin';
    const first = await provider.prepareInvocation(
      'same semantic prompt',
      1_000
    );
    process.env.CODEX_HOME = '/tmp/codex-home-second';
    process.env.PATH = '/tmp/codex-install-second/bin:/usr/bin';
    const second = await provider.prepareInvocation(
      'same semantic prompt',
      1_000
    );

    expect(first.observableInputPreimage).toBe(second.observableInputPreimage);
    expect(first.observableInputPreimage).not.toContain('codex-home-first');
    expect(first.observableInputPreimage).not.toContain('codex-install-first');
    expect(provider.describePreparedEnvironmentContract(first)).toEqual(
      provider.describePreparedEnvironmentContract(second)
    );
  });

  it('keeps behavior-affecting environment changes in semantic identity', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    overridePrivate(
      provider,
      'resolveBinary',
      jest.fn().mockResolvedValue('/tmp/codex-install/bin/codex')
    );
    process.env.CODEX_HOME = '/tmp/codex-home';
    process.env.PATH = '/tmp/codex-install/bin:/usr/bin';
    process.env.LANG = 'C.UTF-8';
    const first = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      contextGatewayConfig('first')
    );

    process.env.LANG = 'en_US.UTF-8';
    const second = await provider.prepareInvocation(
      'same semantic prompt',
      1_000,
      undefined,
      contextGatewayConfig('second')
    );

    expect(first.observableInputPreimage).not.toBe(
      second.observableInputPreimage
    );
    expect(provider.describePreparedEnvironmentContract(first)).not.toEqual(
      provider.describePreparedEnvironmentContract(second)
    );
  });

  it('distinguishes missing, observed, and ambiguous model telemetry', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const inspect = (stdout: string) =>
      (provider as any).inspectActualModel(stdout);

    expect(
      inspect(
        `${JSON.stringify({
          type: 'session_configured',
          model: 'gpt-5.6-codex',
        })}\n`
      )
    ).toEqual({ kind: 'observed', model: 'gpt-5.6-codex' });
    expect(
      inspect(
        [
          JSON.stringify({
            type: 'session_configured',
            model: 'gpt-5.6-codex',
          }),
          JSON.stringify({
            type: 'session_configured',
            model: 'gpt-5.5-codex',
          }),
        ].join('\n')
      )
    ).toEqual({ kind: 'ambiguous' });
    expect(
      inspect(JSON.stringify({ type: 'thread.started', model: 'forged' }))
    ).toEqual({ kind: 'missing' });
  });

  it('sanitizes spawned Codex environment', () => {
    process.env.PATH = '/usr/bin';
    process.env.HOME = '/home/runner';
    process.env.CODEX_HOME = '/tmp/codex';
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.GITHUB_TOKEN = 'gh-token';
    process.env.INPUT_GITHUB_TOKEN = 'input-token';
    process.env.OPENROUTER_API_KEY = 'or-key';

    const provider = new CodexProvider('gpt-5.4-mini');
    const env = (provider as any).buildSafeEnv();

    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/runner');
    expect(env.CODEX_HOME).toBe('/tmp/codex');
    expect(env.OPENAI_API_KEY).toBe('sk-test');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.INPUT_GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it('allows OpenRouter API key only for OpenRouter-backed Codex runs', () => {
    process.env.PATH = '/usr/bin';
    process.env.HOME = '/home/runner';
    process.env.OPENROUTER_API_KEY = 'or-key';

    const provider = new CodexProvider('openai/gpt-5.3-codex', {
      modelProvider: 'openrouter',
      providerNamePrefix: 'codex-openrouter',
    });
    const env = (provider as any).buildSafeEnv();

    expect(env.OPENROUTER_API_KEY).toBe('or-key');
  });

  it('uses REVIEWROUTER_CODEX_BINARY when provided', async () => {
    process.env.REVIEWROUTER_CODEX_BINARY = '/tmp/reviewrouter-codex';
    spawnMock.mockReturnValue(createMockProcess());

    const provider = new CodexProvider('gpt-5.4-mini');
    const binary = await (provider as any).resolveBinary();

    expect(binary).toBe('/tmp/reviewrouter-codex');
    expect(spawnMock).toHaveBeenCalledWith(
      '/tmp/reviewrouter-codex',
      ['--version'],
      expect.objectContaining({
        cwd: os.tmpdir(),
        env: expect.objectContaining({
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        }),
        stdio: 'ignore',
      })
    );
  });

  it('treats binary health check mode as a lightweight readiness check', async () => {
    process.env.CODEX_HEALTHCHECK_MODE = 'binary';

    const provider = new CodexProvider('gpt-5.4-mini');
    const healthy = await provider.healthCheck(30_000);

    expect(healthy).toBe(true);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('falls back to the prepared rotating Codex CLI install root', async () => {
    const installRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'reviewrouter-codex-cli-')
    );
    const binDir = path.join(installRoot, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const codexBinary = path.join(binDir, 'codex');
    fs.writeFileSync(codexBinary, '#!/usr/bin/env node\n');
    fs.chmodSync(codexBinary, 0o755);
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === 'codex' || cmd === 'codex-cli') {
        return createMockProcess(undefined, 1);
      }
      return createMockProcess();
    });

    try {
      const provider = new CodexProvider('gpt-5.4-mini');
      const binary = await (provider as any).resolveBinary();

      expect(binary).toBe(codexBinary);
    } finally {
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  it('trusts the pinned Codex CLI prepared by the bootstrap resolver', async () => {
    (CodexProvider as any).preparedBinaryPath = undefined;
    const failedCommands = new Set(['codex', 'codex-cli']);
    spawnMock.mockImplementation((cmd: string) => {
      if (failedCommands.has(cmd)) {
        return createMockProcess(undefined, 1);
      }
      return createMockProcess();
    });

    const provider = new CodexProvider('gpt-5.4-mini');
    const binary = await (provider as any).resolveBinary();

    expect(binary).toContain('reviewrouter-codex-cli-');
    expect(binary).toContain(path.join('node_modules', '.bin', 'codex'));
  });

  it('allows agentic review findings for concrete user-visible regressions', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const prompt = await (provider as any).wrapAgenticReviewPrompt(
      'review prompt'
    );

    expect(prompt).toContain('user-visible functional regressions');
    expect(prompt).toContain('permanent loading');
    expect(prompt).toContain('stale UI state');
    expect(prompt).toContain('create/update/delete side effects');
    expect(prompt).toContain('dead-end navigation');
    expect(prompt).toContain('wrong access control state');
    expect(prompt).toContain('changed helper/API contract regressions');
    expect(prompt).toContain('inverted boolean/filter/ignore semantics');
    expect(prompt).toContain('dropped non-string structured fields');
    expect(prompt).toContain('broken draft/recovery/delete flows');
    expect(prompt).toContain('Universal context discovery checklist');
    expect(prompt).toContain('package.json');
    expect(prompt).toContain('pubspec.lock');
    expect(prompt).toContain('go.mod');
    expect(prompt).toContain('pyproject.toml');
    expect(prompt).toContain('Cargo.toml');
    expect(prompt).toContain('trace the nearest imports/includes/exports');
    expect(prompt).toContain('treat the issue as insufficiently proven');
    expect(prompt).toContain('distinguish direct caller response handling');
    expect(prompt).toContain('does not prove other open clients');
    expect(prompt).toContain(
      'no framework evidence proves equivalent global propagation'
    );
  });

  it('adds a strict JSON-only output contract to agentic prompts', async () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const prompt = await (provider as any).wrapAgenticReviewPrompt(
      'review prompt'
    );

    expect(prompt).toContain('Return ONLY one valid JSON object');
    expect(prompt).toContain('No markdown, no prose, no code fences');
    expect(prompt).toContain('comments, trailing commas');
    expect(prompt).toContain('{"findings":[],"revalidations":[]}');
  });

  it('adds a strict JSON-only output contract to prompt-only prompts', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const prompt = (provider as any).wrapPromptOnlyReviewPrompt(
      'review prompt'
    );

    expect(prompt).toContain('Return ONLY one valid JSON object');
    expect(prompt).toContain('No markdown, no prose, no code fences');
    expect(prompt).toContain('comments, trailing commas');
    expect(prompt).toContain('{"findings":[],"revalidations":[]}');
  });

  it('never teaches Codex placeholder values that ReviewRouter rejects', async () => {
    const provider = new CodexProvider('gpt-5.6-sol');
    const gateway = contextGatewayConfig();
    const prompts = [
      (provider as any).wrapContextGatewayReviewPrompt(
        'review prompt',
        gateway.enabledTools
      ),
      await (provider as any).wrapAgenticReviewPrompt('review prompt'),
      (provider as any).wrapPromptOnlyReviewPrompt('review prompt'),
    ];

    for (const prompt of prompts) {
      expect(prompt).not.toContain('"file":"path"');
      expect(prompt).not.toContain('"title":"short"');
      expect(prompt).not.toContain('"message":"specific evidence"');
      expect(prompt).not.toContain('"targetId":"rrt_example"');
      expect(prompt).toContain(
        'never copy schema descriptions or field names as field values'
      );
    }
  });

  it('parses strict schema findings with nullable suggestion', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const findings = (provider as any).extractFindings(
      JSON.stringify({
        findings: [
          {
            file: 'src/app.ts',
            line: 42,
            severity: 'major',
            title: 'Crash',
            message: 'This can crash.',
            suggestion: null,
          },
        ],
      })
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: 'src/app.ts',
      line: 42,
      severity: 'major',
    });
    expect(findings[0].suggestion).toBeUndefined();
  });

  it('parses strict schema findings with multi-line ranges', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const findings = (provider as any).extractFindings(
      JSON.stringify({
        findings: [
          {
            file: 'src/app.ts',
            startLine: 40,
            line: 42,
            endLine: 42,
            severity: 'major',
            title: 'Crash',
            message: 'This changed block can crash.',
            suggestion: null,
          },
        ],
      })
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: 'src/app.ts',
      startLine: 40,
      line: 42,
      endLine: 42,
      severity: 'major',
    });
  });

  it('reads final review content from --output-last-message instead of stdout', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        fs.writeFileSync(outputFile, '{"findings":[]}');
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
      eventAudit: false,
    });
    const result = await provider.review('review prompt', 1000);
    const execCall = spawnMock.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(result.content).toBe('{"findings":[]}');
    expect(result.findings).toEqual([]);
    expect(execCall).toBeTruthy();
    expect(execCall?.[1]).toContain('--output-schema');
    expect(execCall?.[1]).not.toContain(
      '--dangerously-bypass-approvals-and-sandbox'
    );
  });

  it('drops GitHub workspace env for OpenRouter-backed Codex in fork sandbox mode', async () => {
    process.env.REVIEWROUTER_FORK_AGENTIC_SANDBOX = 'true';
    process.env.GITHUB_WORKSPACE = '/home/runner/work/repo/repo';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        fs.writeFileSync(outputFile, '{"findings":[]}');
      });
    });

    const provider = new CodexProvider('openai/gpt-5.3-codex', {
      agenticContext: true,
      eventAudit: false,
      modelProvider: 'openrouter',
      providerNamePrefix: 'openrouter',
    });
    await provider.review('review prompt', 1000);

    const execCall = spawnMock.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );
    expect(execCall?.[1]).toContain('model_provider="openrouter"');
    expect(execCall?.[2]?.env.OPENROUTER_API_KEY).toBe('sk-or-test');
    expect(execCall?.[2]?.env.GITHUB_WORKSPACE).toBeUndefined();
  });

  it('reruns agentic review once when empty findings have no recorded exploration', async () => {
    let execCount = 0;
    const finding = {
      findings: [
        {
          file: 'src/main/services/error/TriggerMatcher.ts',
          startLine: null,
          line: 83,
          endLine: null,
          severity: 'major',
          title: 'Ignore patterns are inverted',
          message:
            'The changed matchesIgnorePatterns helper now returns true when no ignore patterns match, so callers skip errors that should be reported.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      execCount += 1;
      return createMockProcess((proc) => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        if (execCount === 1) {
          fs.writeFileSync(outputFile, '{"findings":[],"revalidations":[]}');
          return;
        }

        proc.stdout.emit(
          'data',
          `${JSON.stringify({
            item: {
              type: 'command_execution',
              command:
                'sed -n "70,95p" src/main/services/error/TriggerMatcher.ts',
            },
          })}\n`
        );
        fs.writeFileSync(outputFile, JSON.stringify(finding));
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/main/services/error/TriggerMatcher.ts (modified, +1/-1)',
        '',
        'Diff:',
        'diff --git a/src/main/services/error/TriggerMatcher.ts b/src/main/services/error/TriggerMatcher.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(2);
    expect(execCalls[0][1]).toContain('--json');
    expect(result.findings ?? []).toHaveLength(1);
    expect(result.findings?.[0]?.title).toBe('Ignore patterns are inverted');
  });

  it('reruns agentic review when non-empty findings have no recorded exploration', async () => {
    let execCount = 0;
    const firstFinding = {
      findings: [
        {
          file: 'src/renderer/utils/memberHelpers.ts',
          startLine: null,
          line: 1353,
          endLine: null,
          severity: 'major',
          title: 'Spawn diagnostic errors are hidden',
          message:
            'The helper marks errored bootstrap-confirmed spawn entries as healthy.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };
    const exploredFinding = {
      findings: [
        {
          file: 'src/renderer/utils/memberHelpers.ts',
          startLine: null,
          line: 1353,
          endLine: null,
          severity: 'major',
          title: 'Spawn diagnostic errors are hidden after caller inspection',
          message:
            'After checking MemberList and teamRuntimeDisplayRows, the helper still renders spawn-level error diagnostics as healthy.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      execCount += 1;
      return createMockProcess((proc) => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        if (execCount === 1) {
          fs.writeFileSync(outputFile, JSON.stringify(firstFinding));
          return;
        }

        proc.stdout.emit(
          'data',
          `${JSON.stringify({
            item: {
              type: 'command_execution',
              command: 'rg -n "runtimeDiagnosticSeverity" src/renderer',
            },
          })}\n`
        );
        fs.writeFileSync(outputFile, JSON.stringify(exploredFinding));
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/renderer/utils/memberHelpers.ts (modified, +4/-1)',
        '',
        'Diff:',
        'diff --git a/src/renderer/utils/memberHelpers.ts b/src/renderer/utils/memberHelpers.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(2);
    expect(result.findings?.[0]?.title).toBe(
      'Spawn diagnostic errors are hidden after caller inspection'
    );
  });

  it('preserves first-pass findings when audit retry still lacks exploration and returns fewer findings', async () => {
    let execCount = 0;
    const firstFinding = {
      findings: [
        {
          file: 'src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts',
          startLine: 236,
          line: 240,
          endLine: 240,
          severity: 'major',
          title: 'Runtime diagnostic errors are rewritten as healthy',
          message:
            'The launch snapshot rewrites an errored runtime diagnostic as confirmed_alive.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      execCount += 1;
      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        fs.writeFileSync(
          outputFile,
          execCount === 1
            ? JSON.stringify(firstFinding)
            : '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts (modified, +8/-2)',
        '',
        'Diff:',
        'diff --git a/src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts b/src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings?.[0]?.title).toBe(
      'Runtime diagnostic errors are rewritten as healthy'
    );
  });

  it('preserves first-pass findings when audit retry still lacks exploration and returns the same count', async () => {
    let execCount = 0;
    const firstFinding = {
      findings: [
        {
          file: 'src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts',
          startLine: 236,
          line: 240,
          endLine: 240,
          severity: 'major',
          title: 'Runtime diagnostic errors are rewritten as healthy',
          message:
            'The launch snapshot rewrites an errored runtime diagnostic as confirmed_alive.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };
    const retryFinding = {
      findings: [
        {
          file: 'src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts',
          startLine: 236,
          line: 240,
          endLine: 240,
          severity: 'major',
          title:
            'Retry result without exploration should not replace first pass',
          message:
            'This retry still did not inspect repository context, so it should not replace the first finding.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      execCount += 1;
      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        fs.writeFileSync(
          outputFile,
          JSON.stringify(execCount === 1 ? firstFinding : retryFinding)
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts (modified, +8/-2)',
        '',
        'Diff:',
        'diff --git a/src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts b/src/features/team-runtime-lanes/core/domain/buildMixedPersistedLaunchSnapshot.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings?.[0]?.title).toBe(
      'Runtime diagnostic errors are rewritten as healthy'
    );
  });

  it('preserves first-pass findings when audit retry hits a Codex usage limit', async () => {
    let execCount = 0;
    const firstFinding = {
      findings: [
        {
          file: 'src/app.ts',
          startLine: null,
          line: 42,
          endLine: null,
          severity: 'major',
          title: 'Retry quota should not discard first pass',
          message:
            'The first pass produced a valid review result before the exploration retry hit quota.',
          suggestion: null,
        },
      ],
      revalidations: [],
    };

    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      execCount += 1;
      return createMockProcess(
        (proc) => {
          const outputIndex = args.indexOf('--output-last-message');
          const outputFile = args[outputIndex + 1];
          if (execCount === 1) {
            fs.writeFileSync(outputFile, JSON.stringify(firstFinding));
            return;
          }

          proc.stderr.emit(
            'data',
            "You've hit your usage limit. Visit https://example.test to purchase more credits."
          );
        },
        execCount === 1 ? 0 : 1
      );
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/app.ts (modified, +1/-1)',
        '',
        'Diff:',
        'diff --git a/src/app.ts b/src/app.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings?.[0]?.title).toBe(
      'Retry quota should not discard first pass'
    );
  });

  it('does not rerun empty agentic review when a read-only exploration command is recorded', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        const outputIndex = args.indexOf('--output-last-message');
        proc.stdout.emit(
          'data',
          `${JSON.stringify({
            item: {
              type: 'command_execution',
              command: 'git diff -- src/main/services/error/TriggerMatcher.ts',
            },
          })}\n`
        );
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/main/services/error/TriggerMatcher.ts (modified, +1/-1)',
        '',
        'Diff:',
        'diff --git a/src/main/services/error/TriggerMatcher.ts b/src/main/services/error/TriggerMatcher.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(1);
    expect(result.findings).toEqual([]);
  });

  it('does not repeat an oversized prompt only to satisfy the optional agentic audit', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    const result = await provider.review(
      [
        'Files changed:',
        '- src/generated.ts (modified, +1/-1)',
        '',
        'Diff:',
        'diff --git a/src/generated.ts b/src/generated.ts',
        'x'.repeat(120_000),
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(1);
    expect(result.findings).toEqual([]);
  });

  it('strict agentic audit reruns an oversized prompt, then fails if exploration is still missing', async () => {
    process.env.CODEX_AGENTIC_AUDIT = 'strict';
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    await expect(
      provider.review(
        [
          'Files changed:',
          '- src/app.ts (modified, +1/-1)',
          '',
          'Diff:',
          'diff --git a/src/app.ts b/src/app.ts',
          'x'.repeat(120_000),
        ].join('\n'),
        1000
      )
    ).rejects.toThrow('without recorded read-only repository exploration');

    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );
    expect(execCalls).toHaveLength(2);
  });

  it('strict agentic audit fails non-empty findings when retry still lacks exploration', async () => {
    process.env.CODEX_AGENTIC_AUDIT = 'strict';
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          JSON.stringify({
            findings: [
              {
                file: 'src/app.ts',
                startLine: null,
                line: 7,
                endLine: null,
                severity: 'major',
                title: 'State is reported as healthy',
                message:
                  'The changed branch reports a failed runtime status as healthy.',
                suggestion: null,
              },
            ],
            revalidations: [],
          })
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    await expect(
      provider.review(
        [
          'Files changed:',
          '- src/app.ts (modified, +1/-1)',
          '',
          'Diff:',
          'diff --git a/src/app.ts b/src/app.ts',
        ].join('\n'),
        1000
      )
    ).rejects.toThrow('without recorded read-only repository exploration');

    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );
    expect(execCalls).toHaveLength(2);
  });

  it('does not force JSON events or rerun when Codex agentic audit is disabled', async () => {
    process.env.CODEX_AGENTIC_AUDIT = 'off';
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: true,
    });
    await provider.review(
      [
        'Files changed:',
        '- src/app.ts (modified, +1/-1)',
        '',
        'Diff:',
        'diff --git a/src/app.ts b/src/app.ts',
      ].join('\n'),
      1000
    );
    const execCalls = spawnMock.mock.calls.filter(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );

    expect(execCalls).toHaveLength(1);
    expect(execCalls[0][1]).not.toContain('--json');
  });

  it('uses valid review JSON from --output-last-message when Codex exits non-zero', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        const outputIndex = args.indexOf('--output-last-message');
        const outputFile = args[outputIndex + 1];
        fs.writeFileSync(outputFile, '{"findings":[],"revalidations":[]}');
        proc.stderr.emit('data', 'tool command failed after final output');
      }, 1);
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: false,
    });

    const result = await provider.review('review prompt', 1000);

    expect(result.content).toBe('{"findings":[],"revalidations":[]}');
    expect(result.findings).toEqual([]);
  });

  it('rejects placeholder review JSON even when Codex exits successfully', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          JSON.stringify({
            findings: [
              {
                file: 'path',
                startLine: null,
                line: 1,
                endLine: null,
                severity: 'major',
                title: 'short',
                message: 'specific evidence',
                suggestion: null,
              },
            ],
            revalidations: [],
          })
        );
      });
    });

    const provider = new CodexProvider('gpt-5.6-sol', {
      agenticContext: false,
    });

    await expect(provider.review('review prompt', 1000)).rejects.toThrow(
      'placeholder review JSON'
    );
  });

  it('uses the pinned native Codex model when JSONL omits session configuration', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('gpt-5.6-sol', {
      agenticContext: false,
    });

    const result = await provider.review('review prompt', 1000);

    expect(result.actualModel).toBe('gpt-5.6-sol');
  });

  it('does not infer a native model from ambiguous session telemetry', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
        proc.stdout.emit(
          'data',
          [
            JSON.stringify({
              type: 'session_configured',
              model: 'gpt-5.6-sol',
            }),
            JSON.stringify({
              type: 'session_configured',
              model: 'gpt-5.5',
            }),
          ].join('\n')
        );
      });
    });

    const provider = new CodexProvider('gpt-5.6-sol', {
      agenticContext: false,
    });

    const result = await provider.review('review prompt', 1000);

    expect(result.actualModel).toBeUndefined();
  });

  it.each(['upstream/actual-model', undefined])(
    'binds direct OpenRouter actual model only to terminal upstream wire evidence (%s)',
    async (upstreamModel) => {
      const key = 'synthetic-openrouter-parent-only-key';
      process.env.OPENROUTER_API_KEY = key;
      const payload = JSON.stringify({
        model: 'vendor/requested-model',
        input: upstreamModel
          ? 'x'.repeat(ACCOUNT_GATEWAY_BOUNDS.requestBytes + 1)
          : [],
        stream: true,
      });
      const prefix = upstreamModel
        ? `:${'x'.repeat(8192)}\n\n`.repeat(1100)
        : '';
      const stream =
        prefix +
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            status: 'completed',
            ...(upstreamModel ? { model: upstreamModel } : {}),
          },
        })}\n\n`;
      const upstream = nock('https://openrouter.ai')
        .post('/api/v1/responses', payload)
        .matchHeader('authorization', `Bearer ${key}`)
        .reply(200, stream, { 'content-type': 'text/event-stream' });
      const transport = await startDirectOpenRouterModelTransport(() => key, {
        requestMs: 7_200_000,
        streamFrameBytes: 8 * 1024 * 1024,
      });
      const info = jest.spyOn(logger, 'info');
      const timers = jest.spyOn(global, 'setTimeout');
      let childEnvironment: NodeJS.ProcessEnv | undefined;
      spawnMock.mockImplementation(
        (_cmd: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
          if (args.includes('--version')) return createMockProcess();
          childEnvironment = options.env;
          expect(args).toContain('--ephemeral');
          expect(args.join(' ')).not.toContain(key);
          const proc = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            pid: 12345,
            kill: jest.fn(),
          });
          process.nextTick(async () => {
            try {
              const response = await fetch(`${transport.baseUrl}/responses`, {
                method: 'POST',
                headers: {
                  authorization: options.env[LOCAL_MODEL_CAPABILITY_ENV]!,
                  'content-type': 'application/json',
                },
                body: payload,
              });
              expect(await response.text()).toBe(stream);
              fs.writeFileSync(
                args[args.indexOf('--output-last-message') + 1],
                '{"findings":[],"revalidations":[]}'
              );
              proc.stdout.emit(
                'data',
                JSON.stringify({
                  type: 'session_configured',
                  model: 'untrusted/configured-model',
                })
              );
              proc.emit('close', 0);
            } catch (error) {
              proc.emit('error', error);
              proc.emit('close', 1);
            }
          });
          return proc;
        }
      );
      try {
        const options = {
          modelProvider: 'openrouter' as const,
          providerApiTransport: transport,
          providerNamePrefix: 'openrouter' as const,
          agenticContext: false,
          disableBuiltinTools: true,
          waitForProcessClose: true,
        };
        const provider = new CodexProvider('vendor/requested-model', options);
        const prepared = await provider.prepareInvocation(
          'review prompt',
          5000
        );
        expect(prepared.observableInputPreimage).not.toContain(key);
        const result = await provider.executePreparedInvocation(prepared, {
          environment: transport.environment,
        });
        expect(result.actualModel).toBe(upstreamModel);
        const execArgs = spawnMock.mock.calls.find(
          (call: unknown[]) => !(call[1] as string[]).includes('--version')
        )![1] as string[];
        expect(execArgs.join(' ')).not.toContain('https://openrouter.ai');
        expect(childEnvironment?.OPENROUTER_API_KEY).toBeUndefined();
        expect(childEnvironment?.OPENAI_API_KEY).toBeUndefined();
        expect(childEnvironment?.[LOCAL_MODEL_CAPABILITY_ENV]).toMatch(
          /^Bearer [a-f0-9]{64}$/
        );
        expect(JSON.stringify(childEnvironment)).not.toContain(key);
        expect(JSON.stringify(info.mock.calls)).not.toContain(key);
        expect(upstream.isDone()).toBe(true);
        expect(transport.requestCount!()).toBe(1);
        expect(timers).toHaveBeenCalledWith(expect.any(Function), 7_200_000);
      } finally {
        await transport.dispose();
        info.mockRestore();
        timers.mockRestore();
        nock.cleanAll();
      }
    }
  );

  it('cancels a direct streamed request awaiting upstream headers without replay', async () => {
    const key = 'synthetic-abort-parent-key';
    let accepted!: () => void;
    const received = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    let requests = 0;
    const upstream = nock('https://openrouter.ai')
      .post('/api/v1/responses')
      .delayConnection(1000)
      .reply(200, 'never consumed', { 'content-type': 'text/event-stream' })
      .on('request', () => {
        requests++;
        accepted();
      });
    const transport = await startDirectOpenRouterModelTransport(() => key, {
      requestMs: 7_200_000,
      streamFrameBytes: 8 * 1024 * 1024,
    });
    const controller = new AbortController();
    const operation = fetch(`${transport.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: transport.environment[LOCAL_MODEL_CAPABILITY_ENV]!,
        'content-type': 'application/json',
      },
      body: '{"model":"vendor/model","stream":true}',
      signal: controller.signal,
    });
    const rejected = expect(operation).rejects.toThrow();
    try {
      await received;
      controller.abort();
      await rejected;
      await transport.dispose();
      expect(requests).toBe(1);
      expect(transport.actualModel()).toBeUndefined();
      expect(upstream.isDone()).toBe(true);
    } finally {
      controller.abort();
      await transport.dispose();
      nock.abortPendingRequests();
      nock.cleanAll();
    }
  });

  it('does not infer an actual model for routed OpenRouter executions', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(
          args[outputIndex + 1],
          '{"findings":[],"revalidations":[]}'
        );
      });
    });

    const provider = new CodexProvider('openai/gpt-5.6-sol', {
      agenticContext: false,
      modelProvider: 'openrouter',
      providerNamePrefix: 'codex-openrouter',
    });

    const result = await provider.review('review prompt', 1000);

    expect(result.actualModel).toBeUndefined();
  });

  it('re-clamps the deadline immediately before the initial Codex invocation', async () => {
    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: false,
    });
    jest
      .spyOn(provider as any, 'resolveBinary')
      .mockResolvedValue('/tmp/codex');
    const runCli = jest.spyOn(provider as any, 'runCliWithStdin');
    const clampTimeoutMs = jest.fn().mockReturnValue(0);

    await expect(
      provider.review('review prompt', 1000, {
        canStartOptionalRetry: () => false,
        clampTimeoutMs,
      })
    ).rejects.toMatchObject({ name: 'TimeoutError' });

    expect(clampTimeoutMs).toHaveBeenCalledWith(1000);
    expect(runCli).not.toHaveBeenCalled();
  });

  it('fails review when Codex returns invalid JSON instead of silently passing', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess(() => {
        const outputIndex = args.indexOf('--output-last-message');
        fs.writeFileSync(args[outputIndex + 1], 'not json');
      });
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: false,
    });

    await expect(provider.review('review prompt', 1000)).rejects.toThrow(
      'Codex CLI returned invalid review JSON'
    );
  });

  it('sanitizes Codex CLI failure messages before surfacing them', async () => {
    const syntheticKey = ['sk', 'proj', randomBytes(24).toString('hex')].join(
      '-'
    );
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        proc.stderr.emit(
          'data',
          [
            'invalid_request_error: auth failed',
            'https://auth.openai.com/device?user_code=secret',
            syntheticKey,
            '"refresh_token":"refresh-secret"',
          ].join('\n')
        );
      }, 1);
    });

    const provider = new CodexProvider('gpt-5.4-mini', {
      agenticContext: false,
    });

    let thrown: Error | undefined;
    try {
      await provider.review('review prompt', 1000);
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).toContain('Codex CLI failed with exit code 1');
    expect(thrown?.message).not.toContain('auth.openai.com');
    expect(thrown?.message).not.toContain(syntheticKey);
    expect(thrown?.message).not.toContain('refresh-secret');
  });

  it('preserves nested Codex usage-limit diagnostics as a capacity error', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        proc.stderr.emit(
          'data',
          JSON.stringify({
            type: 'error',
            message: JSON.stringify({
              error: {
                code: 'usage_limit_reached',
                message:
                  "You've hit your usage limit. Try again after 2026-07-25 01:00.",
              },
            }),
          })
        );
      }, 1);
    });

    const provider = new CodexProvider('gpt-5.6-sol', {
      agenticContext: false,
    });

    let thrown: Error | undefined;
    try {
      await provider.review('review prompt', 1000);
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeInstanceOf(RateLimitError);
    expect(thrown?.message).toContain('usage_limit_reached');
    expect(thrown?.message).toContain("You've hit your usage limit");
    expect(thrown?.message).toContain('2026-07-25 01:00');
    expect(thrown?.message).not.toContain('{\\"');
  });

  it('preserves trailing Codex diagnostics after a long echoed prompt', async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('--version')) {
        return createMockProcess();
      }

      return createMockProcess((proc) => {
        proc.stdout.emit(
          'data',
          JSON.stringify({
            type: 'error',
            message: `SENSITIVE_PROMPT_PREFIX ${'review request with timeout semantics '.repeat(40)}You've hit your usage limit. Try again after 2026-08-10 01:00.`,
          })
        );
      }, 1);
    });

    const provider = new CodexProvider('gpt-5.5', {
      agenticContext: false,
    });

    let thrown: Error | undefined;
    try {
      await provider.review('review prompt', 1000);
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeInstanceOf(RateLimitError);
    expect(thrown?.message).toContain("You've hit your usage limit");
    expect(thrown?.message).toContain('2026-08-10 01:00');
    expect(thrown?.message).not.toContain('SENSITIVE_PROMPT_PREFIX');
  });

  it('redacts secrets decoded from nested Codex error JSON', () => {
    const provider = new CodexProvider('gpt-5.6-sol');
    const formatted = (provider as any).formatCliError(
      JSON.stringify({
        message: JSON.stringify({
          error: {
            message:
              'authentication failed refresh_token=refresh-secret-value-123456789',
          },
        }),
      }),
      ''
    );

    expect(formatted).toContain('authentication failed');
    expect(formatted).toContain('refresh_token=***');
    expect(formatted).not.toContain('refresh-secret-value-123456789');
  });

  it('does not mask a CLI failure with echoed review placeholders', () => {
    const provider = new CodexProvider('gpt-5.6-sol');
    const formatted = (provider as any).formatCliError(
      [
        JSON.stringify({ type: 'error', message: '... specific evidence' }),
        'structured output validation failed',
      ].join('\n'),
      ''
    );

    expect(formatted).toContain('structured output validation failed');
    expect(formatted).not.toBe('... specific evidence');
  });

  it('prefers stderr diagnostics over unrelated stdout messages', () => {
    const provider = new CodexProvider('gpt-5.6-sol');
    const syntheticKey = ['sk', 'proj', randomBytes(24).toString('hex')].join(
      '-'
    );
    const formatted = (provider as any).formatCliError(
      `stream disconnected before completion https://example.test/private ${syntheticKey}`,
      JSON.stringify({
        type: 'item.completed',
        item: { message: 'PRIVATE_REVIEW_NARRATIVE' },
      })
    );

    expect(formatted).toContain('stream disconnected before completion');
    expect(formatted).not.toContain('PRIVATE_REVIEW_NARRATIVE');
    expect(formatted).not.toContain('example.test');
    expect(formatted).not.toContain(syntheticKey);
    expect(
      (provider as any).formatCliError(
        'stream disconnected before completion',
        JSON.stringify({ type: 'error', message: 'later retry failed' })
      )
    ).toBe('stream disconnected before completion');
    expect(
      (provider as any).formatCliError(
        JSON.stringify({
          level: 'info',
          message: 'initializing authentication',
        }),
        JSON.stringify({
          type: 'error',
          message: 'idle timeout waiting for SSE',
        })
      )
    ).toBe('idle timeout waiting for SSE');
  });

  it('preserves stdout failures when stderr contains only a placeholder', () => {
    const provider = new CodexProvider('gpt-5.6-sol');
    const formatted = (provider as any).formatCliError(
      JSON.stringify({ type: 'error', message: '... specific evidence' }),
      'structured output validation failed'
    );

    expect(formatted).toContain('structured output validation failed');
    expect(formatted).not.toContain('specific evidence');
  });

  it('redacts secrets from raw Codex CLI error text', () => {
    const syntheticKey = ['sk', 'proj', randomBytes(24).toString('hex')].join(
      '-'
    );
    const provider = new CodexProvider('gpt-5.4-mini');
    const formatted = (provider as any).formatCliError(
      [
        'https://auth.openai.com/device?user_code=secret',
        syntheticKey,
        '"refresh_token":"refresh-secret"',
      ].join('\n'),
      ''
    );

    expect(formatted).toContain('[redacted-url]');
    expect(formatted).toContain('sk-***');
    expect(formatted).toContain('"refresh_token":"[redacted]"');
    expect(formatted).not.toContain('auth.openai.com');
    expect(formatted).not.toContain(syntheticKey);
    expect(formatted).not.toContain('refresh-secret');
  });

  it('passes only sanitized env to review spawn', async () => {
    process.env.PATH = '/usr/bin';
    process.env.HOME = '/home/runner';
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.GITHUB_TOKEN = 'gh-token';
    process.env.INPUT_GITHUB_TOKEN = 'input-token';
    process.env.OPENROUTER_API_KEY = 'or-key';

    spawnMock.mockImplementation(
      (_cmd: string, args: string[], _options: any) => {
        if (args.includes('--version')) {
          return createMockProcess();
        }

        return createMockProcess(() => {
          const outputIndex = args.indexOf('--output-last-message');
          fs.writeFileSync(args[outputIndex + 1], '{"findings":[]}');
        });
      }
    );

    const provider = new CodexProvider('gpt-5.4-mini');
    await provider.review('review prompt', 1000);

    const execCall = spawnMock.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
    );
    const env = execCall?.[2]?.env;

    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/runner');
    expect(env.OPENAI_API_KEY).toBe('sk-test');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.INPUT_GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it('runs structured prompts in isolated cwd without workspace env or tools', async () => {
    process.env.PATH = '/usr/bin';
    process.env.HOME = '/home/runner';
    process.env.GITHUB_WORKSPACE = '/home/runner/work/repo/repo';

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-structured-cwd-'));
    spawnMock.mockImplementation(
      (_cmd: string, args: string[], _options: any) => {
        if (args.includes('--version')) {
          return createMockProcess();
        }

        return createMockProcess(() => {
          const outputIndex = args.indexOf('--output-last-message');
          fs.writeFileSync(args[outputIndex + 1], '{"ok":true}');
        });
      }
    );

    try {
      const provider = new CodexProvider('gpt-5.4-mini');
      const content = await provider.runStructuredPrompt(
        'Return JSON',
        {
          type: 'object',
          additionalProperties: false,
          required: ['ok'],
          properties: { ok: { type: 'boolean' } },
        },
        1000,
        { cwd, includeWorkspaceEnv: false }
      );

      const execCall = spawnMock.mock.calls.find(
        (call) => Array.isArray(call[1]) && call[1][0] === 'exec'
      );
      expect(content).toBe('{"ok":true}');
      expect(execCall?.[2]?.cwd).toBe(cwd);
      expect(execCall?.[2]?.env.GITHUB_WORKSPACE).toBeUndefined();
      expect(execCall?.[1]).toEqual(
        expect.arrayContaining([
          '--ignore-rules',
          '--disable',
          'shell_tool',
          'unified_exec',
          'browser_use',
          'plugins',
        ])
      );
      expect(execCall?.[1]).not.toContain('--skip-git-repo-check');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('builds deterministic repository context seed from changed files and relative imports', async () => {
    const oldCwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-context-seed-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'src/passwordReset.js'),
      "import { getPolicy } from './ratePolicies.js';\nconst policy = getPolicy('marketingEmailPreview');\n"
    );
    fs.writeFileSync(
      path.join(dir, 'src/ratePolicies.js'),
      'export const RATE_POLICIES = { passwordReset: { maxAttemptsPerHour: 3 } };\n'
    );

    try {
      process.chdir(dir);
      const provider = new CodexProvider('gpt-5.4-mini');
      const seed = await (provider as any).buildRepositoryContextSeed(
        [
          'Files changed:',
          '- src/passwordReset.js (modified, +1/-1)',
          '',
          'Diff:',
          'diff --git a/src/passwordReset.js b/src/passwordReset.js',
        ].join('\n')
      );

      expect(seed).toContain('DETERMINISTIC REPOSITORY CONTEXT SEED');
      expect(seed).toContain('role="changed"');
      expect(seed).toContain('src/passwordReset.js');
      expect(seed).toContain('role="related"');
      expect(seed).toContain('src/ratePolicies.js');
      expect(seed).toContain('maxAttemptsPerHour: 3');
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds Dart package imports and identifier-related files to context seed', async () => {
    const oldCwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dart-context-'));
    fs.mkdirSync(path.join(dir, 'app/lib/src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app/lib/data'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'server/lib/src/crud'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app/pubspec.yaml'), 'name: app\n');
    fs.writeFileSync(path.join(dir, 'server/pubspec.yaml'), 'name: server\n');
    fs.writeFileSync(
      path.join(dir, 'app/lib/data/repository_actions_extension.dart'),
      'class DwRepository { static Future<bool> deleteModel(Object model) async => true; }\n'
    );
    fs.writeFileSync(
      path.join(dir, 'server/lib/src/crud/lesson_crud_config.dart'),
      'final lessonCrudConfig = DwDeleteConfig(afterDelete: notifyGeneralUpdates);\n'
    );
    fs.writeFileSync(
      path.join(dir, 'server/lib/src/crud/course_crud_config.dart'),
      [
        "import 'package:app/data/repository_actions_extension.dart';",
        'final courseCrudConfig = DwDeleteConfig(allowDelete: canDelete);',
        'final channel = UpdateChannels.generalUpdatesChannel;',
      ].join('\n')
    );

    try {
      process.chdir(dir);
      const provider = new CodexProvider('gpt-5.4-mini');
      const seed = await (provider as any).buildRepositoryContextSeed(
        [
          'Files changed:',
          '- server/lib/src/crud/course_crud_config.dart (modified, +1/-1)',
          '',
          'Diff:',
          'diff --git a/server/lib/src/crud/course_crud_config.dart b/server/lib/src/crud/course_crud_config.dart',
        ].join('\n')
      );

      expect(seed).toContain('server/lib/src/crud/course_crud_config.dart');
      expect(seed).toContain('app/lib/data/repository_actions_extension.dart');
      expect(seed).toContain('server/lib/src/crud/lesson_crud_config.dart');
      expect(seed).toContain('afterDelete: notifyGeneralUpdates');
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses git dependency metadata from pubspec.lock for dependency context', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-lock-'));
    const lockfile = path.join(dir, 'pubspec.lock');
    fs.writeFileSync(
      lockfile,
      [
        'packages:',
        '  dartway_serverpod_core_server:',
        '    dependency: "direct main"',
        '    description:',
        '      path: "packages/dartway_serverpod_core/dartway_serverpod_core_server"',
        '      ref: master',
        '      resolved-ref: "39ec91e397daec37f5252cd1291c9aa72e434ea1"',
        '      url: "https://github.com/dartway/dartway.git"',
        '    source: git',
        '    version: "0.0.0"',
      ].join('\n')
    );

    try {
      const provider = new CodexProvider('gpt-5.4-mini');
      expect(
        (provider as any).parseGitDependencyFromLockfile(
          lockfile,
          'dartway_serverpod_core_server'
        )
      ).toEqual({
        url: 'https://github.com/dartway/dartway.git',
        ref: '39ec91e397daec37f5252cd1291c9aa72e434ea1',
        path: 'packages/dartway_serverpod_core/dartway_serverpod_core_server',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes absolute workspace paths from model output', () => {
    const provider = new CodexProvider('gpt-5.4-mini');
    const content = (provider as any).sanitizeReviewContent(
      '{"message":"See [src/ratePolicies.js](/home/runner/work/repo/repo/src/ratePolicies.js)"}'
    );

    expect(content).toContain('[src/ratePolicies.js](src/ratePolicies.js)');
    expect(content).not.toContain('/home/runner/work/');
  });

  it.each(['abort', 'timeout', 'error'] as const)(
    'drains direct child close after %s before resolving cleanup ownership',
    async (failure) => {
      const proc = new EventEmitter() as any;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = jest.fn();
      proc.pid = 12345;
      spawnMock.mockReturnValue(proc);
      const kill = jest
        .spyOn(process, 'kill')
        .mockImplementation((() => true) as any);
      const abort = new AbortController();
      const provider = new CodexProvider('vendor/model', {
        modelProvider: 'openrouter',
        waitForProcessClose: true,
      });
      let settled = false;
      const running = (provider as any).runCliWithStdin(
        'codex',
        'review prompt',
        failure === 'timeout' ? 30 : 60_000,
        { healthCheck: false, signal: abort.signal }
      );
      const result = running.then(
        () => {
          settled = true;
          return undefined;
        },
        (error: Error) => {
          settled = true;
          return error;
        }
      );
      try {
        for (
          let attempt = 0;
          attempt < 100 && spawnMock.mock.calls.length === 0;
          attempt += 1
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(spawnMock).toHaveBeenCalledTimes(1);
        if (failure === 'abort') abort.abort();
        if (failure === 'error')
          proc.emit('error', new Error('direct child failure'));
        await new Promise((resolve) =>
          setTimeout(resolve, failure === 'timeout' ? 60 : 10)
        );
        expect(kill).toHaveBeenCalledWith(-proc.pid, 'SIGKILL');
        expect(settled).toBe(false);
        proc.emit('close', null);
        const error = await result;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(
          failure === 'abort'
            ? /aborted/
            : failure === 'timeout'
              ? /timed out/
              : /direct child failure/
        );
      } finally {
        abort.abort();
        proc.emit('close', null);
        await result;
        kill.mockRestore();
      }
    }
  );

  it('kills the detached Codex process group when execution is aborted', async () => {
    const proc = new EventEmitter() as any;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = jest.fn();
    proc.pid = 12345;
    spawnMock.mockReturnValue(proc);
    const kill = jest
      .spyOn(process, 'kill')
      .mockImplementation((() => true) as any);
    const abort = new AbortController();
    const provider = new CodexProvider('gpt-5.4-mini');
    const running = (provider as any).runCliWithStdin(
      'codex',
      'review prompt',
      60_000,
      { healthCheck: false, signal: abort.signal }
    );
    const rejected = expect(running).rejects.toMatchObject({
      name: 'AbortError',
    });

    try {
      for (
        let attempt = 0;
        attempt < 100 && spawnMock.mock.calls.length === 0;
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(spawnMock).toHaveBeenCalledTimes(1);

      abort.abort();

      await rejected;
      expect(kill).toHaveBeenCalledWith(-proc.pid, 'SIGKILL');
      expect(proc.kill).not.toHaveBeenCalled();
    } finally {
      abort.abort();
      await running.catch(() => undefined);
      kill.mockRestore();
    }
  });
});

function isFeatureDisabled(args: readonly string[], feature: string): boolean {
  return args.some(
    (argument, index) => argument === feature && args[index - 1] === '--disable'
  );
}

// Real Codex 0.147 omits default service_tier despite its configured CLI default.
describe('Codex account gateway wire tier', () => {
  it('preserves numeric lexemes and surrounding bytes while adding the tier', () => {
    const original = Buffer.from(
      ' { "model":"fixture", "metadata":{"large":9007199254740993,"float":1.2300e+9} } \n'
    );
    expect(normalizeCodexGatewayServiceTier(original).toString()).toBe(
      ' { "model":"fixture", "metadata":{"large":9007199254740993,"float":1.2300e+9} ,"service_tier":"default"} \n'
    );
    expect(
      normalizeCodexGatewayServiceTier(Buffer.from(' { } ')).toString()
    ).toBe(' { "service_tier":"default"} ');
  });

  it('does not count or dispatch a request rejected by normalized size', async () => {
    const transport = new AccountGatewayModelTransport(
      'https://fixture.invalid',
      () => 'synthetic-token'
    );
    const dispatch = jest.spyOn(transport, 'responses');
    const diagnostics: { stage: string; responseReceived: boolean }[] = [];
    const bridge = await startLocalGatewayModelTransport(transport, (item) => {
      diagnostics.push(item);
    });
    try {
      const prefix = '{"input":"';
      const suffix = '"}';
      const body =
        prefix +
        'x'.repeat(
          ACCOUNT_GATEWAY_BOUNDS.requestBytes - prefix.length - suffix.length
        ) +
        suffix;
      const response = await fetch(`${bridge.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: bridge.environment[LOCAL_MODEL_CAPABILITY_ENV]!,
          'content-type': 'application/json',
        },
        body,
      });
      await response.text();
      expect(response.status).toBe(502);
      expect(dispatch).not.toHaveBeenCalled();
      expect(bridge.requestCount?.()).toBe(0);
      expect(diagnostics).toEqual([
        expect.objectContaining({
          stage: 'request_body',
          responseReceived: false,
        }),
      ]);
    } finally {
      await bridge.dispose();
    }
  });

  it('disables legacy agents alongside the confined gateway transport', () => {
    expect(codexGatewayConfiguration('http://127.0.0.1:12345')).toContain(
      'agents.enabled=false'
    );
  });
  it('adds only a missing default tier and preserves explicitly supplied payloads', () => {
    const original = {
      model: 'gpt-5.6-sol',
      store: false,
      stream: true,
      reasoning: { effort: 'xhigh' },
    };
    expect(
      JSON.parse(
        normalizeCodexGatewayServiceTier(
          Buffer.from(JSON.stringify(original))
        ).toString()
      )
    ).toEqual({ ...original, service_tier: 'default' });
    for (const service_tier of ['default', 'priority', null]) {
      const bytes = Buffer.from(JSON.stringify({ ...original, service_tier }));
      expect(normalizeCodexGatewayServiceTier(bytes)).toEqual(bytes);
    }
  });
});
