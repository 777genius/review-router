import { createHash } from 'node:crypto';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as os from 'node:os';
import {
  resolveApprovedOcrBinary,
  type ApprovedOcrReviewAgent,
} from '../../../src/codex-oauth/ocr-managed-bootstrap';

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  const { promisify } = jest.requireActual('util');
  const execFile = jest.fn();
  Object.defineProperty(execFile, promisify.custom, {
    value: jest.fn(async () => ({
      stdout: 'open-code-review 1.13.1-rr.7 linux/amd64\n',
      stderr: '',
    })),
  });
  return { ...actual, execFile };
});

const binaryPath = '/usr/local/lib/reviewrouter-managed-ocr';
const bytes = Buffer.from('qualified binary fixture');
const agent: ApprovedOcrReviewAgent = {
  profileRef: 'ocr-related-target-v1',
  agentKind: 'ocr',
  binarySha256: createHash('sha256').update(bytes).digest('hex'),
  packageVersion: '1.13.1-rr.7',
  modelTransports: ['account_gateway'],
  contextGateway: false,
  cancellation: true,
};
const directory = {
  uid: 0,
  mode: 0o40755,
  isSymbolicLink: () => false,
  isDirectory: () => true,
  isFile: () => false,
};
const binary = {
  uid: 0,
  mode: 0o100555,
  isSymbolicLink: () => false,
  isDirectory: () => false,
  isFile: () => true,
};

describe('installed GitLab OCR binary admission', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    'platform'
  )!;
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  const originalFetch = global.fetch;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64',
      configurable: true,
    });
    jest
      .spyOn(fs, 'lstat')
      .mockImplementation(
        async (filename) =>
          (filename === binaryPath ? binary : directory) as never
      );
    jest.spyOn(fs, 'readFile').mockResolvedValue(bytes as never);
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response(null, { status: 404 }));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(process, 'platform', originalPlatform);
    Object.defineProperty(process, 'arch', originalArch);
    global.fetch = originalFetch;
  });
  it('admits only the fixed qualified file after ownership, digest and version checks', async () => {
    const result = await resolveApprovedOcrBinary({
      approvedAgent: agent,
      env: { PATH: '/usr/bin' },
    });
    expect(result.binaryPath).toBe(binaryPath);
    expect(fs.readFile).toHaveBeenCalledWith(binaryPath);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it.each([
    ['binary symlink', binaryPath, { ...binary, isSymbolicLink: () => true }],
    ['non-root binary', binaryPath, { ...binary, uid: 1000 }],
    ['writable binary', binaryPath, { ...binary, mode: 0o100755 }],
    ['writable parent', '/usr/local/lib', { ...directory, mode: 0o40777 }],
    [
      'parent symlink',
      '/usr/local',
      { ...directory, isSymbolicLink: () => true },
    ],
    ['non-root parent', '/usr', { ...directory, uid: 1000 }],
  ])(
    'rejects %s without network fallback',
    async (_name, unsafePath, unsafe) => {
      jest
        .mocked(fs.lstat)
        .mockImplementation(
          async (filename) =>
            (filename === unsafePath
              ? unsafe
              : filename === binaryPath
                ? binary
                : directory) as never
        );
      await expect(
        resolveApprovedOcrBinary({ approvedAgent: agent, env: {} })
      ).rejects.toThrow('review_action_v2_ocr_installed_binary_untrusted');
      expect(global.fetch).not.toHaveBeenCalled();
    }
  );
  it('rejects a wrong admitted digest without network fallback', async () => {
    await expect(
      resolveApprovedOcrBinary({
        approvedAgent: { ...agent, binarySha256: 'a'.repeat(64) },
        env: {},
      })
    ).rejects.toThrow('review_agent_binary_drift');
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('rejects a wrong reported version without network fallback', async () => {
    const versionExec = (execFile as unknown as Record<symbol, jest.Mock>)[
      promisify.custom
    ];
    versionExec.mockResolvedValueOnce({
      stdout: 'open-code-review 1.13.1-rr.6 linux/amd64\n',
      stderr: '',
    });
    await expect(
      resolveApprovedOcrBinary({ approvedAgent: agent, env: {} })
    ).rejects.toThrow('review_agent_version_drift');
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('retains release download when the fixed file is absent', async () => {
    jest
      .mocked(fs.lstat)
      .mockRejectedValue(
        Object.assign(new Error('missing'), { code: 'ENOENT' })
      );
    await expect(
      resolveApprovedOcrBinary({
        approvedAgent: agent,
        env: { RUNNER_TEMP: os.tmpdir() },
      })
    ).rejects.toThrow('review_action_v2_ocr_asset_http:404');
    expect(global.fetch).toHaveBeenCalled();
  });
  it('does not select the installed file for a legacy profile', async () => {
    await expect(
      resolveApprovedOcrBinary({
        approvedAgent: { ...agent, profileRef: 'ocr-managed-v1' },
        env: { RUNNER_TEMP: os.tmpdir() },
      })
    ).rejects.toThrow('review_action_v2_ocr_asset_http:404');
    expect(fs.lstat).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalled();
  });
});
