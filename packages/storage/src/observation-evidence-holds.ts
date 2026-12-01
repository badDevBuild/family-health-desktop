import type { ObservationCandidate } from '@contracts';

export const OBSERVATION_EVIDENCE_HOLDS_SQL = `
  CREATE TABLE IF NOT EXISTS observation_evidence_holds (
    observation_id TEXT NOT NULL,
    observation_revision INTEGER NOT NULL,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    source_span_id TEXT NOT NULL,
    original_sha256 TEXT NOT NULL,
    physical_page INTEGER NOT NULL CHECK(physical_page >= 1),
    proof_sha256 TEXT NOT NULL,
    held_at TEXT NOT NULL,
    FOREIGN KEY(observation_id, observation_revision) REFERENCES observation_revisions(observation_id, revision) ON DELETE CASCADE,
    PRIMARY KEY(observation_id, observation_revision)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS active_observations AS
    SELECT o.* FROM observations o
    WHERE NOT EXISTS (
      SELECT 1 FROM observation_evidence_holds h
      WHERE h.observation_id=o.id AND h.observation_revision=o.current_revision
    );
  CREATE TABLE IF NOT EXISTS observation_page_evidence_checks (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    physical_page INTEGER NOT NULL CHECK(physical_page >= 1),
    input_signature TEXT NOT NULL,
    PRIMARY KEY(document_id, physical_page)
  ) STRICT;
`;

export interface ObservationPageEvidenceCandidate {
  observationId: string;
  observationRevision: number;
  personId: string;
  documentId: string;
  sourceObjectId: string;
  originalSha256: string;
  page: number;
  sourceSpanId: string;
  revisionSignature: string;
  originalName: string;
  value: ObservationCandidate['value'];
  unitRaw: string | null;
  findingQuotes: string[];
}

export type ObservationPageEvidenceContradiction = Pick<ObservationPageEvidenceCandidate,
  'observationId' | 'observationRevision' | 'personId' | 'documentId' | 'sourceObjectId'
  | 'originalSha256' | 'page' | 'sourceSpanId' | 'revisionSignature'> & {
  proofSha256: string;
};

export interface ObservationEvidenceHold {
  observationId: string;
  observationRevision: number;
  documentId: string;
  sourceSpanId: string;
  originalSha256: string;
  physicalPage: number;
  proofSha256: string;
  heldAt: string;
}

export interface ObservationPageEvidenceCheck {
  documentId: string;
  page: number;
  inputSignature: string;
}

export const OBSERVATION_EVIDENCE_HOLD_EVENT = 'observation.page_evidence_held';
export const OBSERVATION_EVIDENCE_HOLD_REASON = 'direct_original_page_evidence_conflict';
