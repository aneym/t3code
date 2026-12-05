import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Covers ProjectionStore.listOlderSettledThreads, which otherwise parses every thread payload
// on each page and count. Its WHERE must keep these terms for the planner to use the index.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS aneym_older_settled_threads_idx
    ON orchestration_v2_projection_threads(
      project_id, json_extract(payload_json, '$.settledAt') DESC, thread_id
    )
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(payload_json, '$.settledOverride') = 'settled'
      AND json_extract(payload_json, '$.settledAt') IS NOT NULL
  `;
});
