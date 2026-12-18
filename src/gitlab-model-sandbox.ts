import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { promisify } from 'node:util';
import { isGitLabApprovedBinary } from './gitlab-approved-binary';

const sandbox = '/usr/bin/bwrap';
const rootPattern = /^\/tmp\/reviewrouter-gitlab-engine-[A-Za-z0-9]{6}$/u;

/** Verify that the runner can establish isolation before it receives a run capability. */
export async function verifyGitLabModelSandbox(): Promise<void> {
  const root = process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
  if (!root || !rootPattern.test(root) || realpathSync(root) !== root)
    throw new Error('gitlab_model_sandbox_unavailable');
  const home = await mkdtemp(join(root, 'tmp', 'reviewrouter-reviewer-probe-'));
  try {
    const command = prepareGitLabModelSandbox({
      binary: '/usr/bin/true',
      args: [],
      cwd: join(root, 'workspace'),
      environment: { HOME: home, PATH: '/usr/bin:/bin' },
    });
    await promisify(execFile)(command.binary, [...command.args], {
      cwd: command.cwd,
      env: command.environment,
      timeout: 10_000,
      maxBuffer: 4096,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

type Command = Readonly<{
  binary: string;
  args: readonly string[];
  cwd: string;
  environment: Readonly<NodeJS.ProcessEnv>;
  /** A run-specific directory containing the agent's output and schema. */
  scratchDirectory?: string | undefined;
  readonlyFiles?: readonly string[] | undefined;
}>;

/** Construct the model-only sandbox. The trusted launcher sets the root only
 * for GitLab jobs; other runtimes retain their existing process behavior. */
export function prepareGitLabModelSandbox(input: Command): Command {
  const root = process.env.REVIEWROUTER_GITLAB_SANDBOX_ROOT;
  if (root === undefined) return input;
  if (
    process.platform !== 'linux' ||
    !rootPattern.test(root) ||
    dirname(root) !== '/tmp' ||
    resolve(root) !== root ||
    realpathSync(root) !== root
  )
    throw new Error('gitlab_model_sandbox_unavailable');
  const executable = lstatSync(sandbox);
  if (
    !executable.isFile() ||
    executable.uid !== 0 ||
    (executable.mode & 0o022) !== 0
  )
    throw new Error('gitlab_model_sandbox_unavailable');
  const workspace = join(root, 'workspace');
  const temp = join(root, 'tmp');
  const home = input.environment.HOME;
  if (!home) throw new Error('gitlab_model_sandbox_unavailable');
  const realHome = checkedDirectory(home, temp);
  // Each reviewer has a dedicated private directory. OCR keeps configuration
  // and output as siblings of its home, so mount its run directory instead.
  const parent = dirname(realHome);
  const homeMount = basename(parent).startsWith('reviewrouter-ocr-run-')
    ? checkedDirectory(parent, temp)
    : realHome;
  if (
    !(
      basename(homeMount).startsWith('reviewrouter-reviewer-') ||
      basename(homeMount).startsWith('reviewrouter-ocr-run-')
    )
  )
    throw new Error('gitlab_model_sandbox_unavailable');
  const cwd =
    input.cwd === workspace
      ? checkedDirectory(workspace, root)
      : basename(homeMount).startsWith('reviewrouter-ocr-run-') &&
          (input.cwd === homeMount || inside(input.cwd, homeMount))
        ? input.cwd === homeMount
          ? homeMount
          : checkedDirectory(input.cwd, homeMount)
        : checkedDirectory(input.cwd, workspace);
  const mounts: Array<{ path: string; readonly: boolean }> = [
    { path: checkedDirectory(workspace, root), readonly: false },
    { path: homeMount, readonly: false },
  ];
  const readonlyFiles: string[] = [];
  const transcript = input.environment.REVIEWROUTER_CONTEXT_TRANSCRIPT_PATH;
  const replay = input.environment.REVIEWROUTER_CONTEXT_REPLAY_MATERIAL_PATH;
  if (transcript !== undefined || replay !== undefined) {
    if (
      !transcript ||
      !replay ||
      basename(transcript) !== 'transcript.json' ||
      basename(replay) !== 'replay-material.json' ||
      dirname(transcript) !== dirname(replay) ||
      input.environment.REVIEWROUTER_CONTEXT_ROOT !== workspace
    )
      throw new Error('gitlab_model_sandbox_unavailable');
    const context = checkedDirectory(dirname(transcript), temp);
    if (!basename(context).startsWith('reviewrouter-context-gateway-'))
      throw new Error('gitlab_model_sandbox_unavailable');
    const gateway = join(context, 'context-gateway.cjs');
    if (realpathSync(gateway) !== gateway || !lstatSync(gateway).isFile())
      throw new Error('gitlab_model_sandbox_unavailable');
    mounts.push({ path: context, readonly: false });
    // The agent can write the transcript, but cannot replace the attested
    // gateway executable within the writable per-session directory.
    readonlyFiles.push(gateway);
  }
  if (input.scratchDirectory) {
    const scratch = checkedDirectory(input.scratchDirectory, temp);
    if (!basename(scratch).startsWith('reviewrouter-model-io-'))
      throw new Error('gitlab_model_sandbox_unavailable');
    mounts.push({ path: scratch, readonly: false });
  }
  for (const file of input.readonlyFiles ?? []) {
    if (
      !input.scratchDirectory ||
      !isAbsolute(file) ||
      resolve(file) !== file ||
      !inside(file, input.scratchDirectory) ||
      realpathSync(file) !== file ||
      !lstatSync(file).isFile()
    )
      throw new Error('gitlab_model_sandbox_unavailable');
    readonlyFiles.push(file);
  }
  const binary = resolve(input.binary);
  if (!isAbsolute(input.binary) || realpathSync(binary) !== binary)
    throw new Error('gitlab_model_sandbox_unavailable');
  if (!inside(binary, '/usr')) {
    const binaryDir = dirname(binary);
    const relativeBinary = relative(temp, binary);
    const approvedCodexLayout =
      /^reviewrouter-approved-agent-[A-Za-z0-9]{6}\/node_modules\/(?:@openai\/codex\/vendor|@openai\/codex-linux-x64\/vendor|@openai\/codex\/node_modules\/@openai\/codex-linux-x64\/vendor)\/x86_64-unknown-linux-musl\/bin\/codex$/u.test(
        relativeBinary
      ) && isGitLabApprovedBinary(binary);
    if (
      !approvedCodexLayout &&
      !basename(checkedDirectory(binaryDir, temp)).startsWith(
        'reviewrouter-ocr-binary-'
      )
    )
      throw new Error('gitlab_model_sandbox_unavailable');
    mounts.push({ path: checkedDirectory(binaryDir, temp), readonly: true });
  }
  const dirs = new Set<string>([root, temp]);
  for (const mount of mounts) {
    let parentDir = dirname(mount.path);
    while (parentDir !== '/tmp') {
      if (!inside(parentDir, root) && parentDir !== root)
        throw new Error('gitlab_model_sandbox_unavailable');
      dirs.add(parentDir);
      parentDir = dirname(parentDir);
    }
  }
  const args = [
    '--unshare-user',
    '--unshare-pid',
    '--die-with-parent',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--dir',
    '/etc',
    '--ro-bind-try',
    '/etc/ssl',
    '/etc/ssl',
    '--ro-bind-try',
    '/etc/resolv.conf',
    '/etc/resolv.conf',
    '--ro-bind-try',
    '/etc/hosts',
    '/etc/hosts',
    '--ro-bind-try',
    '/etc/nsswitch.conf',
    '/etc/nsswitch.conf',
    '--tmpfs',
    '/tmp',
    ...[...dirs]
      .sort((a, b) => a.length - b.length)
      .flatMap((dir) => ['--dir', dir]),
    ...mounts.flatMap((mount) => [
      mount.readonly ? '--ro-bind' : '--bind',
      mount.path,
      mount.path,
    ]),
    ...readonlyFiles.flatMap((file) => ['--ro-bind', file, file]),
    '--chdir',
    cwd,
    '--',
    binary,
    ...input.args,
  ];
  return {
    binary: sandbox,
    args,
    cwd,
    environment: { ...input.environment, TMPDIR: '/tmp', RUNNER_TEMP: '/tmp' },
  };
}

function checkedDirectory(path: string, parent: string): string {
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !inside(path, parent) ||
    realpathSync(path) !== path ||
    !lstatSync(path).isDirectory()
  )
    throw new Error('gitlab_model_sandbox_unavailable');
  return path;
}
function inside(path: string, parent: string): boolean {
  const part = relative(parent, path);
  return (
    !!part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
  );
}
