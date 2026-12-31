// GENERATED from packages/core/identity.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { spawnSync } from "node:child_process";

export interface PersonalIdentity {
  names: string[];
  emails: string[];
}

export type GitConfigReader = (key: string) => string;

const readGitConfig: GitConfigReader = (key) => {
  const result = spawnSync("git", ["config", "--get", key], {
    encoding: "utf8",
    timeout: 1500,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
};

let cached: PersonalIdentity | undefined;

/** Local git user name and email; read once per process (hooks are short-lived CLIs). */
export function localIdentity(read: GitConfigReader = readGitConfig): PersonalIdentity {
  if (read === readGitConfig && cached) return cached;
  const rawName = read("user.name").trim();
  const rawEmail = read("user.email").trim();
  const identity: PersonalIdentity = {
    names: rawName ? [rawName] : [],
    emails: rawEmail ? [rawEmail] : [],
  };
  if (read === readGitConfig) {
    cached = identity;
  }
  return identity;
}
