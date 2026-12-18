import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// In-process evidence is recorded only after the captured agent profile has
// authenticated the installed binary. It is not derived from model input.
const approved = new Map<string, string>();

export function registerGitLabApprovedBinary(path: string, digest: string): void {
  approved.set(path, digest);
}

export function forgetGitLabApprovedBinary(path: string): void {
  approved.delete(path);
}

export function isGitLabApprovedBinary(path: string): boolean {
  const digest = approved.get(path);
  if (!digest) return false;
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex') === digest;
  } catch {
    return false;
  }
}
