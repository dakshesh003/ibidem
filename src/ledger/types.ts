export type CalendarKind = "Julian" | "Gregorian" | "unknown";
export type CertaintyKind =
  "exact" | "circa" | "before" | "after" | "range" | "century" | "unknown";

export interface HistoricalDate {
  start?: string;
  end?: string;
  calendar: CalendarKind;
  certainty: CertaintyKind;
  original_text: string;
}

export type ClaimStatus = "proposed" | "verified" | "disputed";

export interface SourceRecord {
  id: string;
  title: string;
  author?: string;
  archive_ref?: string;
  file_path: string;
  sha256: string;
  date?: HistoricalDate;
  created_at: string;
}

export interface LocationSpan {
  source_id: string;
  location: string;
  start_offset: number;
  end_offset: number;
}

export interface ClaimRecord {
  id: string;
  source_id: string;
  location: string;
  quote: string;
  quote_sha256: string;
  statement: string;
  date?: HistoricalDate;
  lat?: number;
  lon?: number;
  place?: string;
  status: ClaimStatus;
  actor?: string;
  verifier_verdict?: string;
  notes?: string;
  created_at: string;
  updated_at: string;
}

export interface EntityRecord {
  id: string;
  name: string;
  kind: string;
}

export interface LinkRecord {
  id: string;
  from_entity_id: string;
  to_entity_id: string;
  relation: string;
  status: "proposed" | "verified" | "rejected";
  reason?: string;
}
