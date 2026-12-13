import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { runEvalSuite } from "../src/evals/runner.js";
import { exportReport } from "../src/export/report.js";
import {
  exportGeoJsonAndMap,
  exportGraphMlAndNetwork,
  exportTimelineHtml,
} from "../src/export/visuals.js";
import { loadExtensions } from "../src/ext/loader.js";
import { convertDateOnDemand, parseHistoricalDate } from "../src/ledger/dates.js";
import { LedgerStore } from "../src/ledger/store.js";
import { appendInboxFinding, cronMatchesDate, parseSchedule } from "../src/scheduler/index.js";
import { listWorkflows, runWorkflowSteps } from "../src/workflows/runner.js";
import { tmp } from "./helpers.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("Stages 3-8: Ledger, Dates, Exporters, Evals, Workflows, Scheduler, Extensions", () => {
  it("preserves historical date uncertainty and converts Julian/Gregorian on demand via JDN", () => {
    const circa = parseHistoricalDate("c. 1650", "Julian");
    expect(circa.certainty).toBe("circa");
    expect(circa.original_text).toBe("c. 1650");
    expect(convertDateOnDemand(circa, "Gregorian").note).toContain("uncertainty preserved");

    const fireJulian = parseHistoricalDate("1666-09-02", "Julian");
    const conv = convertDateOnDemand(fireJulian, "Gregorian");
    expect(conv.converted).toBe("1666-09-12");
    expect(fireJulian.calendar).toBe("Julian");
  });

  it("enforces span-bounded verbatim quote checks, human sign-off, and entity same_as proposals", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "diary.txt"),
      "[p. 1] Sept 2: Samuel Pepys saw the fire at three in the morning.\n[p. 2] Over 300 houses burned.\n",
    );
    const store = new LedgerStore(dir);
    try {
      const { source } = store.addSource({
        title: "Pepys Diary",
        author: "Samuel Pepys",
        filePath: "diary.txt",
        date: "1666-09-02",
        calendar: "Julian",
      });
      // Quote exists on p. 2, NOT p. 1 -> must fail in code
      expect(() =>
        store.addClaim({
          sourceId: source.id,
          location: "p. 1",
          quote: "Over 300 houses burned.",
          statement: "300 houses burned.",
        }),
      ).toThrow(/not found verbatim inside stated location/i);

      const added = store.addClaim({
        sourceId: source.id,
        location: "p. 1",
        quote: "Samuel Pepys saw the fire at three in the morning.",
        statement: "Pepys saw the fire around 3 a.m.",
        date: "1666-09-02",
        calendar: "Julian",
        lat: 51.51,
        lon: -0.08,
        place: "London",
        entities: [{ name: "Samuel Pepys", kind: "person" }],
      });
      expect(added.claim.status).toBe("proposed");
      expect(existsSync(store.jsonlPath)).toBe(true);

      // Name variant must auto-propose same_as link
      const added2 = store.addClaim({
        sourceId: source.id,
        location: "p. 2",
        quote: "Over 300 houses burned.",
        statement: "Over 300 houses burned near Fish-street.",
        entities: [{ name: "S. Pepys", kind: "person" }],
      });
      expect(
        added2.proposedLinks.some((l) => l.relation === "same_as" && l.status === "proposed"),
      ).toBe(true);

      // Transition to verified requires humanApproved + actor
      expect(() =>
        store.verifyClaim({ claimId: added.claim.id, status: "verified", actor: "researcher" }),
      ).toThrow(/human_approved=true/);

      const verified = store.verifyClaim({
        claimId: added.claim.id,
        status: "verified",
        actor: "Dakshesh",
        humanApproved: true,
      });
      expect(verified.status).toBe("verified");
    } finally {
      store.close();
    }
  });

  it("exports verified-only report body + unverified appendix + BibTeX/CSL/HTML/visuals", async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "src.txt"),
      "[p. 1] Verified fact alpha.\n[p. 2] Unverified rumor beta.\n",
    );
    const store = new LedgerStore(dir);
    try {
      const { source } = store.addSource({
        title: "Chronicle",
        author: "Anon",
        filePath: "src.txt",
      });
      const c1 = store.addClaim({
        sourceId: source.id,
        location: "p. 1",
        quote: "Verified fact alpha.",
        statement: "Alpha occurred.",
        date: "1666-09-02",
        calendar: "Julian",
        lat: 51.5,
        lon: -0.1,
        place: "London",
        entities: [{ name: "London", kind: "place" }],
      });
      store.verifyClaim({
        claimId: c1.claim.id,
        status: "verified",
        actor: "Editor",
        humanApproved: true,
      });
      store.addClaim({
        sourceId: source.id,
        location: "p. 2",
        quote: "Unverified rumor beta.",
        statement: "Beta rumored.",
      });

      const md = await exportReport({ store, format: "md", title: "London 1666" });
      expect(md.verifiedCount).toBe(1);
      expect(md.appendixCount).toBe(1);
      const bodyPart = md.content.split("## Appendix")[0]!;
      const appendixPart = md.content.split("## Appendix")[1]!;
      expect(bodyPart).toContain("Alpha occurred.");
      expect(bodyPart).not.toContain("Beta rumored.");
      expect(appendixPart).toContain("Beta rumored.");

      expect((await exportReport({ store, format: "bibtex" })).content).toContain("@misc{src_1");
      expect((await exportReport({ store, format: "csl" })).content).toContain('"Chronicle"');
      expect(
        (await exportReport({ store, format: "html", title: "London 1666" })).content,
      ).toContain("<h1>London 1666</h1>");

      const timeline = exportTimelineHtml(store.listClaims());
      expect(timeline).toContain("1666-09-02");
      const geo = exportGeoJsonAndMap(store.listClaims());
      expect(geo.geojson).toContain('"FeatureCollection"');
      const net = exportGraphMlAndNetwork(
        store.listClaims(),
        store.listEntities(),
        store.listLinks(),
      );
      expect(net.graphml).toContain("<graphml");
    } finally {
      store.close();
    }
  });

  it("passes the Pepys/Gazette provenance eval suite", () => {
    const report = runEvalSuite(REPO_ROOT);
    expect(report.total).toBe(4);
    expect(report.passed).toBe(4);
    expect(report.failed).toBe(0);
  });

  it("loads workflows with human review gates, parses schedules, and runs subprocess extensions", async () => {
    const workflows = listWorkflows(REPO_ROOT);
    expect(workflows.map((w) => w.name)).toEqual(["ingest", "investigate", "report"]);
    const ingest = workflows.find((w) => w.name === "ingest")!;
    const stepsOut = await runWorkflowSteps(ingest, {
      executeStep: async (s) => `ran:${s.id}`,
      approveReview: async () => false,
    });
    expect(stepsOut.at(-1)?.status).toBe("halted_for_review");

    expect(parseSchedule("every 15m").cron).toBe("*/15 * * * *");
    expect(cronMatchesDate("30 9 * * *", new Date(2026, 11, 13, 9, 30))).toBe(true);

    const dir = tmp();
    const inbox = appendInboxFinding(dir, "inbox.md", "nightly", "Summary ready.");
    expect(readFileSync(inbox, "utf8")).toContain("Scheduled Job: nightly");

    // Subprocess JSON-RPC extension test
    const extDir = join(REPO_ROOT, "examples/extensions/ledger-approval-guard");
    mkdirSync(join(dir, ".ibidem"), { recursive: true });
    const { config } = loadConfig({
      cwd: dir,
      home: tmp(),
      overrides: { extensions: { enabled: true, allow_in_process: false, paths: [extDir] } },
    });
    const exts = await loadExtensions(config, dir);
    expect(exts).toHaveLength(1);
    expect(exts[0]?.mode).toBe("subprocess");
    try {
      const denied = await exts[0]!.callHook("before_tool", {
        tool: "ledger_verify",
        args: { status: "verified", human_approved: false },
      });
      expect(denied.allow).toBe(false);
      const allowed = await exts[0]!.callHook("before_tool", {
        tool: "ledger_verify",
        args: { status: "verified", human_approved: true },
      });
      expect(allowed.allow).toBe(true);
    } finally {
      await Promise.all(exts.map((x) => x.close()));
    }
  });
});
