import { describe, expect, test } from "bun:test"
import path from "node:path"
import { RequestError } from "@agentclientprotocol/sdk"
import { clientFileWriteRequested, makeSession, startSession, startWire } from "./wire-fixture"

const workspace = path.resolve("/workspace")
const shared = path.resolve("/shared/lib")
const extra = path.resolve("/extra")

describe("acp client file writes over the wire", () => {
  test("attaches a session's directories only when the client can write files", async () => {
    await using writer = await startWire()
    await writer.initialize({ writeTextFile: true })
    const created = await writer.request("session/new", {
      cwd: workspace,
      additionalDirectories: [shared],
      mcpServers: [],
    })

    expect(writer.server.clientFiles.attached).toEqual([{ sessionID: created.sessionId, roots: [workspace, shared] }])

    await using reader = await startWire()
    await reader.initialize()
    await reader.newSession(workspace)

    expect(reader.server.clientFiles.attached).toEqual([])
  })

  test("re-attaches with the directories a resume requests, not the ones stored before", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", {
      ...makeSession("ses_saved", { cwd: workspace }),
      metadata: { "opencode.acp.additionalDirectories": [shared] },
    })
    await acp.initialize({ writeTextFile: true })

    await acp.request("session/resume", { sessionId: "ses_saved", cwd: workspace, additionalDirectories: [extra] })

    expect(acp.server.clientFiles.attached).toEqual([{ sessionID: "ses_saved", roots: [workspace, extra] }])
  })

  test("writes each requested file through the client and replies", async () => {
    await using acp = await startSession({ capabilities: { writeTextFile: true } })
    const target = path.join(workspace, "src", "index.ts")

    acp.server.send(clientFileWriteRequested("ses_other", "cfw_other", { path: target, content: "ignored" }))
    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "after\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.fileWrites).toMatchObject([{ sessionId: acp.sessionId, path: target, content: "after\n" }])
    expect(acp.fileCalls).toEqual(["fs/write_text_file"])
    expect(acp.server.clientFiles.replies).toEqual([{ sessionID: acp.sessionId, requestID: "cfw_1" }])
  })

  test("reads the file through a client that can read before writing it", async () => {
    await using acp = await startSession({ capabilities: { readTextFile: true, writeTextFile: true } })
    const target = path.join(workspace, "src", "index.ts")

    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "after\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.fileCalls).toEqual(["fs/read_text_file", "fs/write_text_file"])
    expect(acp.fileReads).toEqual([{ sessionId: acp.sessionId, path: target, limit: 1 }])
    expect(acp.fileWrites).toMatchObject([{ sessionId: acp.sessionId, path: target, content: "after\n" }])
    expect(acp.server.clientFiles.replies).toEqual([{ sessionID: acp.sessionId, requestID: "cfw_1" }])
  })

  test("writes a new file without reading it first, even through a client that can read", async () => {
    await using acp = await startSession({
      capabilities: { readTextFile: true, writeTextFile: true },
      readTextFile: () => {
        throw RequestError.resourceNotFound("/workspace/created.ts")
      },
    })
    const target = path.join(workspace, "created.ts")

    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_new", { path: target, content: "created\n", existed: false }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.fileCalls).toEqual(["fs/write_text_file"])
    expect(acp.fileWrites).toMatchObject([{ sessionId: acp.sessionId, path: target, content: "created\n" }])
    expect(acp.server.clientFiles.replies).toEqual([{ sessionID: acp.sessionId, requestID: "cfw_new" }])
  })

  test("reports a failed read to the server without writing", async () => {
    await using acp = await startSession({
      capabilities: { readTextFile: true, writeTextFile: true },
      readTextFile: () => {
        throw RequestError.resourceNotFound("/workspace/a.ts")
      },
    })

    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_unread", { path: path.join(workspace, "a.ts"), content: "x" }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.fileWrites).toEqual([])
    expect(acp.server.clientFiles.replies).toEqual([
      { sessionID: acp.sessionId, requestID: "cfw_unread", error: expect.stringContaining("Resource not found") },
    ])
  })

  test("reports the client's failure to the server", async () => {
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      writeTextFile: () => {
        throw RequestError.invalidParams({ path: "/elsewhere" }, "invalid path")
      },
    })

    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_rejected", { path: path.join(workspace, "a.ts"), content: "x" }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.server.clientFiles.replies).toEqual([
      { sessionID: acp.sessionId, requestID: "cfw_rejected", error: expect.stringContaining("invalid path") },
    ])
  })

  test("spaces a write from the previous write to the same file", async () => {
    const target = path.join(workspace, "lib.rs")
    const calls: number[] = []
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      clientFileGap: "300 millis",
      writeTextFile: () => {
        calls.push(Date.now())
        return {}
      },
    })

    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "fn a() {   1 }\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length === 1, "first reply")
    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_2", { path: target, content: "fn a() { 2 }\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length === 2, "second reply")

    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(300)
    expect(acp.server.clientFiles.replies).toEqual([
      { sessionID: acp.sessionId, requestID: "cfw_1" },
      { sessionID: acp.sessionId, requestID: "cfw_2" },
    ])
  })

  test("spaces a write from a failed write to the same file", async () => {
    const target = path.join(workspace, "lib.rs")
    const calls: number[] = []
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      clientFileGap: "300 millis",
      writeTextFile: () => {
        calls.push(Date.now())
        if (calls.length === 1) throw RequestError.internalError(undefined, "the file changed on disk")
        return {}
      },
    })

    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "one\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length === 1, "first reply")
    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_2", { path: target, content: "two\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length === 2, "second reply")

    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(300)
  })

  test("writes the first write of a file and writes to other files at once", async () => {
    await using acp = await startSession({ capabilities: { writeTextFile: true }, clientFileGap: "1 hour" })

    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_a", { path: path.join(workspace, "a.rs"), content: "a\n" }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length === 1, "first reply")
    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_b", { path: path.join(workspace, "b.rs"), content: "b\n" }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length === 2, "second reply")

    expect(acp.server.clientFiles.replies).toEqual([
      { sessionID: acp.sessionId, requestID: "cfw_a" },
      { sessionID: acp.sessionId, requestID: "cfw_b" },
    ])
  })
  test("detaches a session when the client closes it", async () => {
    await using acp = await startSession({ capabilities: { writeTextFile: true } })

    await acp.request("session/close", { sessionId: acp.sessionId })

    expect(acp.server.clientFiles.detached).toEqual([acp.sessionId])
  })
})
