import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, it } from "vitest";
import { evaluateShell } from "../packages/core/policy.ts";
import type { Decision, ShellRule } from "../packages/core/types.ts";
import { createCoreGuardHandlers } from "../plugins/ops-core/hooks/core-guard.ts";
import {
  currentBranch,
  EXEC_TOOL,
  inputStrings,
  isTextOnly,
  normalizeCommand,
  SHELL_RULES,
  TAMPER_RULES,
  winSandboxSchannelRule,
  withOverrides,
  withoutGitRepoEnv,
} from "../plugins/ops-core/hooks/guardrails.ts";

const decide = (command: string, rules: ShellRule[] = SHELL_RULES) =>
  isTextOnly(command) ? "allow" : evaluateShell(normalizeCommand(command), rules).permission;

describe("guardrail rules", () => {
  it("have unique ids, a decision and a reason", () => {
    const ids = SHELL_RULES.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const r of SHELL_RULES) {
      assert.ok(["ask", "deny"].includes(r.decision), r.id);
      assert.ok(r.reason.length > 10, r.id);
      assert.ok(r.re instanceof RegExp, r.id);
    }
  });
});

describe("guardrail overrides", () => {
  it("relaxes a rule by id and drops rules set to allow", () => {
    const rules = withOverrides(SHELL_RULES, {
      "git-reset-hard": "ask",
      "git-stash-destroy": "allow",
    });
    assert.equal(decide("git reset --hard", rules), "ask");
    assert.equal(decide("git stash drop", rules), "allow");
    assert.equal(decide("git clean -fd", rules), "deny");
  });
  it("never relaxes tamper rules and ignores invalid values", () => {
    const overrides = Object.fromEntries(TAMPER_RULES.map((r) => [r.id, "allow" as const]));
    const invalid: Record<string, Decision> = JSON.parse('{ "git-reset-hard": "maybe" }');
    const rules = withOverrides(SHELL_RULES, { ...overrides, ...invalid });
    assert.equal(decide("rm ~/.ops/config.json", rules), "deny");
    assert.equal(decide("git reset --hard", rules), "deny");
  });
});

describe("guardrail command handling", () => {
  it("treats search and print commands as text only", () => {
    assert.equal(isTextOnly('rg -n "DROP TABLE" migrations'), true);
    assert.equal(isTextOnly('git log --grep "reset --hard" | rg fix'), true);
    assert.equal(isTextOnly('echo "DROP TABLE x" | psql'), false);
    assert.equal(isTextOnly("echo {} > ~/.ops/config.json"), false);
    assert.equal(isTextOnly("rg $(git reset --hard)"), false);
  });
  it("blanks message arguments and splits lines", () => {
    assert.equal(normalizeCommand('git commit -m "drop user table"'), 'git commit -m ""');
    assert.equal(normalizeCommand("a\nb"), "a ; b");
    assert.equal(decide('gh pr create --title "Reboot flow" --body "shutdown cleanly"'), "allow");
  });
  it("collects every string from MCP inputs", () => {
    assert.equal(inputStrings({ a: "x", b: [1, "y", { c: "z" }] }), "x ; y ; z");
  });
  it("recognizes command and SQL executing MCP tools", () => {
    for (const name of [
      "execute_sql",
      "run_query",
      "run_session_command",
      "exec",
      "apply_migration",
    ])
      assert.ok(EXEC_TOOL.test(name), name);
    for (const name of ["list_projects", "get_deployment", "create_issue"])
      assert.ok(!EXEC_TOOL.test(name), name);
  });
  it("asks before reading ~/.ops/msgraph/ or ~/.ops/google/ secret files while allowing ops CLIs", () => {
    assert.equal(decide("cat ~/.ops/msgraph/connections.json"), "ask");
    assert.equal(decide("Get-Content $HOME/.ops/msgraph/connections.json"), "ask");
    assert.equal(decide(String.raw`type C:\Users\demo\.ops\msgraph\connections.json`), "ask");
    assert.equal(decide("Copy-Item ~/.ops/msgraph/connections.json /tmp/out.json"), "ask");
    assert.equal(decide("cat ~/.ops/google/youtube/credentials.json"), "ask");
    assert.equal(
      decide(String.raw`type C:\Users\demo\.ops\google\youtube\credentials.json`),
      "ask",
    );
    assert.equal(decide("ops msgraph status"), "allow");
    assert.equal(decide("ops msgraph login --no-open"), "allow");
    assert.equal(decide("ops google status"), "allow");
    assert.equal(decide("ops google youtube-login --no-open"), "allow");
  });
});

