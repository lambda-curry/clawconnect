import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vite-plus/test";

/**
 * ClawConnect is public. Nothing a reader can see should require, assume, or
 * even name the private host, company, or agent deployment it happens to have
 * been built alongside — an integration is supposed to read as "bring your own
 * runtime", and a stray internal name quietly turns that into "bring ours".
 *
 * Grep is the whole mechanism on purpose: a test file runs everywhere the
 * suite does — locally and in `.github/workflows/ci.yml` — so the check
 * cannot be skipped by forgetting a separate step.
 *
 * See docs/architecture/runtime-boundary.md for what the boundary actually is.
 */

const REPO_ROOT = join(import.meta.dirname, "..");

/**
 * Private names. `claude-fleet` is deliberately NOT here: it is the runtime id
 * used by the example module in `examples/local-tmux-runtime/`, so banning it
 * would hide the example rather than clean anything up.
 */
const BANNED_NAMES = /\b(clawdy|saffron|t3|arbor|main-mini|minip3)\b/i;

/** Things no public file can meaningfully reference, wherever they appear. */
const BANNED_REFERENCES = /(\/Users\/|\b(thr|art|con)_[0-9a-f]{6,})/;

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".job-store"]);

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, keep));
    else if (keep(full)) out.push(full);
  }
  return out;
}

