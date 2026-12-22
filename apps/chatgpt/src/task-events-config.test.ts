import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { taskEventsFromEnv } from "./task-events-config.ts";

const AGENTS = ["alpha", "beta", "gamma"];

describe("taskEventsFromEnv", () => {
  it("is on by default, for every registered agent, with in-memory replay", () => {
    for (const value of [undefined, "", "  "]) {
      const { taskEvents, summary } = taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS: value }, AGENTS);
      expect(taskEvents).toEqual({});
      expect(summary).toEqual({ enabled: true, canary: "all", replay: "memory" });
    }
  });

  it.each(["true", "TRUE", "1", " True "])("accepts %j as on", (value) => {
    expect(taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS: value }, AGENTS).summary.enabled).toBe(
      true,
    );
  });

  it.each(["false", "FALSE", "0", " False "])("turns events off for %j", (value) => {
    expect(taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS: value }, AGENTS)).toEqual({
      taskEvents: false,
      summary: { enabled: false, canary: "all", replay: "memory" },
    });
  });

  it.each(["yes", "off", "2", "enabled", "tru"])("fails closed on %j", (value) => {
    expect(() => taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS: value }, AGENTS)).toThrow(
      /must be true, false, 1, or 0/,
    );
  });

  it("the off switch ignores a canary or directory that would otherwise fail", () => {
    expect(
      taskEventsFromEnv(
        {
          CLAWCONNECT_TASK_EVENTS: "false",
          CLAWCONNECT_TASK_EVENTS_AGENTS: "nobody,,",
          CLAWCONNECT_TASK_EVENTS_DIR: "./somewhere",
        },
        AGENTS,
      ).taskEvents,
    ).toBe(false);
  });

  it("narrows to a canary of registered agents, deduplicated and trimmed", () => {
    const { taskEvents, summary } = taskEventsFromEnv(
      { CLAWCONNECT_TASK_EVENTS_AGENTS: " beta, alpha ,beta" },
      AGENTS,
    );
    expect(taskEvents).toEqual({ agents: ["beta", "alpha"] });
    expect(summary).toEqual({ enabled: true, canary: 2, replay: "memory" });
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["a trailing comma", "alpha,"],
    ["an empty middle entry", "alpha,,beta"],
  ])("fails closed on a canary that is %s", (_label, value) => {
    expect(() => taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS_AGENTS: value }, AGENTS)).toThrow(
      /empty entry/,
    );
  });

  it("fails closed on a canary naming an unregistered agent, without echoing the value", () => {
    let message = "";
    try {
      taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS_AGENTS: "alpha,omega-synthetic-entry" }, AGENTS);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/CLAWCONNECT_TASK_EVENTS_AGENTS names 1 unregistered agent id/);
    expect(message).not.toContain("omega-synthetic-entry");
  });

  it("resolves a replay directory, and treats a blank one as unset", () => {
    const disk = taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS_DIR: " ./events " }, AGENTS);
    expect(disk.taskEvents).toEqual({ replayStoreDir: resolve("./events") });
    expect(disk.summary.replay).toBe("disk");
    expect(taskEventsFromEnv({ CLAWCONNECT_TASK_EVENTS_DIR: "  " }, AGENTS).taskEvents).toEqual({});
  });
});

describe("the shipped entrypoint", () => {
  const entrypoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  let dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
  });

  function boot(extra: Record<string, string>) {
    const home = mkdtempSync(join(tmpdir(), "task-events-config-"));
    dirs.push(home);
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, [entrypoint], {
        cwd: home,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          OPENCLAW_URL: "ws://127.0.0.1:1",
          OPENCLAW_PASSWORD: "x",
          CLAWCONNECT_AGENT_ALIAS: "alpha",
          CLAWCONNECT_BUILD_SHA: "test",
          PORT: "0",
          ...extra,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const guard = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.on("exit", (code) => {
        clearTimeout(guard);
        done({ code, stdout, stderr });
      });
    });
  }

  /** A port nothing is listening on right now. */
  const freePort = () =>
    new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => done(port));
      });
    });

  /**
   * Boots the entrypoint, waits until it serves, sends one authenticated
   * request (which loads the token file), then stops it and returns what it
   * printed.
   */
  async function serveOnce(extra: Record<string, string>) {
    const home = mkdtempSync(join(tmpdir(), "task-events-config-"));
    dirs.push(home);
    const port = await freePort();
    const child = spawn(process.execPath, [entrypoint], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        OPENCLAW_URL: "ws://127.0.0.1:1",
        OPENCLAW_PASSWORD: "x",
        CLAWCONNECT_AGENT_ALIAS: "alpha",
        CLAWCONNECT_BUILD_SHA: "test",
        PORT: String(port),
        ...extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise<void>((done) => child.on("exit", () => done()));
    try {
      const deadline = Date.now() + 15_000;
      while (!output.includes("Server running")) {
        if (Date.now() > deadline) throw new Error(`entrypoint never served:\n${output}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      await fetch(`http://127.0.0.1:${port}/mcp?agent=alpha`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-synthetic-file-1",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    return output;
  }

  it("logs only aggregate counts for personal tokens, never a principal, a token, or a malformed entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "task-events-config-tokens-"));
    dirs.push(dir);
    const good = join(dir, "good.json");
    writeFileSync(
      good,
      JSON.stringify([
        { name: "principal-synthetic-file", token: "tok-synthetic-file-1" },
        { name: "principal-synthetic-file-dup", token: "tok-synthetic-file-1" },
        { name: 42, token: "tok-synthetic-file-bad" },
      ]),
    );
    const output = await serveOnce({
      MCP_USER_TOKENS:
        "principal-synthetic-env:tok-synthetic-env-1,malformed-synthetic-entry-no-colon,principal-synthetic-dup:tok-synthetic-env-1",
      MCP_USER_TOKENS_FILE: good,
    });
    expect(output).toContain("env personal tokens loaded: 1 token(s) for 1 principal(s)");
    expect(output).toContain("runtime personal tokens loaded: 1 token(s) for 1 principal(s)");
    expect(output).toMatch(/skipped 1 malformed token entry/);
    expect(output).toMatch(/skipped 1 duplicate token/);
    for (const secret of [
      "principal-synthetic",
      "tok-synthetic",
      "malformed-synthetic",
    ]) {
      expect(output).not.toContain(secret);
    }

    const broken = join(dir, "broken.json");
    writeFileSync(broken, '{"principal-synthetic-broken": "tok-synthetic-broken", oops');
    const brokenOutput = await serveOnce({ MCP_USER_TOKENS_FILE: broken });
    expect(brokenOutput).toMatch(/failed to read token file .*: SyntaxError/);
    expect(brokenOutput).not.toContain("principal-synthetic");
    expect(brokenOutput).not.toContain("tok-synthetic");
  });

  it.each([
    [{ CLAWCONNECT_TASK_EVENTS: "maybe" }, /CLAWCONNECT_TASK_EVENTS must be/],
    [{ CLAWCONNECT_TASK_EVENTS_AGENTS: "" }, /empty entry/],
    [{ CLAWCONNECT_TASK_EVENTS_AGENTS: "omega-synthetic-entry" }, /names 1 unregistered agent id/],
  ])(
    "refuses to start on %j instead of serving a configuration nobody intended",
    async (env, message) => {
      const { code, stdout, stderr } = await boot(env);
      expect(code).toBe(1);
      expect(stderr).toMatch(message);
      expect(stdout).not.toContain("Server running");
      expect(`${stdout}${stderr}`).not.toContain("omega-synthetic-entry");
    },
  );
});