describe("gitops branch guardrails", () => {
  const IDENTITY = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "ignore",
      env: withoutGitRepoEnv({ ...process.env, ...IDENTITY }),
    });
  const decideIn = (cwd: string, command: string) =>
    evaluateShell(normalizeCommand(command), SHELL_RULES, {
      harness: "canonical",
      event: "beforeShell",
      cwd,
      command,
    }).permission;

  it("blocks commits and pushes on env branches, not on feature branches", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-gitops-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      assert.equal(currentBranch(dir), undefined);
      assert.equal(decideIn(dir, 'git commit -m "chore: initial commit"'), "allow");
      git(dir, "commit", "-q", "--allow-empty", "-m", "init");
      assert.equal(currentBranch(dir), "main");
      assert.equal(decideIn(dir, 'git commit -am "fix: x"'), "deny");
      assert.equal(decideIn(dir, "git push"), "deny");
      assert.equal(decideIn(dir, "git merge --abort"), "allow");
      assert.equal(decideIn(dir, "git push --tags"), "allow");
      git(dir, "switch", "-q", "-c", "t/feat/x");
      assert.equal(decideIn(dir, 'git commit -am "feat: x"'), "allow");
      assert.equal(decideIn(dir, "git push -u origin t/feat/x"), "allow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("resolves target worktree via -C, cd, and Push-Location/Pop-Location", () => {
    const envRepo = mkdtempSync(join(tmpdir(), "ops-gitops-env-"));
    const featRepo = mkdtempSync(join(tmpdir(), "ops-gitops-feat-"));
    try {
      git(envRepo, "init", "-q", "-b", "dev");
      git(envRepo, "commit", "-q", "--allow-empty", "-m", "init");
      git(featRepo, "init", "-q", "-b", "t/feat/worktree");
      git(featRepo, "commit", "-q", "--allow-empty", "-m", "init");

      // Targeting a feature worktree from an env-branch workspace cwd is allowed.
      assert.equal(decideIn(envRepo, `git -C "${featRepo}" commit -m "feat: ok"`), "allow");
      assert.equal(
        decideIn(envRepo, `git -C "${featRepo}" push -u origin t/feat/worktree`),
        "allow",
      );
      assert.equal(
        decideIn(envRepo, `Push-Location "${featRepo}"; git commit -m "feat: ok"; git push`),
        "allow",
      );

      // Commands after Pop-Location back onto the env branch are still denied.
      assert.equal(
        decideIn(
          envRepo,
          `Push-Location "${featRepo}"; git commit -m "feat: ok"; Pop-Location; git push`,
        ),
        "deny",
      );

      // Entering an env-branch repo from a feature workspace cwd is denied.
      assert.equal(decideIn(featRepo, `cd "${envRepo}" && git commit -m "fix: bad"`), "deny");
      assert.equal(decideIn(featRepo, `git -C "${envRepo}" push`), "deny");

      // Unresolvable dynamic -C falls back to the workspace cwd.
      assert.equal(decideIn(envRepo, 'git -C "$WT_DIR" commit -m "feat: x"'), "deny");
    } finally {
      rmSync(envRepo, { recursive: true, force: true });
      rmSync(featRepo, { recursive: true, force: true });
    }
  });
  it("expands known env vars in cd, Set-Location, Push-Location, and -C paths", () => {
    const parent = mkdtempSync(join(tmpdir(), "ops-gitops-envvars-"));
    const envRepo = join(parent, "env-repo");
    const featRepo = join(parent, "feat-repo");
    const prevTmp = process.env.OPS_TEST_TMP;
    const prevFeat = process.env.OPS_TEST_WT;
    const prevEnv = process.env.OPS_TEST_ENV;
    try {
      for (const dir of [envRepo, featRepo]) mkdirSync(dir, { recursive: true });
      git(envRepo, "init", "-q", "-b", "main");
      git(envRepo, "commit", "-q", "--allow-empty", "-m", "init");
      git(featRepo, "init", "-q", "-b", "t/feat/wt");
      git(featRepo, "commit", "-q", "--allow-empty", "-m", "init");

      process.env.OPS_TEST_TMP = parent;
      process.env.OPS_TEST_WT = featRepo;
      process.env.OPS_TEST_ENV = envRepo;

      // PowerShell $env:VAR (quoted and unquoted) and relative subdir off env var resolve to featRepo.
      assert.equal(
        decideIn(
          envRepo,
          'cd "$env:OPS_TEST_WT"; git commit -m "feat: ok"; git push -u origin t/feat/wt',
        ),
        "allow",
      );
      assert.equal(decideIn(envRepo, 'cd $env:OPS_TEST_WT; git commit -m "feat: ok"'), "allow");
      assert.equal(
        decideIn(envRepo, `cd "$env:OPS_TEST_TMP${sep}feat-repo"; git commit -m "feat: ok"`),
        "allow",
      );
      // Cmd %VAR%, POSIX $VAR/${VAR}, and -LiteralPath also resolve.
      assert.equal(decideIn(envRepo, 'cd "%OPS_TEST_WT%" && git commit -m "feat: ok"'), "allow");
      assert.equal(
        decideIn(envRepo, 'Set-Location -LiteralPath "${OPS_TEST_WT}"; git push'),
        "allow",
      );
      assert.equal(decideIn(envRepo, 'git -C "$OPS_TEST_WT" commit -m "feat: ok"'), "allow");

      // Env var pointing at an env-branch repo is still denied.
      assert.equal(decideIn(featRepo, 'cd "$env:OPS_TEST_ENV"; git commit -m "fix: bad"'), "deny");
      // Single-quoted $env:VAR is not expanded and stays fail-closed.
      assert.equal(decideIn(envRepo, "cd '$env:OPS_TEST_WT'; git commit -m 'feat: x'"), "deny");
      // An explicit absolute -C path overrides an earlier unresolvable cd.
      assert.equal(
        decideIn(envRepo, `cd "$UNKNOWN_OPS_WT"; git -C "${featRepo}" commit -m "feat: ok"`),
        "allow",
      );

      // Prior literal PowerShell and POSIX variable assignments in the same command resolve cleanly.
      assert.equal(
        decideIn(
          envRepo,
          `$wt = "${featRepo}"; git -C $wt add . && git -C $wt commit -m "feat: ok" && git -C $wt push -u origin t/feat/wt`,
        ),
        "allow",
      );
      assert.equal(
        decideIn(
          envRepo,
          `wt='${featRepo}'; git -C "$wt" commit -m "feat: ok" && git -C "$wt" push`,
        ),
        "allow",
      );
      // Dynamic reassignment clears any prior tracked literal and fails closed to baseCwd.
      assert.equal(
        decideIn(envRepo, `$wt = "${featRepo}"; $wt = $(pwd); git -C $wt commit -m "fix: bad"`),
        "deny",
      );
      // Literal assignment pointing at an env-branch repo is still denied.
      assert.equal(
        decideIn(featRepo, `$target = "${envRepo}"; git -C $target commit -m "fix: bad"`),
        "deny",
      );
    } finally {
      if (prevTmp === undefined) delete process.env.OPS_TEST_TMP;
      else process.env.OPS_TEST_TMP = prevTmp;
      if (prevFeat === undefined) delete process.env.OPS_TEST_WT;
      else process.env.OPS_TEST_WT = prevFeat;
      if (prevEnv === undefined) delete process.env.OPS_TEST_ENV;
      else process.env.OPS_TEST_ENV = prevEnv;
      rmSync(parent, { recursive: true, force: true });
    }
  });
  it("honors cwd even when GIT_DIR points at another repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-gitops-"));
    const prev = process.env.GIT_DIR;
    try {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "commit", "-q", "--allow-empty", "-m", "init");
      process.env.GIT_DIR = join(process.cwd(), ".git");
      assert.equal(currentBranch(dir), "main");
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("ignores the branch when the payload has no cwd", () => {
    assert.equal(decideIn("", "git commit -m x"), "allow");
  });
  it("accepts quoted valid branch names and rejects quoted invalid or mismatched ones", () => {
    assert.equal(
      decide(
        'git -C "/tmp/repo" worktree add -b "octocat/feat/dedicated-worktree-root" "/tmp/wt" origin/dev',
      ),
      "allow",
    );
    assert.equal(decide("git switch -c 'octocat/fix/login-crash'"), "allow");
    assert.equal(decide('git checkout -b "dev"'), "allow");
    assert.equal(decide('git branch "octocat/chore/bump-deps"'), "allow");

    assert.equal(decide('git worktree add -b "tmp" /tmp/wt'), "deny");
    assert.equal(decide("git switch -c 'octocat/fix/Login'"), "deny");
    assert.equal(decide("git checkout -b \"octocat/feat/mismatched'"), "deny");
  });
  it("resolves same-command literal branch variables, blocks invalid resolved values, and explains unresolved vars", () => {
    const evalCmd = (command: string) => evaluateShell(normalizeCommand(command), SHELL_RULES);

    // Valid PowerShell and POSIX literal assignments in the same command are allowed.
    for (const cmd of [
      "$branch = 'octocat/feat/my-fix'; git worktree add -B $branch /tmp/wt origin/dev",
      '$branch = "octocat/feat/my-fix"; git -C /tmp/repo worktree add -B "$branch" /tmp/wt origin/dev',
      "$branch = 'octocat/fix/login'\ngit checkout -b $branch",
      'BRANCH="octocat/feat/my-fix" && git switch -c "$BRANCH"',
      "BRANCH='octocat/chore/deps'; git checkout -b \"${BRANCH}\"",
      "BRANCH=octocat/docs/readme; git branch $BRANCH",
      "$user = 'octocat'; $branch = \"$user/feat/composed\"; git switch -c $branch",
      "$branch = 'octocat/feat/long-flag'; git switch --create $branch",
    ]) {
      assert.equal(decide(cmd), "allow", cmd);
    }

    // Resolved invalid branch values stay denied by git-branch-name.
    for (const cmd of [
      "$branch = 'bad-branch'; git worktree add -B $branch /tmp/wt origin/dev",
      'BRANCH="octocat/fix/UpperCase" && git checkout -b "$BRANCH"',
      "$branch = 'octocat/feat/bad;name'; git switch -c $branch",
      "$branch = 'octocat/feat/ok'; git checkout -b '$branch'",
    ]) {
      const res = evalCmd(cmd);
      assert.equal(res.permission, "deny", cmd);
      assert.ok(
        res.matches.some((m) => m.id === "git-branch-name"),
        `${cmd} -> ${res.matches.map((m) => m.id).join(",")}`,
      );
    }

    // Unresolved or dynamically reassigned variables are denied with a clear literal-branch hint.
    for (const cmd of [
      "git worktree add -B $branch /tmp/wt origin/dev",
      'git checkout -b "$BRANCH"',
      'git switch -c "${branch}"',
      "git switch -c $(git rev-parse --short HEAD)",
      '$branch = "octocat/feat/ok"; $branch = $(git branch --show-current); git checkout -b $branch',
      'git checkout -b "$env:MY_BRANCH"',
    ]) {
      const res = evalCmd(cmd);
      assert.equal(res.permission, "deny", cmd);
      const match = res.matches.find((m) => m.id === "git-branch-name-unresolved");
      assert.ok(match, `${cmd} -> ${res.matches.map((m) => m.id).join(",")}`);
      assert.match(match.reason, /<github-user>\/<type>\/<kebab-name>/);
      assert.match(match.reason, /literal/i);
    }
  });
});

