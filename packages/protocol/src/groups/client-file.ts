import { ClientFile } from "@opencode/schema/client-file"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { ClientFileRequestNotFoundError, SessionNotFoundError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.clientFile.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const ClientFileEndpoints = [
  HttpApiEndpoint.put("clientFile.attach", "/api/experimental/client-file/:sessionID", {
    params: { sessionID: Session.ID },
    payload: Schema.Struct({ roots: Schema.Array(AbsolutePath) }),
    success: HttpApiSchema.NoContent,
    error: SessionNotFoundError,
  }).annotateMerge(
    annotations(
      "attach",
      "Attach a file-writing client",
      "Route the session's text file writes under the given roots, including its subagents' writes, through `client-file.write.requested` events instead of the local filesystem. Needs the `client_file_writes` flag; without it, writes stay local.",
    ),
  ),
  HttpApiEndpoint.delete("clientFile.detach", "/api/experimental/client-file/:sessionID", {
    params: { sessionID: Session.ID },
    success: HttpApiSchema.NoContent,
  }).annotateMerge(
    annotations(
      "detach",
      "Detach a file-writing client",
      "Stop routing the session's writes through the client and fail its pending write requests.",
    ),
  ),
  HttpApiEndpoint.post("clientFile.reply", "/api/experimental/client-file/:sessionID/:requestID/reply", {
    params: { sessionID: Session.ID, requestID: ClientFile.ID },
    payload: Schema.Struct({ error: Schema.String.pipe(Schema.optional) }),
    success: HttpApiSchema.NoContent,
    error: ClientFileRequestNotFoundError,
  }).annotateMerge(
    annotations("reply", "Reply to a client file write request", "Report that the client wrote the file, or why it could not."),
  ),
] as const
