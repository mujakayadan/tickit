import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "vitest";
import { resolveBinary } from "../packages/core/cli.ts";
import { evaluateShell } from "../packages/core/policy.ts";
import type { ProviderConfig, ToolContext } from "../packages/core/types.ts";
import latex, {
  latexInstallHint,
  normalizePackageName,
  parseLog,
  pickEngine,
  wrapSnippet,
} from "../plugins/ops-latex/provider.ts";
import mermaid, {
  complexitySignals,
  extractMermaidBlocks,
} from "../plugins/ops-mermaid/provider.ts";
import { REPO_ROOT } from "../scripts/lib.ts";

const pcfg = (engine?: string): ProviderConfig => ({
  allowPrivileged: false,
  credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
  scope: {},
  engine: engine ?? null,
});

describe("mermaid", () => {
  it("extracts fenced mermaid blocks with their line numbers", () => {
    const md = [
      "# Doc",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "~~~~mermaid title",
      "sequenceDiagram",
      "  A->>B: hi",
      "~~~~",
    ].join("\n");
    const blocks = extractMermaidBlocks(md);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0]?.line, 3);
    assert.equal(blocks[1]?.line, 11);
    assert.match(blocks[0]?.source ?? "", /^flowchart LR/);
    assert.match(blocks[1]?.source ?? "", /^sequenceDiagram/);
  });
  it("leaves ordinary diagrams alone", () => {
    const deploy = "flowchart LR\n dev --> ci[CI checks] --> review --> merge --> deploy[Deploy]";
    assert.deepEqual(complexitySignals(deploy), []);
    const longSequence = `sequenceDiagram\n${"  A->>B: call\n  B-->>A: reply\n".repeat(30)}`;
    assert.deepEqual(complexitySignals(longSequence), []);
  });
  it("flags diagrams that outgrow automatic layout", () => {
    assert.deepEqual(complexitySignals('flowchart LR\n  x["$x_{t-1}$"] --> h["$h_t$"]'), [
      "math notation in labels",
    ]);
    const nested =
      "flowchart TB\n subgraph a\n  subgraph b\n   subgraph c\n    n1 --> n2\n   end\n  end\n end";
    assert.deepEqual(complexitySignals(nested), ["subgraphs nested 3 deep"]);
    const big = `flowchart LR\n${Array.from({ length: 41 }, (_, i) => `  n${i} --> n${i + 1}`).join("\n")}`;
    assert.deepEqual(complexitySignals(big), ["41 edge lines"]);
    const spaced = "flowchart LR\n  a ~~~ b\n  b ~~~ c\n  c ~~~ d\n  a --> d";
    assert.deepEqual(complexitySignals(spaced), ["3 invisible spacer links"]);
  });
  it("has read status/preview tools and a write render tool", () => {
    const tiers = Object.fromEntries(mermaid.tools.map((t) => [t.name, t.tier]));
    assert.deepEqual(tiers, {
      mermaid_status: "read",
      mermaid_preview: "read",
      mermaid_render: "write",
    });
  });
});

describe("latex snippets and engines", () => {
  it("wraps TikZ snippets and hoists preamble lines", () => {
    const doc = wrapSnippet(
      "\\usetikzlibrary{3d}\n\\definecolor{acc}{HTML}{3366CC}\n\\node[fill=acc] {x};",
    );
    assert.match(doc, /\\documentclass\[tikz,border=8pt\]\{standalone\}/);
    const [preamble = "", body = ""] = doc.split("\\begin{document}");
    assert.match(preamble, /\\usetikzlibrary\{3d\}/);
    assert.match(preamble, /\\definecolor\{acc\}/);
    assert.match(body, /\\begin\{tikzpicture\}\n\\node\[fill=acc\] \{x\};\n\\end\{tikzpicture\}/);
  });
  it("keeps full documents and existing tikzpictures as they are", () => {
    const full = "\\documentclass{article}\n\\begin{document}x\\end{document}";
    assert.equal(wrapSnippet(full), full);
    const pic = wrapSnippet("\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}");
    assert.equal(pic.match(/\\begin\{tikzpicture\}/g)?.length, 1);
  });
  it("picks the engine from the request, magic comment, preamble, then config", () => {
    assert.equal(pickEngine("x", "lualatex", pcfg()), "lualatex");
    assert.equal(pickEngine("% !TEX program = xelatex\n", undefined, pcfg()), "xelatex");
    assert.equal(pickEngine("\\usepackage{fontspec}", undefined, pcfg()), "xelatex");
    assert.equal(pickEngine("\\usepackage[math]{unicode-math}", undefined, pcfg()), "xelatex");
    assert.equal(pickEngine("x", undefined, pcfg("lualatex")), "lualatex");
    assert.equal(pickEngine("x", undefined, pcfg("context")), "pdflatex");
  });
});

