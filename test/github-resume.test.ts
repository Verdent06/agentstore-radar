import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubAdapter } from "../src/adapters/github.ts";
import { createDiscoveredRefs, type CollectContext } from "../src/adapters/types.ts";
import { collect } from "../src/commands/collect.ts";
import { freshRowCount } from "../src/lib/coverage.ts";
import { GITHUB_COLLECT_BUDGET_MS } from "../src/lib/config.ts";
import { createHttpClient, type FetchImpl } from "../src/lib/http.ts";
import { readSourceRows, writeNormalized } from "../src/lib/io.ts";
import { mergeApps } from "../src/lib/merge.ts";
import { loadCheckpoint, persistCheckpoint, persistEntityCache, persistLastFetched } from "../src/lib/rolling.ts";
import { emptySourceRow, type SnapshotManifest, type SourceManifest, type SourceRow } from "../src/lib/schema.ts";

const silent = { info() {}, warn() {}, error() {} };

const DATE = "2026-12-07";
const PRIOR = "2026-12-06";
const MORNING = "2026-12-07T01:20:00.000Z";
const RECOVERY_AT = "2026-12-07T08:47:00.000Z";
const AFTER_MIDNIGHT = "2026-12-08T00:05:00.000Z";
const FETCHED = 100;
const TOTAL = 101;

function repoId(index: number): string {
  return `org/repo-${index}`;
}

function githubRow(date: string, id: string, fetchedAt: string, carried = false): SourceRow {
  return emptySourceRow({
    snapshot_date: date,
    app_id: `github:${id}`,
    source: "github",
    source_id: id,
    name: id,
    repo_url: `https://github.com/${id}`,
    homepage: `https://github.com/${id}`,
    stars: 10,
    forks: 1,
    open_issues: 0,
    pushed_at: "2026-12-06T00:00:00.000Z",
    status: "active",
    fork: false,
    fetched_at: fetchedAt,
    carried_forward: carried,
    frozen: false,
  });
}

function pausedRow(source: "smithery" | "gemini-cli" | "pypi" | "npm" | "mcp-registry"): SourceRow {
  return emptySourceRow({
    snapshot_date: DATE,
    app_id: `${source}:kept`,
    source,
    source_id: "kept",
    name: "kept",
    fetched_at: MORNING,
    carried_forward: source !== "npm" && source !== "mcp-registry",
    frozen: source !== "npm" && source !== "mcp-registry",
  });
}

function coreComplete(source: "mcp-registry" | "npm"): SourceManifest {
  return {
    source,
    rowCount: 1,
    skipped: false,
    failed: false,
    truncated: false,
    collectedAt: MORNING,
    existingRows: 10,
    refetchedExisting: 10,
    refetchedExistingShare: 1,
    ...(source === "npm" ? { mismatchChangedNotFresh: 0, mismatchFreshUnchanged: 0 } : {}),
  };
}

