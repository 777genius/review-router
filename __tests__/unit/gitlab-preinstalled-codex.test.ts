import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCodexCliBeforeAuthRead } from '../../src/codex-oauth/codex-cli';
import { isGitLabApprovedBinary } from '../../src/gitlab-approved-binary';
import type { ApprovedReviewAgent } from '../../src/control-plane/approved-review-agent';

const onRootLinux =
  process.platform === 'linux' &&
  process.arch === 'x64' &&
  process.getuid?.() === 0;
(onRootLinux ? describe : describe.skip)(
  'preinstalled GitLab Codex binary',
  () => {
    let root: string;
    let previousPath: string | undefined;
    const bytes = Buffer.from('approved binary');
    const profile = {
      agentKind: 'codex',
      packageVersion: '1.2.3',
      binarySha256: createHash('sha256').update(bytes).digest('hex'),
    } as ApprovedReviewAgent;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'preinstalled-codex-test-'));
      previousPath = process.env.PATH;
      process.env.PATH = root;
      await writeFile(join(root, 'npm'), '#!/bin/sh\nexit 42\n', {
        mode: 0o755,
      });
      await writeFile(join(root, 'codex'), bytes, { mode: 0o555 });
    });
    afterEach(async () => {
      process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    });

    it('uses the root-owned binary only after matching the admitted digest', async () => {
      const binaryPath = join(root, 'codex');
      await expect(
        prepareCodexCliBeforeAuthRead({
          approvedAgent: profile,
          preinstalledBinaryPath: binaryPath,
        })
      ).resolves.toEqual({ binaryPath });
    });

    it('does not execute a changed, writable, or symlinked image binary', async () => {
      const binaryPath = join(root, 'codex');
      for (const candidate of [
        async () => {
          await writeFile(binaryPath, 'changed');
          return binaryPath;
        },
        async () => {
          await writeFile(binaryPath, bytes);
          await chmod(binaryPath, 0o777);
          return binaryPath;
        },
        async () => {
          await chmod(binaryPath, 0o444);
          return binaryPath;
        },
        async () => {
          await chmod(binaryPath, 0o555);
          const link = join(root, 'link');
          await symlink(binaryPath, link);
          return link;
        },
      ]) {
        await expect(
          prepareCodexCliBeforeAuthRead({
            approvedAgent: profile,
            preinstalledBinaryPath: await candidate(),
          })
        ).rejects.toThrow('codex_oauth_codex_cli_prepare_failed:42');
      }
    });

    it('registers only the authenticated fallback binary and forgets it on cleanup', async () => {
      await writeFile(
        join(root, 'npm'),
        `#!/bin/sh\n/bin/mkdir -p "$3/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin"\n/bin/cp "${join(root, 'codex')}" "$3/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex"\n`,
        { mode: 0o755 }
      );
      const prepared = await prepareCodexCliBeforeAuthRead({
        approvedAgent: profile,
      });
      try {
        expect(isGitLabApprovedBinary(prepared.binaryPath)).toBe(true);
      } finally {
        await prepared.clear?.();
      }
      expect(isGitLabApprovedBinary(prepared.binaryPath)).toBe(false);
    });
  }
);