describe("latex log parsing", () => {
  it("reports file:line errors with context and skips the fatal banner", () => {
    const log = [
      "./main.tex:12: Undefined control sequence.",
      "l.12 \\foo",
      "         {bar}",
      "! ==> Fatal error occurred, no output PDF file produced!",
    ].join("\n");
    const parsed = parseLog(log);
    assert.deepEqual(parsed.errors, [
      {
        message: "Undefined control sequence.",
        file: "./main.tex",
        line: 12,
        context: "l.12 \\foo",
      },
    ]);
  });
  it("collects missing files, warnings, box counts and pages", () => {
    const log = [
      "! LaTeX Error: File `pgfplots.sty' not found.",
      "LaTeX Warning: Reference `fig:a' on page 1 undefined on input line 3.",
      "Package hyperref Warning: Token not allowed in a PDF string.",
      "Overfull \\hbox (3.0pt too wide) in paragraph at lines 4--5",
      "Underfull \\vbox (badness 10000) has occurred",
      "Output written on main.pdf (2 pages, 1234 bytes).",
    ].join("\n");
    const parsed = parseLog(log);
    assert.deepEqual(parsed.missingFiles, ["pgfplots.sty"]);
    assert.equal(parsed.warnings.length, 2);
    assert.equal(parsed.overfull, 1);
    assert.equal(parsed.underfull, 1);
    assert.equal(parsed.pages, 2);
  });
  it("detects rerun requests but not the rerunfilecheck banner", () => {
    assert.equal(
      parseLog("Package: rerunfilecheck 2022/07/10 v1.10 Rerun checks for auxiliary files (HO)")
        .rerun,
      false,
    );
    assert.equal(
      parseLog("LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.")
        .rerun,
      true,
    );
    assert.equal(parseLog("LaTeX Warning: There were undefined references.").rerun, false);
    assert.equal(parseLog("Package biblatex Warning: Please rerun LaTeX.").rerun, true);
    assert.equal(
      parseLog(
        "Package rerunfilecheck Warning: File `main.out' has changed.\n(rerunfilecheck)  Rerun to get outlines right",
      ).rerun,
      true,
    );
  });
});

describe("latex shell rules", () => {
  const rules = latex.shellRules ?? [];
  const decide = (command: string) => evaluateShell(command, rules).permission;
  it("asks before shell escape and package installs", () => {
    assert.equal(decide("pdflatex --shell-escape main.tex"), "ask");
    assert.equal(decide("lualatex -enable-write18 main.tex"), "ask");
    assert.equal(decide("miktex packages install pgfplots"), "ask");
    assert.equal(decide("tlmgr install tikz-cd"), "ask");
  });
  it("leaves plain compiles alone", () => {
    assert.equal(decide("pdflatex -interaction=nonstopmode main.tex"), "allow");
    assert.equal(decide("xelatex -no-shell-escape main.tex"), "allow");
  });
});

