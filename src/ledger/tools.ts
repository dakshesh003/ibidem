import { defineTool, type Tool } from "../core/tools.js";
import { convertDateOnDemand, parseHistoricalDate } from "./dates.js";
import { LedgerStore } from "./store.js";
import type { CalendarKind, ClaimStatus } from "./types.js";

export const ledgerAddTool = defineTool<{
  source_id: string;
  location: string;
  quote: string;
  statement: string;
  date?: string;
  calendar?: CalendarKind;
  entities?: Array<{ name: string; kind?: string }>;
  lat?: number;
  lon?: number;
  place?: string;
  notes?: string;
}>({
  name: "ledger_add",
  description:
    "Propose a claim in the source ledger. Fails in code unless the whitespace-normalized quote matches verbatim inside the stated location span.",
  parameters: {
    type: "object",
    properties: {
      source_id: { type: "string", minLength: 1 },
      location: { type: "string", minLength: 1 },
      quote: { type: "string", minLength: 1 },
      statement: { type: "string", minLength: 1 },
      date: { type: "string" },
      calendar: { type: "string", enum: ["Julian", "Gregorian", "unknown"] },
      entities: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string", minLength: 1 }, kind: { type: "string" } },
          required: ["name"],
        },
      },
      lat: { type: "number" },
      lon: { type: "number" },
      place: { type: "string" },
      notes: { type: "string" },
    },
    required: ["source_id", "location", "quote", "statement"],
    additionalProperties: false,
  },
  permission: "write",
  async run(a, ctx) {
    const store = new LedgerStore(ctx.cwd);
    try {
      const res = store.addClaim({
        sourceId: a.source_id,
        location: a.location,
        quote: a.quote,
        statement: a.statement,
        ...(a.date ? { date: a.date } : {}),
        ...(a.calendar ? { calendar: a.calendar } : {}),
        ...(a.entities ? { entities: a.entities } : {}),
        ...(a.lat !== undefined ? { lat: a.lat } : {}),
        ...(a.lon !== undefined ? { lon: a.lon } : {}),
        ...(a.place ? { place: a.place } : {}),
        ...(a.notes ? { notes: a.notes } : {}),
      });
      return JSON.stringify(res, null, 2);
    } finally {
      store.close();
    }
  },
});

export const ledgerSearchTool = defineTool<{
  query?: string;
  status?: ClaimStatus;
  convert_date?: { date: string; calendar: CalendarKind; target: "Julian" | "Gregorian" };
}>({
  name: "ledger_search",
  description:
    "Search ledger claims by text or status, or compute on-demand Julian/Gregorian conversion without mutating stored dates.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      status: { type: "string", enum: ["proposed", "verified", "disputed"] },
      convert_date: {
        type: "object",
        properties: {
          date: { type: "string", minLength: 1 },
          calendar: { type: "string", enum: ["Julian", "Gregorian", "unknown"] },
          target: { type: "string", enum: ["Julian", "Gregorian"] },
        },
        required: ["date", "calendar", "target"],
      },
    },
    additionalProperties: false,
  },
  permission: "read",
  async run(a, ctx) {
    if (a.convert_date) {
      const parsed = parseHistoricalDate(a.convert_date.date, a.convert_date.calendar);
      return JSON.stringify(
        { original: parsed, conversion: convertDateOnDemand(parsed, a.convert_date.target) },
        null,
        2,
      );
    }
    const store = new LedgerStore(ctx.cwd);
    try {
      const claims = a.query ? store.searchClaims(a.query, a.status) : store.listClaims(a.status);
      return JSON.stringify({ sources: store.listSources(), claims }, null, 2);
    } finally {
      store.close();
    }
  },
});

export const ledgerVerifyTool = defineTool<{
  claim_id: string;
  status: ClaimStatus;
  actor: string;
  human_approved?: boolean;
  verifier_verdict?: string;
}>({
  name: "ledger_verify",
  description:
    "Transition a claim status (proposed | verified | disputed). Verified requires human_approved=true and actor by default.",
  parameters: {
    type: "object",
    properties: {
      claim_id: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["proposed", "verified", "disputed"] },
      actor: { type: "string", minLength: 1 },
      human_approved: { type: "boolean" },
      verifier_verdict: { type: "string" },
    },
    required: ["claim_id", "status", "actor"],
    additionalProperties: false,
  },
  permission: "ledger_status_change",
  async run(a, ctx) {
    const store = new LedgerStore(ctx.cwd);
    try {
      const updated = store.verifyClaim({
        claimId: a.claim_id,
        status: a.status,
        actor: a.actor,
        ...(a.human_approved !== undefined ? { humanApproved: a.human_approved } : {}),
        ...(a.verifier_verdict ? { verifierVerdict: a.verifier_verdict } : {}),
        requireHumanApproval: ctx.config.ledger.require_human_approval,
      });
      return JSON.stringify(updated, null, 2);
    } finally {
      store.close();
    }
  },
});

export const ledgerTools: Tool[] = [ledgerAddTool, ledgerSearchTool, ledgerVerifyTool];