function graphqlFetch(): FetchImpl {
  return async (_input, init) => {
    const raw = String(init?.body ?? "");
    let query = raw;
    try {
      const parsed = JSON.parse(raw) as { query?: string };
      if (parsed.query) {
        query = parsed.query;
      }
    } catch {
      // body is the raw query
    }
    const data: Record<string, unknown> = {
      rateLimit: { remaining: 5000, resetAt: "2026-12-07T12:00:00.000Z", cost: 1 },
    };
    const pattern = /r(\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g;
    for (const match of query.matchAll(pattern)) {
      const owner = match[2]!;
      const repo = match[3]!;
      data[`r${match[1]}`] = {
        nameWithOwner: `${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}`,
        stargazerCount: 10,
        forkCount: 1,
        pushedAt: "2026-12-06T00:00:00.000Z",
        isArchived: false,
        isFork: false,
        issues: { totalCount: 0 },
      };
    }
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function dayManifest(github: SourceManifest): SnapshotManifest {
  const sources: SourceManifest[] = [
    coreComplete("mcp-registry"),
    {
      source: "smithery",
      rowCount: 1,
      skipped: false,
      failed: false,
      truncated: false,
      collectedAt: MORNING,
    },
    {
      source: "gemini-cli",
      rowCount: 1,
      skipped: false,
      failed: false,
      truncated: false,
      collectedAt: MORNING,
    },
    github,
    coreComplete("npm"),
    {
      source: "pypi",
      rowCount: 1,
      skipped: false,
      failed: false,
      truncated: false,
      collectedAt: MORNING,
    },
  ];
  return {
    snapshotDate: DATE,
    collectedAt: MORNING,
    appCount: 1,
    sourceRowCount: 1,
    partial: true,
    sources,
  };
}

describe("github checkpoint resume", () => {
  it("resumes a truncated github day on --if-incomplete --recover-npm without zeroing fresh rows", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "radar-gh-resume-"));
    const discovered = createDiscoveredRefs();
    for (let index = 0; index < TOTAL; index += 1) {
      const id = repoId(index);
      const [owner, repo] = id.split("/");
      discovered.githubRepos.set(id, { owner: owner ?? "", repo: repo ?? "" });
    }
    let cronCalls = 0;
    const cronCtx: CollectContext = {
      snapshotDate: DATE,
      collectedAt: MORNING,
      dataDir,
      now: new Date(MORNING),
      env: { GITHUB_TOKEN: "test-token" },
      http: createHttpClient({
        fetchImpl: async (input, init) => {
          cronCalls += 1;
          return graphqlFetch()(input, init);
        },
        maxRetries: 0,
      }),
      log: silent,
      discovered,
      monotonicNow: () => (cronCalls > 0 ? GITHUB_COLLECT_BUDGET_MS : 0),
      sleep: async () => {},
    };
    const cron = await githubAdapter.collect(cronCtx);
    expect(cron.truncated).toBe(true);
    expect(cron.fetchedThisRunCount).toBe(FETCHED);
    expect(cronCalls).toBe(1);
    const checkpoint = loadCheckpoint(dataDir, "github");
    expect(checkpoint?.snapshotDate).toBe(DATE);
    expect(checkpoint?.dueKeys.slice(checkpoint.nextIndex)).toEqual([repoId(FETCHED)]);
    expect(cron.records.some((row) => row.source_id === repoId(FETCHED))).toBe(false);

    const priorRows = Array.from({ length: TOTAL }, (_, index) =>
      githubRow(PRIOR, repoId(index), "2026-12-06T01:00:00.000Z"),
    );
    writeNormalized(PRIOR, priorRows, mergeApps(PRIOR, priorRows), {
      snapshotDate: PRIOR,
      collectedAt: "2026-12-06T01:00:00.000Z",
      appCount: priorRows.length,
      sourceRowCount: priorRows.length,
      partial: false,
      sources: [],
    }, dataDir);

    const morningRows = [
      ...cron.records,
      pausedRow("mcp-registry"),
      pausedRow("smithery"),
      pausedRow("gemini-cli"),
      pausedRow("npm"),
      pausedRow("pypi"),
    ];
    const morningFresh = freshRowCount(morningRows.filter((row) => row.source === "github"));
    expect(morningFresh).toBe(FETCHED);
    writeNormalized(
      DATE,
      morningRows,
      mergeApps(DATE, morningRows),
      dayManifest({
        source: "github",
        rowCount: cron.records.length,
        skipped: false,
        failed: false,
        truncated: true,
        collectedAt: MORNING,
        existingRows: TOTAL,
        refetchedExisting: FETCHED,
        refetchedExistingShare: FETCHED / TOTAL,
        mismatchChangedNotFresh: 0,
        freshTodayCount: FETCHED,
        fetchedThisRunCount: FETCHED,
      }),
      dataDir,
    );

    let recoveryCalls = 0;
    const notes: string[] = [];
    const outcome = await collect({
      date: DATE,
      dataDir,
      now: new Date(RECOVERY_AT),
      ifIncomplete: true,
      recoverNpm: true,
      sources: ["mcp-registry", "smithery", "gemini-cli", "github", "pypi"],
      env: { GITHUB_TOKEN: "test-token" },
      http: createHttpClient({
        fetchImpl: async (input, init) => {
          recoveryCalls += 1;
          if (!String(input).includes("api.github.com/graphql")) {
            throw new Error(`recovery must not fetch ${String(input)}`);
          }
          return graphqlFetch()(input, init);
        },
        maxRetries: 0,
      }),
      log: {
        info(message) {
          notes.push(message);
        },
        warn(message) {
          notes.push(message);
        },
        error(message) {
          notes.push(message);
        },
      },
      sourceAttempts: 1,
      sleep: async () => {},
    });

    const logText = notes.join("\n");
    expect(logText).toMatch(/github fetching repositories/);
    expect(logText).not.toMatch(/refusing to replace/);
    expect(outcome.wrote).toBe(true);
    expect(recoveryCalls).toBe(1);

    const github = outcome.manifest?.sources.find((source) => source.source === "github");
    expect(github?.truncated).toBe(false);
    // This run fetched the leftover only. Morning rows stay on their own stamp
    // and are not added again on top of the day's refetchedExisting.
    expect(github?.fetchedThisRunCount).toBe(1);
    expect(github?.refetchedExisting).toBe(TOTAL);
    expect(github?.existingRows).toBe(TOTAL);
    expect(github?.refetchedExistingShare).toBe(1);
    expect(github?.mismatchChangedNotFresh).toBe(0);
    expect(github?.refetchedExisting).not.toBe(FETCHED + FETCHED + 1);

    const rows = readSourceRows(DATE, dataDir).filter((row) => row.source === "github");
    expect(rows).toHaveLength(TOTAL);
    const kept = rows.filter((row) => row.source_id !== repoId(FETCHED));
    expect(kept).toHaveLength(FETCHED);
    for (const row of kept) {
      expect(row.fetched_at).toBe(MORNING);
      expect(row.carried_forward).toBe(false);
      expect(row.stars).toBe(10);
    }
    const leftover = rows.find((row) => row.source_id === repoId(FETCHED));
    expect(leftover?.fetched_at).toBe(RECOVERY_AT);
    expect(leftover?.carried_forward).toBe(false);
    expect(freshRowCount(rows)).toBe(TOTAL);
    expect(loadCheckpoint(dataDir, "github")).toBeNull();
  });

  it("does not write a 2026-12-07 github fetch after UTC midnight", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "radar-gh-midnight-"));
    persistLastFetched(dataDir, "github", { "org/kept": MORNING });
    persistEntityCache(dataDir, "github", {
      "org/kept": {
        nameWithOwner: "org/kept",
        url: "https://github.com/org/kept",
        stargazerCount: 10,
        forkCount: 1,
        pushedAt: "2026-12-06T00:00:00.000Z",
        isArchived: false,
        isFork: false,
        issues: { totalCount: 0 },
      },
    });
    persistCheckpoint(dataDir, "github", {
      snapshotDate: DATE,
      dueKeys: ["org/kept", "org/left"],
      nextIndex: 1,
      startedAt: MORNING,
    });
    const kept = githubRow(DATE, "org/kept", MORNING);
    const rows = [kept, pausedRow("mcp-registry"), pausedRow("smithery"), pausedRow("gemini-cli"), pausedRow("npm"), pausedRow("pypi")];
    writeNormalized(
      DATE,
      rows,
      mergeApps(DATE, rows),
      dayManifest({
        source: "github",
        rowCount: 1,
        skipped: false,
        failed: false,
        truncated: true,
        collectedAt: MORNING,
        existingRows: 2,
        refetchedExisting: 1,
        refetchedExistingShare: 0.5,
        mismatchChangedNotFresh: 0,
        freshTodayCount: 1,
        fetchedThisRunCount: 1,
      }),
      dataDir,
    );
    let calls = 0;
    const outcome = await collect({
      date: DATE,
      dataDir,
      now: new Date(AFTER_MIDNIGHT),
      wallNow: () => new Date(AFTER_MIDNIGHT),
      ifIncomplete: true,
      recoverNpm: true,
      sources: ["mcp-registry", "smithery", "gemini-cli", "github", "pypi"],
      env: { GITHUB_TOKEN: "test-token" },
      http: createHttpClient({
        fetchImpl: async () => {
          calls += 1;
          throw new Error("github resume must not fetch after UTC midnight");
        },
        maxRetries: 0,
      }),
      log: silent,
      sourceAttempts: 1,
      sleep: async () => {},
    });
    expect(calls).toBe(0);
    expect(outcome.wrote).toBe(true);
    expect(outcome.manifest?.sources.find((source) => source.source === "github")?.truncated).toBe(true);
    expect(outcome.manifest?.sources.find((source) => source.source === "github")?.fetchedThisRunCount).toBe(0);
    const githubRows = readSourceRows(DATE, dataDir).filter((row) => row.source === "github");
    expect(githubRows.map((row) => row.source_id)).toEqual(["org/kept"]);
    expect(githubRows[0]?.fetched_at).toBe(MORNING);
    expect(githubRows.some((row) => row.fetched_at?.startsWith("2026-12-08"))).toBe(false);
    expect(freshRowCount(githubRows)).toBe(1);
    expect(loadCheckpoint(dataDir, "github")?.dueKeys).toContain("org/left");
  });
});
