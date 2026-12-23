import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE html_artifacts (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, id)
    )
  `;
});
