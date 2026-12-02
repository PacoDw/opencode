import { ClientFile } from "@opencode/core/client-file"
import { Session } from "@opencode/core/session"
import { ClientFileRequestNotFoundError } from "@opencode/protocol/errors"
import type { AbsolutePath } from "@opencode/schema/schema"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"
import { missingSession } from "./session-error"

function missingRequest(requestID: ClientFile.ID) {
  return new ClientFileRequestNotFoundError({ requestID, message: `Client file request not found: ${requestID}` })
}

/** `clientFile.*` in the `server.experimental` group. */
export const makeClientFile = Effect.gen(function* () {
  const clientFile = yield* ClientFile.Service
  const sessions = yield* Session.Service

  return {
    attach: Effect.fn("ClientFileHandler.attach")(function* (
      sessionID: Session.ID,
      roots: ReadonlyArray<AbsolutePath>,
    ) {
      yield* sessions.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
      yield* clientFile.attach({ sessionID, roots })
      return HttpApiSchema.NoContent.make()
    }),
    detach: Effect.fn("ClientFileHandler.detach")(function* (sessionID: Session.ID) {
      yield* clientFile.detach(sessionID)
      return HttpApiSchema.NoContent.make()
    }),
    reply: Effect.fn("ClientFileHandler.reply")(function* (
      sessionID: Session.ID,
      requestID: ClientFile.ID,
      error: string | undefined,
    ) {
      const request = yield* clientFile.get(requestID)
      if (request?.sessionID !== sessionID) return yield* missingRequest(requestID)
      yield* clientFile
        .reply({ requestID, error })
        .pipe(Effect.catchTag("ClientFile.NotFoundError", () => missingRequest(requestID)))
      return HttpApiSchema.NoContent.make()
    }),
  }
})
