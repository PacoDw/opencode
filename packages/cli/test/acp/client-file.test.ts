import { describe, expect, test } from "bun:test"
import path from "node:path"
import { RequestError } from "@agentclientprotocol/sdk"
import { tmpdir } from "../fixture/tmpdir"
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

  test("holds the reply while a client that changed the text on save settles", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "lib.rs")
    const written: number[] = []
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      clientFileSettle: "300 millis",
      // An editor that formats on save, as Devin does with rust-analyzer.
      writeTextFile: async (request) => {
        await Bun.write(request.path, "fn a() -> u32 {\n    1\n}\n")
        written.push(Date.now())
        return {}
      },
    })

    acp.server.send(
      clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "fn a() -> u32 {   1 }\n" }),
    )
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(Date.now() - written[0]!).toBeGreaterThanOrEqual(300)
    expect(acp.server.clientFiles.replies).toEqual([{ sessionID: acp.sessionId, requestID: "cfw_1" }])
  })

  test.each([
    { name: "saved the text it was sent", saves: true },
    { name: "left nothing to read on disk", saves: false },
  ])("replies at once when the client $name", async (row) => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "lib.rs")
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      clientFileSettle: "1 hour",
      writeTextFile: async (request) => {
        if (row.saves) await Bun.write(request.path, request.content)
        return {}
      },
    })

    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "fn a() {}\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.server.clientFiles.replies).toEqual([{ sessionID: acp.sessionId, requestID: "cfw_1" }])
  })

  test("reports a failed write without waiting to settle", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "lib.rs")
    await Bun.write(target, "on disk\n")
    await using acp = await startSession({
      capabilities: { writeTextFile: true },
      clientFileSettle: "1 hour",
      writeTextFile: () => {
        throw RequestError.internalError(undefined, "the file changed on disk since it was opened")
      },
    })

    acp.server.send(clientFileWriteRequested(acp.sessionId, "cfw_1", { path: target, content: "different\n" }))
    await acp.until(() => acp.server.clientFiles.replies.length > 0, "client file reply")

    expect(acp.server.clientFiles.replies).toEqual([
      { sessionID: acp.sessionId, requestID: "cfw_1", error: expect.stringContaining("changed on disk") },
    ])
  })

  test("detaches a session when the client closes it", async () => {
    await using acp = await startSession({ capabilities: { writeTextFile: true } })

    await acp.request("session/close", { sessionId: acp.sessionId })

    expect(acp.server.clientFiles.detached).toEqual([acp.sessionId])
  })
})