describe("latex_status package probing and claim hygiene", () => {
  it("normalizes optional .sty suffix and rejects unsafe package names", () => {
    assert.equal(normalizePackageName("booktabs"), "booktabs");
    assert.equal(normalizePackageName("siunitx.sty"), "siunitx");
    assert.equal(normalizePackageName("algorithm2e.STY"), "algorithm2e");
    assert.equal(normalizePackageName("tikz-cd"), "tikz-cd");
    assert.throws(() => normalizePackageName(".sty"), /invalid package name/);
    assert.throws(() => normalizePackageName("../evil"), /invalid package name/);
    assert.throws(() => normalizePackageName("-shell-escape"), /invalid package name/);
    assert.throws(() => normalizePackageName("a..b.sty"), /invalid package name/);
  });

  const writeStubBinary = (dir: string, name: string, jsLines: string[]): void => {
    const scriptJs = join(dir, `fake-${name}.js`);
    writeFileSync(scriptJs, jsLines.join("\n"));
    if (process.platform === "win32") {
      writeFileSync(
        join(dir, `${name}.cmd`),
        `@ECHO OFF\r\n"${process.execPath}" "${scriptJs}" %*\r\n`,
      );
    } else {
      const bin = join(dir, name);
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`);
      chmodSync(bin, 0o755);
    }
  };

  it("probes optional requestedPackages via kpsewhich alongside baseline status", async () => {
    const statusTool = latex.tools.find((t) => t.name === "latex_status");
    assert.ok(statusTool);
    const dir = mkdtempSync(join(tmpdir(), "ops-kpsewhich-"));
    const pathBefore = process.env.PATH;
    try {
      writeStubBinary(dir, "pdflatex", [
        "process.stdout.write('pdfTeX 3.141592653 (TeX Live 2026)\\n');",
        "process.exit(0);",
      ]);
      writeStubBinary(dir, "kpsewhich", [
        "const arg = process.argv[2] ?? '';",
        "const installed = new Set(['tikz.sty', 'amsmath.sty', 'booktabs.sty']);",
        "if (installed.has(arg)) {",
        "  process.stdout.write('/texmf/tex/latex/' + arg + '\\n');",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ]);
      process.env.PATH = `${dir}${delimiter}${dirname(process.execPath)}`;
      const ctx = {
        tier: "read",
        cfg: {} as ToolContext["cfg"],
        provider: pcfg(),
        cli: (async () => "") as unknown as ToolContext["cli"],
      } satisfies ToolContext;

      const baseline = (await statusTool.run({}, ctx)) as {
        distribution: string;
        engines: Record<string, boolean>;
        packages: Record<string, boolean | null>;
        requestedPackages?: Record<string, boolean>;
        install?: string;
      };
      assert.equal(baseline.distribution, "TeX Live");
      assert.equal(baseline.engines.pdflatex, true);
      assert.equal(baseline.requestedPackages, undefined);
      assert.equal(baseline.packages.tikz, true);
      assert.equal(baseline.packages.booktabs, true);
      assert.equal(baseline.packages.pgfplots, false);
      assert.equal(baseline.packages.cleveref, false);
      assert.equal(baseline.packages.amsthm, false);
      assert.equal(baseline.packages.siunitx, false);
      assert.match(baseline.install ?? "", /\bcleveref\b/);
      assert.match(baseline.install ?? "", /\bamsthm\b/);

      const withRequested = (await statusTool.run(
        { packages: ["booktabs.sty", "siunitx"] },
        ctx,
      )) as {
        packages: Record<string, boolean | null>;
        requestedPackages?: Record<string, boolean>;
        install?: string;
      };
      assert.deepEqual(withRequested.requestedPackages, {
        booktabs: true,
        siunitx: false,
      });
      assert.equal(withRequested.packages.tikz, true);
      assert.match(withRequested.install ?? "", /siunitx/);
    } finally {
      if (pathBefore === undefined) delete process.env.PATH;
      else process.env.PATH = pathBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes missing requestedPackages in install hint even when no TeX engine is installed", () => {
    assert.equal(
      latexInstallHint(false, "none", []),
      "Run `ops setup ops-latex` (MiKTeX on Windows, BasicTeX on macOS) or install TeX Live (tug.org/texlive).",
    );
    const noEngineWithMissing = latexInstallHint(false, "none", ["pgfplots", "siunitx"]);
    assert.match(noEngineWithMissing ?? "", /ops setup ops-latex/);
    assert.match(noEngineWithMissing ?? "", /tlmgr install pgfplots siunitx/);
    assert.equal(latexInstallHint(true, "TeX Live", ["siunitx"]), "tlmgr install siunitx");
    assert.match(
      latexInstallHint(true, "MiKTeX", ["siunitx.sty"]) ?? "",
      /^miktex packages install siunitx/,
    );
    assert.equal(latexInstallHint(true, "TeX Live", []), undefined);

    const dir = mkdtempSync(join(tmpdir(), "ops-kpsewhich-noengine-"));
    try {
      writeStubBinary(dir, "kpsewhich", [
        "const arg = process.argv[2] ?? '';",
        "if (arg === 'booktabs.sty' || arg === 'tikz.sty') {",
        "  process.stdout.write('/texmf/tex/latex/' + arg + '\\n');",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ]);
      const providerUrl = pathToFileURL(
        join(REPO_ROOT, "plugins", "ops-latex", "provider.ts"),
      ).href;
      const isolatedPath = `${dir}${delimiter}${dirname(process.execPath)}`;
      const script = [
        `import provider from ${JSON.stringify(providerUrl)};`,
        `const tool = provider.tools.find((t) => t.name === "latex_status");`,
        `const ctx = { tier: "read", cfg: {}, provider: { allowPrivileged: false, credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } }, scope: {}, engine: null }, cli: async () => "" };`,
        `const res = await tool.run({ packages: ["booktabs.sty", "siunitx"] }, ctx);`,
        `process.stdout.write(JSON.stringify(res));`,
      ].join("\n");
      const childEnv: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (!/^(?:PATH|HOME|USERPROFILE)$/i.test(k)) {
          childEnv[k] = v;
        }
      }
      childEnv.PATH = isolatedPath;
      childEnv.HOME = dir;
      childEnv.USERPROFILE = dir;
      const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        env: childEnv,
      });
      const parsed = JSON.parse(stdout) as {
        distribution: string;
        engines: Record<string, boolean>;
        requestedPackages?: Record<string, boolean>;
        install?: string;
      };
      assert.deepEqual(parsed.requestedPackages, {
        booktabs: true,
        siunitx: false,
      });
      if (!parsed.engines.pdflatex && !parsed.engines.xelatex && !parsed.engines.lualatex) {
        assert.equal(parsed.distribution, "none");
        assert.match(parsed.install ?? "", /ops setup ops-latex/);
      }
      assert.match(parsed.install ?? "", /siunitx/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("references claim-status taxonomy and Theorem hygiene in latex-documents skill", () => {
    const skill = readFileSync(
      join(REPO_ROOT, "plugins", "ops-latex", "skills", "latex-documents", "SKILL.md"),
      "utf8",
    );
    for (const status of ["formal", "derived", "assumption", "observational", "conjecture"]) {
      assert.match(skill, new RegExp(`\`${status}\``));
    }
    assert.match(skill, /Theorem/);
    assert.match(skill, /requestedPackages/);
  });
});

