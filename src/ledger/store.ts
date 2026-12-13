import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { DATA_DIR } from "../constants.js";
import { parseHistoricalDate } from "./dates.js";
import {
  indexSourceLocations,
  normalizeWhitespace,
  sha256Text,
  verifyQuoteInLocation,
} from "./quote.js";
import type {
  CalendarKind,
  ClaimRecord,
  ClaimStatus,
  EntityRecord,
  LinkRecord,
  LocationSpan,
  SourceRecord,
} from "./types.js";

const require = createRequire(import.meta.url);

function loadSqlite(): typeof import("node:sqlite") {
  const origEmit = process.emitWarning.bind(process);
  process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning.message;
    if (msg.includes("SQLite is an experimental feature")) return;
    return origEmit(warning, ...(rest as []));
  };
  try {
    return require("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = origEmit;
  }
}

function normEntityName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function areVariantNames(a: string, b: string): boolean {
  const na = normEntityName(a);
  const nb = normEntityName(b);
  if (!na || !nb || na === nb) return false;
  const ta = na.split(" ");
  const tb = nb.split(" ");
  const lastA = ta[ta.length - 1]!;
  const lastB = tb[tb.length - 1]!;
  if (lastA.length >= 4 && lastA === lastB) return true;
  if (na.length >= 5 && nb.includes(na)) return true;
  if (nb.length >= 5 && na.includes(nb)) return true;
  return false;
}

export class LedgerStore {
  readonly dbPath: string;
  readonly jsonlPath: string;
  private db: DatabaseSyncType;