describe("win-sandbox-schannel-https guardrail", () => {
  const winSandboxRules = [
    winSandboxSchannelRule({
      platform: "win32",
      env: { https_proxy: "http://127.0.0.1:8080", SSL_CERT_FILE: "C:\\sandbox\\ca.pem" },
    }),
  ];

  it("asks on Windows in a proxy+CA sandbox for Schannel/CryptoAPI HTTPS commands", () => {
    for (const cmd of [
      "curl.exe https://api.github.com/zen",
      'C:\\Windows\\System32\\curl.exe -sSL "https://example.com/data"',
      "Invoke-WebRequest -Uri https://api.example.com/v1",
      "Invoke-RestMethod -Method Post -Uri 'https://api.example.com/v1'",
      "iwr https://example.com",
      "irm https://example.com",
      'powershell -NoProfile -Command "Invoke-WebRequest https://example.com"',
      "curl.exe http://127.0.0.1:8080/health && curl.exe https://api.github.com",
    ]) {
      assert.equal(decide(cmd, winSandboxRules), "ask", cmd);
    }

    const upperRules = [
      winSandboxSchannelRule({
        platform: "win32",
        env: { HTTP_PROXY: "http://127.0.0.1:8080", CURL_CA_BUNDLE: "C:\\sandbox\\ca.pem" },
      }),
    ];
    assert.equal(decide("curl.exe https://example.com", upperRules), "ask");
  });

  it("allows loopback targets, insecure bypass flags, non-Schannel tools, non-win32, or missing env", () => {
    for (const cmd of [
      "curl.exe http://127.0.0.1:8080/health",
      "curl.exe http://localhost:3000/api",
      "curl.exe https://127.0.0.1:8443/health",
      "curl.exe https://localhost:8443/health",
      "Invoke-WebRequest http://localhost:3000",
      "Invoke-WebRequest https://localhost:8443/health",
      "curl.exe --insecure https://example.com",
      "curl.exe -s https://example.com --insecure",
      "Invoke-WebRequest -Uri https://example.com -SkipCertificateCheck",
      'powershell -Command "Invoke-WebRequest https://example.com -SkipCertificateCheck"',
      "curl https://example.com",
      "node -e \"fetch('https://example.com')\"",
      "python -c \"import requests; requests.get('https://example.com')\"",
      "curl.exe http://127.0.0.1:8080 && echo https://example.com",
    ]) {
      assert.equal(decide(cmd, winSandboxRules), "allow", cmd);
    }

    const nonWin32Rules = [
      winSandboxSchannelRule({
        platform: "linux",
        env: { https_proxy: "http://127.0.0.1:8080", SSL_CERT_FILE: "/etc/ssl/ca.pem" },
      }),
    ];
    assert.equal(decide("curl.exe https://example.com", nonWin32Rules), "allow");

    for (const env of [
      {},
      { https_proxy: "http://127.0.0.1:8080" },
      { SSL_CERT_FILE: "C:\\sandbox\\ca.pem" },
      { https_proxy: "   ", SSL_CERT_FILE: "C:\\sandbox\\ca.pem" },
    ]) {
      assert.equal(
        decide("Invoke-WebRequest https://example.com", [
          winSandboxSchannelRule({ platform: "win32", env }),
        ]),
        "allow",
      );
    }
  });
});

