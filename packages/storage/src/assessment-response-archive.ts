/** 工作区内的完整综合回包。临时断点释放不删除；来源/授权删除沿原缓存清理入口清除。 */
export const ASSESSMENT_RESPONSE_ARCHIVES_SQL = `CREATE TABLE IF NOT EXISTS assessment_response_archives (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES job_attempts(id) ON DELETE CASCADE,
  consent_id TEXT NOT NULL REFERENCES consents(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  transmission_id TEXT REFERENCES ai_transmissions(id) ON DELETE CASCADE,
  stage TEXT NOT NULL, input_signature TEXT NOT NULL, request_signature TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, output_schema_json TEXT NOT NULL,
  thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  raw_output TEXT NOT NULL, raw_output_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(job_id,request_signature,thread_id,turn_id)
) STRICT;`;

export interface CompletedAssessmentResponse {
  threadId: string;
  turnId: string;
  rawOutput: string;
}