/** file → the offending lines, as `path:lineNo: text`, for a readable failure. */
function offenders(files: string[], pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (pattern.test(line)) hits.push(`${relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  return hits;
}

const isMarkdown = (p: string) => p.endsWith(".md");

/**
 * Docs a newcomer actually navigates. The dated `docs/architecture/2026-*.md`
 * and `docs/decisions/` files are excluded here and only checked for internal
 * references below: they are historical build records, each carrying its own
 * non-normative banner, and rewriting history to look tidier would make them
 * worse records.
 */
const PUBLIC_DOCS = walk(REPO_ROOT, isMarkdown).filter((p) => {
  const rel = relative(REPO_ROOT, p);
  if (rel.startsWith(`docs${sep}architecture${sep}20`)) return false;
  if (rel.startsWith(`docs${sep}decisions${sep}`)) return false;
  return true;
});

/** Shipped source. Test files are excluded — this file names every banned term. */
const SHIPPED_SOURCE = walk(
  join(REPO_ROOT, "packages"),
  (p) => /\.(ts|js)$/.test(p) && !p.includes(".test."),
).concat(walk(join(REPO_ROOT, "apps"), (p) => /\.(ts|js|html)$/.test(p) && !p.includes(".test.")));

/**
 * The example receiver package and the CI workflow, every file: they are
 * consumed by readers as-is, tests included, and CI is where a stray host
 * name or runner path would be most tempting.
 */
const EXAMPLE_AND_CI = walk(join(REPO_ROOT, "examples", "task-events-receiver"), () => true).concat(
  [join(REPO_ROOT, ".github", "workflows", "ci.yml")].filter((p) => existsSync(p)),
);

describe("public surface stays host-neutral", () => {
  it("finds the files it is supposed to be checking", () => {
    // A walk that silently matched nothing would make every assertion below
    // pass for the wrong reason.
    expect(PUBLIC_DOCS.map((p) => relative(REPO_ROOT, p))).toContain("README.md");
    expect(PUBLIC_DOCS.map((p) => relative(REPO_ROOT, p))).toContain(
      join("docs", "architecture", "runtime-boundary.md"),
    );
    expect(SHIPPED_SOURCE.length).toBeGreaterThan(20);
    expect(EXAMPLE_AND_CI.map((p) => relative(REPO_ROOT, p))).toEqual(
      expect.arrayContaining([
        join("examples", "task-events-receiver", "receiver.ts"),
        join("examples", "task-events-receiver", "codex-host.test.ts"),
        join(".github", "workflows", "ci.yml"),
      ]),
    );
  });

  it("can fail — negative control on both patterns", () => {
    // A hygiene check that cannot fail is decoration. These are the exact
    // strings this sweep removed from the repository.
    expect(BANNED_NAMES.test("then ask Clawdy to continue")).toBe(true);
    expect(BANNED_NAMES.test('runtime: "t3-fleet"')).toBe(true);
    expect(BANNED_REFERENCES.test("`/Users/someone/notes/report.md`")).toBe(true);
    expect(BANNED_REFERENCES.test("thread `thr_9dfe1478`")).toBe(true);
    // …and the exemption holds: the legacy adapter's real id stays legal.
    expect(BANNED_NAMES.test("the claude-fleet example runtime")).toBe(false);
  });

  it("names no private host, company, or agent in public docs", () => {
    expect(offenders(PUBLIC_DOCS, BANNED_NAMES)).toEqual([]);
  });

  it("names no private host, company, or agent in shipped source", () => {
    expect(offenders(SHIPPED_SOURCE, BANNED_NAMES)).toEqual([]);
  });

  it("names no private host, path, or id in the example receiver or CI", () => {
    expect(offenders(EXAMPLE_AND_CI, BANNED_NAMES)).toEqual([]);
    expect(offenders(EXAMPLE_AND_CI, BANNED_REFERENCES)).toEqual([]);
  });

  it("references no internal path or thread id in any document", () => {
    expect(offenders(walk(REPO_ROOT, isMarkdown), BANNED_REFERENCES)).toEqual([]);
  });

  it("uses no retired vocabulary in current docs or shipped source", () => {
    // Renaming code and renaming the docs that describe it are two jobs, and
    // the second is the one that gets skipped: three separate stale names
    // survived the seam rename because the sweep ran over packages/ and apps/
    // but not docs/. Dated records are exempt — they describe the old tree on
    // purpose and carry a then/now map.
    const RETIRED = [
      "fleetAttachment",
      "FleetAttachmentRecord",
      "SessionFleetState",
      "FleetDirective",
      "FleetLiveStatus",
      "FleetAttachmentStore",
      "parseFleetDirective",
      "fleetStoreDir",
      "CLAWCONNECT_FLEET_STORE_DIR",
      "[[clawconnect:fleet]]",
      ".fleet.json",
      "DEFAULT_AGENT_SESSION_TIMEOUT_MS",
    ];
    const pattern = new RegExp(RETIRED.map((n) => n.replace(/[[\]]/g, "\\$&")).join("|"));
    expect(offenders([...PUBLIC_DOCS, ...SHIPPED_SOURCE], pattern)).toEqual([]);
  });

  it("cites no source file that does not exist, in public docs", () => {
    // The rename that moved fleet-*.ts left a public guide pointing at a
    // deleted test file. Historical records are exempt by the same rule as
    // above — they cite the tree as it was, and carry their own rename map.
    const dangling: string[] = [];
    for (const doc of PUBLIC_DOCS) {
      const text = readFileSync(doc, "utf8");
      for (const m of text.matchAll(/`((?:packages|apps)\/[\w./-]+\.(?:ts|js|html))`/g)) {
        if (!existsSync(join(REPO_ROOT, m[1]!)))
          dangling.push(`${relative(REPO_ROOT, doc)} → ${m[1]}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it("keeps the runtime seam documented as optional", async () => {
    const boundary = readFileSync(join(REPO_ROOT, "docs/architecture/runtime-boundary.md"), "utf8");
    expect(boundary).toMatch(/registers no runtime/);

    // Behavioral, not textual. An earlier version of this test grepped the
    // entrypoints for the registry class name; once loading moved behind
    // loadAgentSessionRuntimes() that grep passed for the wrong reason. Assert
    // the actual invariant instead: with no module named, nothing is
    // registered, so a default install cannot reach any runtime.
    const { loadAgentSessionRuntimes, RUNTIME_MODULES_ENV } =
      await import("../packages/core/src/runtime-modules.ts");
    await expect(loadAgentSessionRuntimes(undefined)).resolves.toBeUndefined();
    await expect(loadAgentSessionRuntimes("")).resolves.toBeUndefined();

    // And the operator-facing way in is documented, or the seam is unreachable
    // in practice from a shipped binary — the gap that motivated it.
    const guide = readFileSync(join(REPO_ROOT, "docs/guides/runtime-integration.md"), "utf8");
    expect(guide).toContain(RUNTIME_MODULES_ENV);
  });
});