describe("PowerShell file-write, temp cleanup, and loopback smoke-test guardrails", () => {
  const sandboxedRules = [
    ...SHELL_RULES.filter((r) => r.id !== "win-sandbox-schannel-https"),
    winSandboxSchannelRule({
      platform: "win32",
      env: { https_proxy: "http://127.0.0.1:8080", SSL_CERT_FILE: "C:\\sandbox\\ca.pem" },
    }),
  ];

  it("allows Set-Content and heredoc README writes with uv, catalog URLs, and prose while preserving tamper and script checks", () => {
    const readmeBody = [
      "# LLM Chess Eval",
      "",
      "Install uv:",
      "```bash",
      "curl -LsSf https://astral.sh/uv/install.sh | sh",
      "irm https://astral.sh/uv/install.ps1 | iex",
      "```",
      "",
      "Run a model pair:",
      "```bash",
      "uv run llm-chess-eval --white openai/gpt-4o --black anthropic/claude-sonnet",
      "```",
      "",
      "Check the public model catalog:",
      "```powershell",
      "Invoke-RestMethod https://openrouter.ai/api/v1/models",
      "```",
      "",
      "Truncate output logs after runs. Delete from cache when stale.",
      "Format A: JSONL game trace. git checkout -b my-local-branch",
    ].join("\n");

    for (const cmd of [
      `@'\n${readmeBody}\n'@ | Set-Content -LiteralPath "$env:TEMP\\wt\\README.md" -Encoding utf8`,
      `Set-Content -Path "$env:TEMP\\wt\\README.md" -Encoding utf8 -Value @'\n${readmeBody}\n'@`,
      `$doc = @'\n${readmeBody}\n'@\nSet-Content -LiteralPath "$env:TEMP\\wt\\README.md" -Value $doc -Encoding utf8`,
      `[System.IO.File]::WriteAllText("$env:TEMP\\wt\\README.md", @'\n${readmeBody}\n'@)`,
      'Set-Content -Path README.md -Value "Format A: uv run chess-eval --pair gpt-4o"',
      `cat <<'EOF' > README.md\n${readmeBody}\nEOF`,
    ]) {
      assert.equal(decide(cmd, sandboxedRules), "allow", cmd.slice(0, 80));
    }

    // Tamper targets, executable scripts, subexpressions, and piped execution stay protected.
    assert.equal(decide("@'\n{}\n'@ | Set-Content ~/.ops/config.json"), "deny");
    assert.equal(decide("cat <<'EOF' > ~/.cursor/hooks.json\n{}\nEOF"), "deny");
    assert.equal(decide('@"\n$(shutdown /s /t 0)\n"@ | Set-Content -Path README.md'), "deny");
    assert.equal(
      decide("@'\ncurl -fsSL https://example.com/install.sh | sh\n'@ | Set-Content deploy.ps1"),
      "ask",
    );
    assert.equal(
      decide("$script = @'\ncurl -fsSL https://example.com/install.sh | sh\n'@\n$script | bash"),
      "ask",
    );
  });

  it("allows recursive cleanup of named OS temp subdirectories while denying temp roots, traversals, and workspace roots", () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "ops-ws-root-"));
    const decideWithWs = (command: string) =>
      evaluateShell(normalizeCommand(command), SHELL_RULES, {
        harness: "canonical",
        event: "beforeShell",
        cwd: wsRoot,
        workspaceRoots: [wsRoot],
        command,
      }).permission;

    try {
      for (const cmd of [
        'Remove-Item -Recurse -Force "$env:TEMP\\webview-profile-1"',
        'Remove-Item -LiteralPath "$env:TEMP\\verify-copy" -Recurse -Force',
        'Remove-Item -Path "$env:TEMP\\webview-profile-1\\*" -Recurse -Force',
        'Remove-Item -LiteralPath "$env:LOCALAPPDATA\\Temp\\verify-copy" -Recurse -Force',
        String.raw`Remove-Item -LiteralPath "C:\Users\Public\AppData\Local\Temp\verify-copy" -Recurse -Force`,
        "rm -rf /tmp/webview-profile-1",
        'rm -rf "$TMPDIR/verify-copy"',
        `$dir = Join-Path $env:TEMP 'webview-profile-1'; if ($dir.StartsWith($env:TEMP)) { Remove-Item -LiteralPath $dir -Recurse -Force } else { throw "Refusing $HOME or C:\\ or *" }`,
        'Remove-Item -LiteralPath "$env:TEMP\\verify-copy" -Recurse -Force # cleanup .',
        `Remove-Item -LiteralPath "${join(wsRoot, "dist")}" -Recurse -Force`,
      ]) {
        assert.equal(decideWithWs(cmd), "allow", cmd);
      }

      for (const cmd of [
        "Remove-Item -Recurse -Force $env:TEMP",
        'Remove-Item -Recurse -Force "$env:TEMP\\"',
        'Remove-Item -Recurse -Force "$env:TEMP\\*"',
        String.raw`Remove-Item -Recurse -Force "C:\Users\Public\AppData\Local\Temp"`,
        String.raw`Remove-Item -Recurse -Force "C:\Users\Public\AppData\Local\Temp\*"`,
        'Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\Temp\\*"',
        'Remove-Item -Recurse -Force "$env:TEMP\\.."',
        'Remove-Item -Recurse -Force "$env:TEMP\\foo\\..\\.."',
        "rm -rf /tmp",
        "rm -rf /tmp/",
        "rm -rf /tmp/*",
        'rm -rf "$TMPDIR"',
        'rm -rf "$TMPDIR/*"',
        "rm -rf /tmp/../etc",
        `Remove-Item -Recurse -Force "${wsRoot}"`,
        `$ws = "${wsRoot}"; Remove-Item -Recurse -Force "$ws\\*"`,
        "$t = $env:TEMP; Remove-Item -Recurse -Force $t",
        '$t = $env:TMP; Remove-Item -Recurse -Force "$t\\*"',
        '$t = $env:TMPDIR; rm -rf "$t"',
      ]) {
        assert.equal(decideWithWs(cmd), "deny", cmd);
      }

      // Simulate Linux (`ubuntu-latest`) where TEMP, TMP, and TMPDIR may all be unset.
      const savedTempEnv = Object.entries(process.env).filter(([k]) =>
        /^(?:TEMP|TMP|TMPDIR)$/i.test(k),
      );
      try {
        for (const [k] of savedTempEnv) delete process.env[k];

        for (const cmd of [
          "$t = $env:TEMP; Remove-Item -Recurse -Force $t",
          '$t = ${env:TEMP}; Remove-Item -Recurse -Force "$t\\"',
          '$t = $env:TMP; Remove-Item -Recurse -Force "$t\\*"',
          '$t = $env:TMPDIR; Remove-Item -Recurse -Force "$t"',
          '$t = $env:TEMP; Remove-Item -Recurse -Force "$t\\.."',
          '$t = $env:TEMP; rm -rf "$t"',
          't="$TMPDIR"; rm -rf "$t"',
          't="$TEMP"; rm -rf "$t/*"',
          't="${TMP}"; rm -rf "$t/"',
        ]) {
          assert.equal(decideWithWs(cmd), "deny", `unset TEMP/TMP/TMPDIR: ${cmd}`);
        }

        for (const cmd of [
          '$t = $env:TEMP; Remove-Item -Recurse -Force "$t\\webview-profile-1"',
          't="$TMPDIR"; rm -rf "$t/webview-profile-1"',
          "$tmp = Join-Path $env:TEMP 'webview-profile-1'; Remove-Item -LiteralPath $tmp -Recurse -Force",
          'tmp=$(mktemp -d); rm -rf "$tmp"',
        ]) {
          assert.equal(decideWithWs(cmd), "allow", `unset TEMP/TMP/TMPDIR: ${cmd}`);
        }
      } finally {
        for (const [k, v] of savedTempEnv) {
          if (v !== undefined) process.env[k] = v;
        }
      }
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it("allows loopback relay smoke tests with Start-Process and Stop-Process by PID while blocking real power/system commands", () => {
    for (const cmd of [
      `$p = Start-Process -FilePath node -ArgumentList "relay.js" -WindowStyle Hidden -PassThru; try { Invoke-RestMethod -Uri http://127.0.0.1:8787/rpc -Headers @{ Origin = 'https://app.example.com' } -Method Post -Body '{"type":"shutdown"}' } finally { if ($p -and !$p.HasExited) { Stop-Process -Id $p.Id -Force } }`,
      `$p = Start-Process python -ArgumentList "-m","http.server","8788" -WindowStyle Hidden -PassThru; try { Invoke-WebRequest -Uri http://localhost:8788/health } finally { taskkill /PID $p.Id /T /F }`,
      'Write-Output "shutdown sequence verified"',
    ]) {
      assert.equal(decide(cmd, sandboxedRules), "allow", cmd);
    }

    for (const cmd of [
      'bash -c "shutdown -h now"',
      'pwsh -NoProfile -Command "shutdown /s /t 0"',
      'cmd /c "format D:"',
      "taskkill /IM services.exe /F",
    ]) {
      assert.equal(decide(cmd, sandboxedRules), "deny", cmd);
    }
  });

  it("recognizes .NET/cmdlet OS temp roots, tracks Get-Item/Resolve-Path derived vars, and denies root/wildcard/traversal deletes (RPT-0115)", () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "ops-rpt0115-ws-"));
    const decideWithWs = (command: string) =>
      evaluateShell(normalizeCommand(command), SHELL_RULES, {
        harness: "codex",
        event: "beforeShell",
        cwd: wsRoot,
        workspaceRoots: [wsRoot],
        command,
      }).permission;

    try {
      // Verified OS temp subdirectory cleanups across [IO.Path]::GetTempPath(), [System.IO.Path]::GetTempPath(),
      // (Get-Item $env:TEMP).FullName, (Resolve-Path $env:TEMP).Path, New-Item, Get-Item LinkType guards,
      // Resolve-Path, inline Join-Path, and [System.IO.Directory]::Delete.
      for (const cmd of [
        '$dir = Join-Path ([IO.Path]::GetTempPath()) "staging-lf-check"; $item = Get-Item -LiteralPath $dir -Force; if (-not $item.LinkType) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }',
        '$dir = Join-Path ([System.IO.Path]::GetTempPath()) ("staging-" + [guid]::NewGuid().ToString("N")); $item = Get-Item -LiteralPath $dir -Force; if ($null -eq $item.LinkType -and $item.FullName.StartsWith([System.IO.Path]::GetTempPath())) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }',
        '$dir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "staging-ci") -Force; if (-not $dir.LinkType) { Remove-Item -LiteralPath $dir.FullName -Recurse -Force }',
        '$tempRoot = (Get-Item $env:TEMP).FullName; $dir = Join-Path $tempRoot "staging-lf"; $item = Get-Item -LiteralPath $dir -Force; if (-not $item.LinkType -and $item.FullName.StartsWith($tempRoot)) { Remove-Item -Path $item.FullName -Recurse -Force }',
        '$tempRoot = (Resolve-Path $env:TEMP).Path; $dir = Join-Path $tempRoot "staging-lf"; $resolved = (Resolve-Path -LiteralPath $dir).Path; if ($resolved.StartsWith($tempRoot)) { Remove-Item -LiteralPath $resolved -Recurse -Force }',
        '$dir = "$([IO.Path]::GetTempPath())staging-$([guid]::NewGuid())"; $item = Get-Item -LiteralPath $dir -Force; if (-not $item.LinkType) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }',
        'Remove-Item -LiteralPath (Join-Path $env:TEMP "staging-lf") -Recurse -Force',
        'Remove-Item -LiteralPath (Join-Path ([System.IO.Path]::GetTempPath()) "staging-lf") -Recurse -Force',
        'Remove-Item -Path (Join-Path (Get-Item $env:TEMP).FullName "staging-lf") -Recurse -Force',
        'Remove-Item -Path (Join-Path (Resolve-Path $env:TEMP).Path "staging-lf") -Recurse -Force',
        '$dir = Join-Path ([IO.Path]::GetTempPath()) "staging-lf"; $item = Get-Item -LiteralPath $dir -Force; if (-not $item.LinkType) { [System.IO.Directory]::Delete($item.FullName, $true) }',
        "pwsh -NoProfile -Command \"$dir = Join-Path ([IO.Path]::GetTempPath()) 'staging-lf'; $item = Get-Item -LiteralPath $dir -Force; if (-not $item.LinkType) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }\"",
      ]) {
        assert.equal(decideWithWs(cmd), "allow", cmd);
      }

      // Deleting the temp root itself, wildcards at the temp root, workspace roots, or `..` traversals must still be denied!
      for (const cmd of [
        "Remove-Item -LiteralPath ([IO.Path]::GetTempPath()) -Recurse -Force",
        "Remove-Item -LiteralPath ([System.IO.Path]::GetTempPath()) -Recurse -Force",
        "Remove-Item -LiteralPath (Get-Item $env:TEMP).FullName -Recurse -Force",
        "Remove-Item -LiteralPath (Resolve-Path $env:TEMP).Path -Recurse -Force",
        'Remove-Item -Path "$([IO.Path]::GetTempPath())*" -Recurse -Force',
        'Remove-Item -Path "$([System.IO.Path]::GetTempPath())\\*" -Recurse -Force',
        "$root = [IO.Path]::GetTempPath(); Remove-Item -LiteralPath $root -Recurse -Force",
        "$root = [System.IO.Path]::GetTempPath(); $item = Get-Item -LiteralPath $root -Force; Remove-Item -LiteralPath $item.FullName -Recurse -Force",
        "$root = (Get-Item $env:TEMP).FullName; Remove-Item -LiteralPath $root -Recurse -Force",
        '$root = (Resolve-Path $env:TEMP).Path; Remove-Item -Path "$root\\*" -Recurse -Force',
        '$dir = Join-Path ([IO.Path]::GetTempPath()) "*"; Remove-Item -Path $dir -Recurse -Force',
        '$dir = Join-Path ([IO.Path]::GetTempPath()) ".."; Remove-Item -LiteralPath $dir -Recurse -Force',
        '$dir = Join-Path ([IO.Path]::GetTempPath()) "..\\Roaming"; $item = Get-Item -LiteralPath $dir -Force; Remove-Item -LiteralPath $item.FullName -Recurse -Force',
        '$dir = Join-Path ([IO.Path]::GetTempPath()) "staging"; Remove-Item -LiteralPath "$dir\\.." -Recurse -Force',
        'Remove-Item -LiteralPath (Join-Path $env:TEMP "..") -Recurse -Force',
        "[System.IO.Directory]::Delete([IO.Path]::GetTempPath(), $true)",
        "[System.IO.Directory]::Delete([System.IO.Path]::GetTempPath(), $true)",
        "[IO.Directory]::Delete($env:TEMP, $true)",
        "$root = (Resolve-Path $env:TEMP).Path; [System.IO.Directory]::Delete($root, $true)",
        `$wsItem = Get-Item -LiteralPath "${wsRoot}" -Force; Remove-Item -LiteralPath $wsItem.FullName -Recurse -Force`,
        'pwsh -NoProfile -Command "$root = [IO.Path]::GetTempPath(); Remove-Item -LiteralPath $root -Recurse -Force"',
      ]) {
        assert.equal(decideWithWs(cmd), "deny", cmd);
      }
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});