describe("cli shims", () => {
  it.runIf(process.platform === "win32")("unwraps pnpm shims that also set NODE_PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-shim-"));
    const pathBefore = process.env.PATH;
    try {
      mkdirSync(join(dir, "global", "node_modules", "fake-cli"), { recursive: true });
      writeFileSync(join(dir, "global", "node_modules", "fake-cli", "cli.js"), "");
      writeFileSync(
        join(dir, "ops-fake-shim-cli.cmd"),
        [
          "@SETLOCAL",
          '@SET "NODE_PATH=C:\\pnpm\\store\\node_modules\\fake-cli\\bin\\node_modules;%NODE_PATH%"',
          '@"%~dp0\\global\\node_modules\\fake-cli\\cli.js" %*',
        ].join("\r\n"),
      );
      process.env.PATH = `${dir}${delimiter}${pathBefore ?? ""}`;
      const bin = resolveBinary("ops-fake-shim-cli");
      assert.equal(bin.prefixArgs[0], join(dir, "global", "node_modules", "fake-cli", "cli.js"));
    } finally {
      process.env.PATH = pathBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")(
    "unwraps pnpm shims targeting TypeScript entry points",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "ops-ts-shim-"));
      const pathBefore = process.env.PATH;
      try {
        mkdirSync(join(dir, "global", "node_modules", "fake-ts-cli", "src"), { recursive: true });
        writeFileSync(join(dir, "global", "node_modules", "fake-ts-cli", "src", "cli.ts"), "");
        // Match real pnpm link shims where entry lives under `%~dp0\..\global\...`.
        mkdirSync(join(dir, "bin"), { recursive: true });
        writeFileSync(
          join(dir, "bin", "ops-fake-ts-shim.cmd"),
          ["@SETLOCAL", 'node "%~dp0\\..\\global\\node_modules\\fake-ts-cli\\src\\cli.ts" %*'].join(
            "\r\n",
          ),
        );
        process.env.PATH = `${join(dir, "bin")}${delimiter}${pathBefore ?? ""}`;
        const bin = resolveBinary("ops-fake-ts-shim");
        assert.equal(
          bin.prefixArgs[0],
          join(dir, "global", "node_modules", "fake-ts-cli", "src", "cli.ts"),
        );
      } finally {
        process.env.PATH = pathBefore;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "unwraps pnpm link --global shims targeting an absolute TypeScript entry path",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "ops-abs-shim-"));
      const pathBefore = process.env.PATH;
      try {
        const entry = join(dir, "repo", "src", "cli.ts");
        mkdirSync(join(dir, "repo", "src"), { recursive: true });
        writeFileSync(entry, "");
        mkdirSync(join(dir, "bin"), { recursive: true });
        writeFileSync(
          join(dir, "bin", "ops-abs-ts-shim.cmd"),
          [
            "@SETLOCAL",
            `@SET "NODE_PATH=${join(dir, "repo", "node_modules")};%NODE_PATH%"`,
            '@IF EXIST "%~dp0\\node.exe" (',
            `  "%~dp0\\node.exe"  "${entry}" %*`,
            ") ELSE (",
            `  node  "${entry}" %*`,
            ")",
          ].join("\r\n"),
        );
        process.env.PATH = `${join(dir, "bin")}${delimiter}${pathBefore ?? ""}`;
        const bin = resolveBinary("ops-abs-ts-shim");
        assert.equal(bin.prefixArgs[0], entry);
      } finally {
        process.env.PATH = pathBefore;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