  constructor(private readonly cwd: string) {
    const dir = join(cwd, DATA_DIR);
    mkdirSync(dir, { recursive: true });
    this.dbPath = join(dir, "ledger.sqlite");
    this.jsonlPath = join(dir, "ledger.jsonl");
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        author TEXT,
        archive_ref TEXT,
        file_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        date_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_spans (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        location TEXT NOT NULL,
        start_offset INTEGER NOT NULL,
        end_offset INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spans_source ON source_spans(source_id);
      CREATE TABLE IF NOT EXISTS claims (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        location TEXT NOT NULL,
        quote TEXT NOT NULL,
        quote_sha256 TEXT NOT NULL,
        statement TEXT NOT NULL,
        date_json TEXT,
        lat REAL,
        lon REAL,
        place TEXT,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'verified', 'disputed')),
        actor TEXT,
        verifier_verdict TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS claim_entities (
        claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        PRIMARY KEY (claim_id, entity_id)
      );
      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        from_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        to_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'verified', 'rejected')),
        reason TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private exportJsonlAtomic(): void {
    const lines: string[] = [];
    for (const s of this.listSources()) lines.push(JSON.stringify({ record_type: "source", ...s }));
    for (const c of this.listClaims()) lines.push(JSON.stringify({ record_type: "claim", ...c }));
    for (const e of this.listEntities())
      lines.push(JSON.stringify({ record_type: "entity", ...e }));
    for (const l of this.listLinks()) lines.push(JSON.stringify({ record_type: "link", ...l }));
    const tmp = `${this.jsonlPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "", "utf8");
    renameSync(tmp, this.jsonlPath);
  }

  addSource(input: {
    id?: string;
    title: string;
    filePath: string;
    author?: string;
    archiveRef?: string;
    date?: string;
    calendar?: CalendarKind;
  }): { source: SourceRecord; spanCount: number } {
    const abs = resolve(this.cwd, input.filePath);
    if (!existsSync(abs)) throw new Error(`Source file not found: ${input.filePath}`);
    const text = readFileSync(abs, "utf8");
    const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM sources").get() as { n: number };
    const id = input.id?.trim() || `src_${countRow.n + 1}`;
    const now = new Date().toISOString();
    const dateObj = input.date
      ? parseHistoricalDate(input.date, input.calendar ?? "unknown")
      : undefined;
    const sha256 = sha256Text(text);

    this.db
      .prepare(
        `INSERT INTO sources (id, title, author, archive_ref, file_path, sha256, date_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.author ?? null,
        input.archiveRef ?? null,
        input.filePath,
        sha256,
        dateObj ? JSON.stringify(dateObj) : null,
        now,
      );

    const spans = indexSourceLocations(id, text);
    const insSpan = this.db.prepare(
      "INSERT INTO source_spans (source_id, location, start_offset, end_offset) VALUES (?, ?, ?, ?)",
    );
    for (const sp of spans) insSpan.run(sp.source_id, sp.location, sp.start_offset, sp.end_offset);

    this.exportJsonlAtomic();
    return {
      source: {
        id,
        title: input.title,
        ...(input.author ? { author: input.author } : {}),
        ...(input.archiveRef ? { archive_ref: input.archiveRef } : {}),
        file_path: input.filePath,
        sha256,
        ...(dateObj ? { date: dateObj } : {}),
        created_at: now,
      },
      spanCount: spans.length,
    };
  }

  getSource(id: string): SourceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as
      Record<string, unknown> | undefined;
    return row ? rowToSource(row) : undefined;
  }

  listSources(): SourceRecord[] {
    const rows = this.db.prepare("SELECT * FROM sources ORDER BY created_at ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map(rowToSource);
  }

  getSourceSpans(sourceId: string): LocationSpan[] {
    return this.db
      .prepare(
        "SELECT source_id, location, start_offset, end_offset FROM source_spans WHERE source_id = ?",
      )
      .all(sourceId) as unknown as LocationSpan[];
  }

  addClaim(input: {
    sourceId: string;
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
  }): { claim: ClaimRecord; proposedLinks: LinkRecord[] } {
    const src = this.getSource(input.sourceId);
    if (!src) throw new Error(`Unknown source_id "${input.sourceId}"`);
    const abs = resolve(this.cwd, src.file_path);
    if (!existsSync(abs)) throw new Error(`Source file missing on disk: ${src.file_path}`);
    const text = readFileSync(abs, "utf8");
    const spans = this.getSourceSpans(src.id);
    const check = verifyQuoteInLocation(text, spans, input.location, input.quote);
    if (!check.ok) throw new Error(check.reason ?? "Quote verification failed");

    const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM claims").get() as { n: number };
    const id = `clm_${countRow.n + 1}`;
    const now = new Date().toISOString();
    const normQuote = normalizeWhitespace(input.quote);
    const quoteSha = sha256Text(normQuote);
    const dateObj = input.date
      ? parseHistoricalDate(input.date, input.calendar ?? "unknown")
      : undefined;

    this.db
      .prepare(
        `INSERT INTO claims
         (id, source_id, location, quote, quote_sha256, statement, date_json, lat, lon, place, status, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
      )
      .run(
        id,
        src.id,
        input.location,
        normQuote,
        quoteSha,
        input.statement,
        dateObj ? JSON.stringify(dateObj) : null,
        input.lat ?? null,
        input.lon ?? null,
        input.place ?? null,
        input.notes ?? null,
        now,
        now,
      );

    const proposedLinks: LinkRecord[] = [];
    for (const ent of input.entities ?? []) {
      const name = ent.name.trim();
      if (!name) continue;
      let existing = this.db.prepare("SELECT * FROM entities WHERE name = ?").get(name) as
        EntityRecord | undefined;
      if (!existing) {
        const ec = this.db.prepare("SELECT COUNT(*) AS n FROM entities").get() as { n: number };
        const entId = `ent_${ec.n + 1}`;
        const kind = ent.kind ?? "unknown";
        this.db
          .prepare("INSERT INTO entities (id, name, kind) VALUES (?, ?, ?)")
          .run(entId, name, kind);
        existing = { id: entId, name, kind };

        for (const other of this.listEntities()) {
          if (other.id === existing.id) continue;
          if (areVariantNames(existing.name, other.name)) {
            const lc = this.db.prepare("SELECT COUNT(*) AS n FROM links").get() as { n: number };
            const link: LinkRecord = {
              id: `lnk_${lc.n + 1}`,
              from_entity_id: existing.id,
              to_entity_id: other.id,
              relation: "same_as",
              status: "proposed",
              reason: `Possible name variant between "${existing.name}" and "${other.name}"`,
            };
            this.db
              .prepare(
                "INSERT INTO links (id, from_entity_id, to_entity_id, relation, status, reason) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .run(
                link.id,
                link.from_entity_id,
                link.to_entity_id,
                link.relation,
                link.status,
                link.reason ?? null,
              );
            proposedLinks.push(link);
          }
        }
      }
      this.db
        .prepare("INSERT OR IGNORE INTO claim_entities (claim_id, entity_id) VALUES (?, ?)")
        .run(id, existing.id);
    }

    this.exportJsonlAtomic();
    return { claim: this.getClaim(id)!, proposedLinks };
  }

  getClaim(id: string): ClaimRecord | undefined {
    const row = this.db.prepare("SELECT * FROM claims WHERE id = ?").get(id) as
      Record<string, unknown> | undefined;
    return row ? rowToClaim(row) : undefined;
  }

  listClaims(status?: ClaimStatus): ClaimRecord[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM claims WHERE status = ? ORDER BY created_at ASC")
            .all(status)
        : this.db.prepare("SELECT * FROM claims ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map(rowToClaim);
  }

  searchClaims(query: string, status?: ClaimStatus): ClaimRecord[] {
    const q = `%${query.trim()}%`;
    const rows = (
      status
        ? this.db
            .prepare(
              "SELECT * FROM claims WHERE status = ? AND (statement LIKE ? OR quote LIKE ? OR place LIKE ?) ORDER BY created_at ASC",
            )
            .all(status, q, q, q)
        : this.db
            .prepare(
              "SELECT * FROM claims WHERE statement LIKE ? OR quote LIKE ? OR place LIKE ? ORDER BY created_at ASC",
            )
            .all(q, q, q)
    ) as Array<Record<string, unknown>>;
    return rows.map(rowToClaim);
  }

  verifyClaim(input: {
    claimId: string;
    status: ClaimStatus;
    actor?: string;
    humanApproved?: boolean;
    verifierVerdict?: string;
    requireHumanApproval?: boolean;
  }): ClaimRecord {
    const existing = this.getClaim(input.claimId);
    if (!existing) throw new Error(`Unknown claim "${input.claimId}"`);
    const needHuman = input.requireHumanApproval ?? true;
    if (input.status === "verified" && needHuman) {
      if (!input.humanApproved || !input.actor?.trim()) {
        throw new Error(
          'Transition to "verified" requires human_approved=true and a non-empty actor.',
        );
      }
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE claims SET status = ?, actor = ?, verifier_verdict = COALESCE(?, verifier_verdict), updated_at = ? WHERE id = ?",
      )
      .run(
        input.status,
        input.actor ?? existing.actor ?? null,
        input.verifierVerdict ?? null,
        now,
        input.claimId,
      );
    this.exportJsonlAtomic();
    return this.getClaim(input.claimId)!;
  }

  listEntities(): EntityRecord[] {
    return this.db
      .prepare("SELECT * FROM entities ORDER BY id ASC")
      .all() as unknown as EntityRecord[];
  }

  listLinks(): LinkRecord[] {
    return this.db.prepare("SELECT * FROM links ORDER BY id ASC").all() as unknown as LinkRecord[];
  }
}

const optStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;
const reqStr = (v: unknown): string => (typeof v === "string" ? v : "");

function rowToSource(r: Record<string, unknown>): SourceRecord {
  const author = optStr(r.author);
  const archiveRef = optStr(r.archive_ref);
  const dateJson = optStr(r.date_json);
  return {
    id: reqStr(r.id),
    title: reqStr(r.title),
    ...(author ? { author } : {}),
    ...(archiveRef ? { archive_ref: archiveRef } : {}),
    file_path: reqStr(r.file_path),
    sha256: reqStr(r.sha256),
    ...(dateJson ? { date: JSON.parse(dateJson) as SourceRecord["date"] } : {}),
    created_at: reqStr(r.created_at),
  };
}

function rowToClaim(r: Record<string, unknown>): ClaimRecord {
  const dateJson = optStr(r.date_json);
  const place = optStr(r.place);
  const actor = optStr(r.actor);
  const verdict = optStr(r.verifier_verdict);
  const notes = optStr(r.notes);
  return {
    id: reqStr(r.id),
    source_id: reqStr(r.source_id),
    location: reqStr(r.location),
    quote: reqStr(r.quote),
    quote_sha256: reqStr(r.quote_sha256),
    statement: reqStr(r.statement),
    ...(dateJson ? { date: JSON.parse(dateJson) as ClaimRecord["date"] } : {}),
    ...(typeof r.lat === "number" ? { lat: r.lat } : {}),
    ...(typeof r.lon === "number" ? { lon: r.lon } : {}),
    ...(place ? { place } : {}),
    status: reqStr(r.status) as ClaimStatus,
    ...(actor ? { actor } : {}),
    ...(verdict ? { verifier_verdict: verdict } : {}),
    ...(notes ? { notes } : {}),
    created_at: reqStr(r.created_at),
    updated_at: reqStr(r.updated_at),
  };
}