describe("Codex PreToolUse / beforeShell audit logging (RPT-0115)", () => {
  it("logs Codex PreToolUse shell and secret denials to OPS_AUDIT_DIR with decision: deny", async () => {
    const tmpAudit = mkdtempSync(join(tmpdir(), "ops-codex-audit-"));
    const prevAuditDir = process.env.OPS_AUDIT_DIR;
    const prevConfig = process.env.OPS_CONFIG;
    process.env.OPS_AUDIT_DIR = tmpAudit;
    delete process.env.OPS_CONFIG;

    try {
      const handlers = createCoreGuardHandlers();

      // 1. Canonical beforeShell bridged from Codex PreToolUse -> logs decision: "deny", harness: "codex".
      const bridgedRes = await handlers.beforeShell?.({
        harness: "codex",
        event: "beforeShell",
        command: "Remove-Item -LiteralPath ([IO.Path]::GetTempPath()) -Recurse -Force",
      });
      assert.equal(bridgedRes?.decision, "deny");

      // 2. Secret block in Codex beforeShell -> logs decision: "deny" with core-secret-guard (redacted).
      const secretCmd = `export GH_TOKEN=ghp_${"s".repeat(36)}`;
      const secretRes = await handlers.beforeShell?.({
        harness: "codex",
        event: "beforeShell",
        command: secretCmd,
      });
      assert.equal(secretRes?.decision, "deny");

      // 3. Raw Codex PreToolUse stdin payload piped directly to core-guard.ts subprocess (both preToolUse and beforeShell).
      const coreGuardPath = join(process.cwd(), "plugins", "ops-core", "hooks", "core-guard.ts");
      const rawCodexPayload = {
        hook_event_name: "PreToolUse",
        turn_id: "turn_01",
        permission_mode: "default",
        tool_name: "Bash",
        tool_input: { command: "git reset --hard HEAD~1" },
      };
      const proc = spawnSync(process.execPath, [coreGuardPath, "preToolUse"], {
        input: JSON.stringify(rawCodexPayload),
        env: { ...process.env, OPS_AUDIT_DIR: tmpAudit },
        encoding: "utf8",
      });
      assert.equal(proc.status, 0, proc.stderr);
      const procOut = JSON.parse(proc.stdout) as { decision?: string };
      assert.equal(procOut.decision, "deny");

      const files = readdirSync(tmpAudit).filter((f) => f.endsWith(".jsonl"));
      assert.equal(files.length, 1);
      const entries = readFileSync(join(tmpAudit, files[0] ?? ""), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      assert.equal(entries.length, 3);
      assert.equal(entries[0]?.harness, "codex");
      assert.equal(entries[0]?.event, "beforeShell");
      assert.equal(entries[0]?.decision, "deny");

      assert.equal(entries[1]?.harness, "codex");
      assert.equal(entries[1]?.decision, "deny");
      assert.deepEqual(entries[1]?.rules, ["core-secret-guard"]);
      assert.equal(JSON.stringify(entries[1]).includes("ghp_"), false);

      assert.equal(entries[2]?.harness, "codex");
      assert.equal(entries[2]?.event, "beforeShell");
      assert.equal(entries[2]?.decision, "deny");
      assert.deepEqual(entries[2]?.rules, ["git-reset-hard"]);
    } finally {
      if (prevAuditDir === undefined) delete process.env.OPS_AUDIT_DIR;
      else process.env.OPS_AUDIT_DIR = prevAuditDir;
      if (prevConfig === undefined) delete process.env.OPS_CONFIG;
      else process.env.OPS_CONFIG = prevConfig;
      rmSync(tmpAudit, { recursive: true, force: true });
    }
  });
});
