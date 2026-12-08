import { RequestError } from "@agentclientprotocol/sdk"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Session } from "@opencode/schema/session"
import { Cause, Clock, Context, Deferred, Duration, Effect, Ref, type Scope, Stream } from "effect"
import type { Capabilities } from "./capabilities"
import { ACPClient } from "./client"
import type { ACPConnection } from "./connection"
import type { ACPError } from "./error"

type WriteRequest = Extract<OpenCodeEvent, { type: "client-file.write.requested" }>["data"]

/**
 * How long a write waits after the previous write to the same file. Devin formats a file just after it reports the
 * save, and fails a save of the same file that arrives in the next moment as changed on disk, leaving that edit
 * unsaved in its buffer.
 */
export const SameFileGap = Context.Reference<Duration.Input>("@opencode/cli/acp/ClientFile/SameFileGap", {
  defaultValue: () => "500 millis",
})

export interface Interface {
  /**
   * Routes the session's text writes under `roots`, and its subagents' writes, through the client's
   * `fs/write_text_file` until the current scope closes, so the edits enter the client's review. A client
   * without that capability keeps local writes, and nothing changes.
   */
  readonly attach: (
    sessionID: Session.ID,
    roots: ReadonlyArray<string>,
  ) => Effect.Effect<void, ACPError.Error, Scope.Scope>
}

export const make = Effect.fnUntraced(function* (input: {
  readonly client: OpenCodeClient
  readonly connection: ACPConnection.Interface
  readonly capabilities: Ref.Ref<Capabilities>
}) {
  const scope = yield* Effect.scope
  const gap = Duration.toMillis(yield* SameFileGap)
  const attached = new Set<string>()
  // When each file's last write ended. The core writes a file once at a time, so one entry per path is enough.
  const written = new Map<string, number>()

  const spaced = Effect.fnUntraced(function* (path: string) {
    const last = written.get(path)
    if (last === undefined) return
    const wait = last + gap - (yield* Clock.currentTimeMillis)
    if (wait > 0) yield* Effect.sleep(Duration.millis(wait))
  })

  const write = (request: WriteRequest) =>
    spaced(request.path).pipe(
      Effect.andThen(Ref.get(input.capabilities)),
      // Zed diffs a write against its snapshot from the last read of the file, not the current buffer, so refresh it
      // first. A new file has no snapshot to go stale, and editors fail a read of a file that does not exist yet.
      Effect.flatMap((capabilities) =>
        capabilities.readTextFile && request.existed
          ? input.connection.readTextFile({ sessionId: request.sessionID, path: request.path, limit: 1 })
          : Effect.void,
      ),
      Effect.andThen(
        input.connection.writeTextFile({ sessionId: request.sessionID, path: request.path, content: request.content }),
      ),
      Effect.as(undefined),
      Effect.ensuring(Clock.currentTimeMillis.pipe(Effect.map((now) => written.set(request.path, now)))),
      // Any failure, a lost connection included, must reach the tool; an unanswered write never ends.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(reason(cause)),
      ),
      Effect.flatMap((error) =>
        input.client.experimental.clientFile.reply({ sessionID: request.sessionID, requestID: request.id, error }),
      ),
      // The tool stopped waiting: it was interrupted, or the session detached.
      Effect.catchTag("ClientFileRequestNotFoundError", () => Effect.void),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP client file reply failed", cause),
      ),
    )

  // Started by the first attach, so a client that cannot write files keeps a single event stream.
  const listen = yield* Effect.cached(
    Effect.gen(function* () {
      const connected = yield* Deferred.make<void>()
      yield* input.client.event.subscribe().pipe(
        Stream.tap((event) =>
          event.type === "server.connected" ? Deferred.succeed(connected, undefined) : Effect.void,
        ),
        Stream.filter(
          (event): event is Extract<OpenCodeEvent, { type: "client-file.write.requested" }> =>
            event.type === "client-file.write.requested" && attached.has(event.data.sessionID),
        ),
        // A write the client is still showing must not hold up writes to other files.
        Stream.runForEach((event) => write(event.data).pipe(Effect.forkIn(scope), Effect.asVoid)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("ACP client file event stream failed", cause),
        ),
        Effect.ensuring(Deferred.succeed(connected, undefined)),
        Effect.forkIn(scope),
      )
      // Attaching only after the stream is live means no write request can be missed.
      yield* Deferred.await(connected)
    }),
  )

  const detach = (sessionID: Session.ID) =>
    Effect.sync(() => attached.delete(sessionID)).pipe(
      Effect.andThen(input.client.experimental.clientFile.detach({ sessionID })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("ACP client file detach failed", cause),
      ),
    )

  return {
    attach: Effect.fnUntraced(function* (sessionID, roots) {
      if (!(yield* Ref.get(input.capabilities)).writeTextFile) return
      yield* listen
      attached.add(sessionID)
      yield* input.client.experimental.clientFile
        .attach({ sessionID, roots: roots.map((root) => AbsolutePath.make(root)) })
        .pipe(
          Effect.catch(ACPClient.classify),
          Effect.onError(() => Effect.sync(() => attached.delete(sessionID))),
        )
      yield* Effect.addFinalizer(() => detach(sessionID))
    }),
  } satisfies Interface
})

// The client's own message reaches the model, which can then decide how to continue.
function reason(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  if (!(error instanceof Error)) return String(error)
  if (!(error instanceof RequestError) || error.data === undefined) return error.message
  return `${error.message} (${typeof error.data === "string" ? error.data : JSON.stringify(error.data)})`
}

export * as ACPClientFile from "./client-file"
