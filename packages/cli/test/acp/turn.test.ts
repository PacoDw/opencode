import { describe, expect, test } from "bun:test"
import type { SessionNotification } from "@agentclientprotocol/sdk"
import { ACPElicitation } from "../../src/acp/elicitation"
import {
  backgroundJob,
  backgroundShell,
  childCreated,
  delivered,
  durableEvent,
  ephemeralEvent,
  interrupted,
  jobNotice,
  permissionAsked,
  shellNotice,
  startSession,
  succeeded,
  textDelta,
  toolCalled,
  toolStarted,
  toolSucceeded,
  turn,
  type Wire,
} from "./wire-fixture"

const grandchild = {
  "opencode/child-session": { id: "ses_grandchild", parentID: "ses_child", depth: 2, title: "Deeper" },
}

describe("acp turn events over the wire", () => {
  test.each([
    {
      childSessionUpdates: false,
      late: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "ses_background:perm_background",
          status: "pending",
          title: "Research: /workspace/notes.md",
        },
        { sessionUpdate: "tool_call_update", toolCallId: "ses_background:perm_background", status: "completed" },
      ],
      parent: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "ses_grandchild:call_read",
          title: "Deeper: read",
          _meta: grandchild,
        },
        { sessionUpdate: "tool_call_update", toolCallId: "ses_grandchild:call_read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "ses_grandchild:call_read", status: "completed" },
      ],
      child: [],
    },
    {
      childSessionUpdates: true,
      late: [],
      parent: [],
      child: [
        { childSessionId: "ses_child", depth: 1, type: "status", status: "created" },
        { childSessionId: "ses_child", type: "status", status: "running" },
        {
          childSessionId: "ses_grandchild",
          parentSessionId: "ses_child",
          depth: 2,
          title: "Deeper",
          status: "created",
        },
        {
          childSessionId: "ses_grandchild",
          update: { sessionUpdate: "tool_call", toolCallId: "ses_grandchild:call_read" },
        },
        { childSessionId: "ses_grandchild", update: { sessionUpdate: "tool_call_update", status: "in_progress" } },
        { childSessionId: "ses_grandchild", update: { sessionUpdate: "tool_call_update", status: "completed" } },
        { childSessionId: "ses_grandchild", type: "status", status: "completed" },
        { childSessionId: "ses_background", type: "status", status: "created" },
        { childSessionId: "ses_child", type: "status", status: "completed" },
        { childSessionId: "ses_background", type: "status", status: "running" },
        { childSessionId: "ses_background", type: "update", update: { sessionUpdate: "agent_message_chunk" } },
        { childSessionId: "ses_background", type: "status", status: "completed" },
      ],
    },
  ])(
    "shows nested and background child work and routes its permissions (child capability: $childSessionUpdates)",
    async (row) => {
      await using acp = await startSession({
        capabilities: { childSessionUpdates: row.childSessionUpdates },
        onPrompt: ({ sessionID, id }) =>
          acp.server.prompts.length > 1
            ? turn(sessionID, id)
            : turn(
                sessionID,
                id,
                childCreated("ses_child", sessionID, "Explore code"),
                durableEvent("session.execution.started", { sessionID: "ses_child" }),
                childCreated("ses_grandchild", "ses_child", "Deeper"),
                toolStarted("ses_grandchild", "call_read", "read"),
                toolCalled("ses_grandchild", "call_read", { path: "/workspace/src/index.ts" }),
                permissionAsked("ses_grandchild", "perm_child", {
                  action: "read",
                  source: { type: "tool", messageID: "msg_child", id: "call_read" },
                }),
                toolSucceeded("ses_grandchild", "call_read", {}, "source"),
                succeeded("ses_grandchild"),
                childCreated("ses_background", sessionID, "Research"),
                succeeded("ses_child"),
              ),
        permission: () => ({ outcome: { outcome: "selected", optionId: "once" } }),
      })

      expect((await acp.prompt(acp.sessionId, "hello")).stopReason).toBe("end_turn")
      const responded = turnUpdates(acp.updates).length
      acp.server.send(
        durableEvent("session.execution.started", { sessionID: "ses_background" }),
        permissionAsked("ses_background", "perm_background", {
          action: "read",
          metadata: { path: "/workspace/notes.md" },
        }),
        textDelta("ses_background", "msg_background", "late"),
        succeeded("ses_background"),
        permissionAsked("ses_background", "perm_after_end", { action: "read" }),
      )
      await acp.until(() => acp.server.replies.length === 2, "child permission replies")
      await acp.until(() => turnUpdates(acp.updates).length - responded === row.late.length, "late updates")
      // A background child's ask has no call on screen without the child extension, so the parent shows one.
      expect(
        turnUpdates(acp.updates)
          .slice(responded)
          .map((item) => item.update),
      ).toMatchObject(row.late)
      expect((await acp.prompt(acp.sessionId, "again")).stopReason).toBe("end_turn")

      expect(turnUpdates(acp.updates).map((item) => item.update)).toMatchObject([...row.parent, ...row.late])
      expect(acp.childUpdates).toMatchObject(row.child)
      expect(acp.permissions).toMatchObject([
        {
          sessionId: acp.sessionId,
          toolCall: {
            toolCallId: "ses_grandchild:call_read",
            title: "Deeper: /workspace/src/index.ts",
            _meta: grandchild,
          },
        },
        {
          sessionId: acp.sessionId,
          toolCall: {
            toolCallId: "ses_background:perm_background",
            title: "Research: /workspace/notes.md",
            _meta: {
              "opencode/child-session": { id: "ses_background", parentID: acp.sessionId, depth: 1, title: "Research" },
            },
          },
        },
      ])
      expect(acp.server.replies).toEqual([
        { sessionID: "ses_grandchild", requestID: "perm_child", decision: "once" },
        { sessionID: "ses_background", requestID: "perm_background", decision: "once" },
      ])
    },
  )

  test("streams resumed parent turns after background children report across prompts", async () => {
    await using acp = await startSession({
      permission: () => ({ outcome: { outcome: "selected", optionId: "once" } }),
      onPrompt: ({ sessionID, id, text }) => {
        if (text === "launch")
          return turn(
            sessionID,
            id,
            childCreated("ses_first", sessionID, "First"),
            childCreated("ses_second", sessionID, "Second"),
          )
        if (text === "followup")
          return turn(sessionID, id, durableEvent("session.execution.started", { sessionID: "ses_first" }))
        return turn(
          sessionID,
          id,
          textDelta("ses_second", "msg_child_2", "older child during chat"),
          textDelta(sessionID, "msg_chat", "chat reply"),
        )
      },
    })
    const sessionID = acp.sessionId

    expect((await acp.prompt(sessionID, "launch")).stopReason).toBe("end_turn")
    acp.server.send(
      textDelta("ses_first", "msg_child", "child only"),
      succeeded("ses_first"),
      ...turn(sessionID, "msg_report_1", textDelta(sessionID, "msg_reaction_1", "first reaction")),
      textDelta(sessionID, "msg_stale", "stale"),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("first reaction"))

    expect((await acp.prompt(sessionID, "chat")).stopReason).toBe("end_turn")
    acp.server.send(
      permissionAsked("ses_second", "perm_second", { action: "read" }),
      succeeded("ses_second"),
      ...turn(sessionID, "msg_report_2", textDelta(sessionID, "msg_reaction_2", "second reaction")),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("second reaction"))
    await acp.until(() => acp.server.replies.length === 1, "second child permission reply")

    expect((await acp.prompt(sessionID, "followup")).stopReason).toBe("end_turn")
    acp.server.send(
      succeeded("ses_first"),
      ...turn(sessionID, "msg_report_3", textDelta(sessionID, "msg_reaction_3", "followup reaction")),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("followup reaction"))

    expect(acp.server.replies).toEqual([{ sessionID: "ses_second", requestID: "perm_second", decision: "once" }])
    expect(
      turnUpdates(acp.updates)
        .map(({ update }) => update)
        .filter((update) => update.sessionUpdate === "agent_message_chunk"),
    ).toMatchObject([
      { messageId: "msg_reaction_1", content: { text: "first reaction" } },
      { messageId: "msg_chat", content: { text: "chat reply" } },
      { messageId: "msg_reaction_2", content: { text: "second reaction" } },
      { messageId: "msg_reaction_3", content: { text: "followup reaction" } },
    ])
  })

  test("streams resumed turns after background shells finish", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        turn(
          sessionID,
          id,
          ...backgroundShell(sessionID, `sh_${text}`),
          // The second shell finishes as its turn ends: the notice is queued in it but wakes the session afterwards.
          ...(text === "second" ? [shellNotice(sessionID, "msg_notice_second", "sh_second")] : []),
        ),
    })
    const sessionID = acp.sessionId

    expect((await acp.prompt(sessionID, "first")).stopReason).toBe("end_turn")
    acp.server.send(
      shellNotice(sessionID, "msg_notice_first", "sh_first"),
      ...turn(sessionID, "msg_notice_first", textDelta(sessionID, "msg_reaction_1", "first reaction")),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("first reaction"))

    expect((await acp.prompt(sessionID, "second")).stopReason).toBe("end_turn")
    acp.server.send(...turn(sessionID, "msg_notice_second", textDelta(sessionID, "msg_reaction_2", "second reaction")))
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("second reaction"))

    expect(
      turnUpdates(acp.updates)
        .map(({ update }) => update)
        .filter((update) => update.sessionUpdate === "agent_message_chunk"),
    ).toMatchObject([
      { messageId: "msg_reaction_1", content: { text: "first reaction" } },
      { messageId: "msg_reaction_2", content: { text: "second reaction" } },
    ])
  })

  test("cancels unsupported session forms so execution can continue", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => [
        delivered(sessionID, id),
        ephemeralEvent("form.created", {
          form: {
            id: "frm_question",
            sessionID,
            title: "Questions",
            metadata: { kind: "question" },
            fields: [{ key: "q0", title: "Choice", type: "string" }],
          },
        }),
      ],
      onFormCancel: ({ sessionID, formID }) => [
        ephemeralEvent("form.cancelled", { sessionID, id: formID }),
        succeeded(sessionID),
      ],
    })

    expect((await acp.prompt(acp.sessionId, "hello")).stopReason).toBe("end_turn")
    expect(acp.server.cancelledForms).toEqual([
      { sessionID: acp.sessionId, formID: "frm_question", message: ACPElicitation.UnshownQuestionMessage },
    ])
    expect(acp.elicitations).toEqual([])
  })

  test("steers a running session and leaves an idle one alone", async () => {
    await using acp = await startSession()
    const steer = () =>
      acp.requestExt("_session/steering", { sessionId: acp.sessionId, prompt: [{ type: "text", text: "redirect" }] })

    expect(await steer()).toEqual({ outcome: "promptRequired", reason: "noRunningTurn" })
    expect(acp.server.submissions).toEqual([])

    acp.server.active.add(acp.sessionId)
    expect(await steer()).toEqual({ outcome: "injected" })
    expect(acp.server.prompts).toEqual([
      expect.objectContaining({ text: "redirect", delivery: "steer", resume: false }),
    ])
  })
})

describe("acp turns with background jobs", () => {
  const indicator = (id: string) => (item: SessionNotification) =>
    item.update.sessionUpdate === "tool_call" && item.update.toolCallId === `job:${id}`

  test.each(["subagent", "codemode", "shell", "image", "video"] as const)(
    "keeps the turn open until a background %s job wakes the session, and shows what the woken session does",
    async (kind) => {
      // A subagent job is named after its child session.
      const job = kind === "subagent" ? "ses_job" : "job_1"
      await using acp = await startSession({
        onPrompt: ({ sessionID, id }) => turn(sessionID, id, backgroundJob(sessionID, kind, job)),
      })
      const sessionID = acp.sessionId

      const prompt = acp.prompt(sessionID, "launch")
      await acp.waitForUpdate(indicator(job))
      acp.server.send(
        backgroundJob(sessionID, kind, job, "completed"),
        jobNotice(sessionID, "msg_notice", kind, job),
        ...turn(sessionID, "msg_notice", textDelta(sessionID, "msg_reaction", "reviewed")),
      )

      expect((await prompt).stopReason).toBe("end_turn")
      expect(updatesBeforeResponse(acp)).toMatchObject([
        { sessionUpdate: "tool_call", toolCallId: `job:${job}`, kind: "other", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: `job:${job}`, status: "completed" },
        { sessionUpdate: "agent_message_chunk", messageId: "msg_reaction", content: { text: "reviewed" } },
      ])
    },
  )

  test("responds at once when a job ends and its notice is delivered within the turn", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          backgroundJob(sessionID, "codemode", "job_1"),
          backgroundJob(sessionID, "codemode", "job_1", "completed"),
          jobNotice(sessionID, "msg_notice", "codemode", "job_1"),
          delivered(sessionID, "msg_notice"),
          textDelta(sessionID, "msg_reaction", "done"),
        ),
    })

    expect((await acp.prompt(acp.sessionId, "launch")).stopReason).toBe("end_turn")
    expect(updatesBeforeResponse(acp)).toMatchObject([
      { toolCallId: "job:job_1", status: "in_progress" },
      { toolCallId: "job:job_1", status: "completed" },
      { messageId: "msg_reaction" },
    ])
  })

  test("waits for every job, including one a woken turn starts", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(sessionID, id, backgroundJob(sessionID, "subagent", "ses_a"), backgroundJob(sessionID, "shell", "sh_b")),
    })
    const sessionID = acp.sessionId

    const prompt = acp.prompt(sessionID, "launch")
    await acp.waitForUpdate(indicator("sh_b"))
    acp.server.send(
      backgroundJob(sessionID, "subagent", "ses_a", "completed"),
      jobNotice(sessionID, "msg_notice_a", "subagent", "ses_a"),
      ...turn(
        sessionID,
        "msg_notice_a",
        textDelta(sessionID, "msg_after_a", "after a"),
        backgroundJob(sessionID, "codemode", "cm_c"),
      ),
      backgroundJob(sessionID, "shell", "sh_b", "completed"),
      jobNotice(sessionID, "msg_notice_b", "shell", "sh_b"),
      ...turn(sessionID, "msg_notice_b", textDelta(sessionID, "msg_after_b", "after b")),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("after b"))
    acp.server.send(
      backgroundJob(sessionID, "codemode", "cm_c", "completed"),
      jobNotice(sessionID, "msg_notice_c", "codemode", "cm_c"),
      ...turn(sessionID, "msg_notice_c", textDelta(sessionID, "msg_after_c", "after c")),
    )

    expect((await prompt).stopReason).toBe("end_turn")
    expect(updatesBeforeResponse(acp).filter((update) => update.sessionUpdate === "agent_message_chunk")).toMatchObject(
      [{ messageId: "msg_after_a" }, { messageId: "msg_after_b" }, { messageId: "msg_after_c" }],
    )
  })

  test.each(["error", "cancelled"] as const)(
    "marks a job that ends as %s failed and still waits for its notice",
    async (status) => {
      await using acp = await startSession({
        onPrompt: ({ sessionID, id }) => turn(sessionID, id, backgroundJob(sessionID, "codemode", "job_1")),
      })
      const sessionID = acp.sessionId

      const prompt = acp.prompt(sessionID, "launch")
      await acp.waitForUpdate(indicator("job_1"))
      acp.server.send(
        backgroundJob(sessionID, "codemode", "job_1", status),
        jobNotice(sessionID, "msg_notice", "codemode", "job_1"),
        ...turn(sessionID, "msg_notice", textDelta(sessionID, "msg_reaction", "it failed")),
      )

      expect((await prompt).stopReason).toBe("end_turn")
      expect(updatesBeforeResponse(acp)).toMatchObject([
        { toolCallId: "job:job_1", status: "in_progress" },
        { toolCallId: "job:job_1", status: "failed", title: `Background (${status}): Script` },
        { messageId: "msg_reaction" },
      ])
    },
  )

  test("waits for the notice of a job that ended while the session was idle", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => turn(sessionID, id, backgroundJob(sessionID, "codemode", "job_1")),
    })
    const sessionID = acp.sessionId

    const prompt = acp.prompt(sessionID, "launch")
    await acp.waitForUpdate(indicator("job_1"))
    acp.server.send(backgroundJob(sessionID, "codemode", "job_1", "completed"))
    await acp.waitForUpdate(
      ({ update }) => update.sessionUpdate === "tool_call_update" && update.status === "completed",
    )
    acp.server.send(
      jobNotice(sessionID, "msg_notice", "codemode", "job_1"),
      ...turn(sessionID, "msg_notice", textDelta(sessionID, "msg_reaction", "late notice")),
    )

    expect((await prompt).stopReason).toBe("end_turn")
    expect(updatesBeforeResponse(acp).at(-1)).toMatchObject({ messageId: "msg_reaction" })
  })

  test("gives up on a job that ended without a notice after the grace period", async () => {
    await using acp = await startSession({
      backgroundNoticeGrace: "20 millis",
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, backgroundJob(sessionID, "codemode", "job_1")) : turn(sessionID, id),
    })
    const sessionID = acp.sessionId

    const prompt = acp.prompt(sessionID, "launch")
    await acp.waitForUpdate(indicator("job_1"))
    acp.server.send(backgroundJob(sessionID, "codemode", "job_1", "cancelled"))

    expect((await prompt).stopReason).toBe("end_turn")
    expect((await acp.prompt(sessionID, "again")).stopReason).toBe("end_turn")
    expect(acp.updates.filter(indicator("job_1"))).toHaveLength(1)
  })

  test("stop while only jobs are left frees the client, and the next prompt waits for them", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id, text }) =>
        text === "launch" ? turn(sessionID, id, backgroundJob(sessionID, "subagent", "ses_job")) : turn(sessionID, id),
    })
    const sessionID = acp.sessionId

    const launch = acp.prompt(sessionID, "launch")
    await acp.waitForUpdate(indicator("ses_job"))
    await settled(acp, sessionID)
    await acp.notify("session/cancel", { sessionId: sessionID })
    expect((await launch).stopReason).toBe("cancelled")
    expect(acp.server.interrupts).toEqual([])

    const again = acp.prompt(sessionID, "again")
    await acp.until(() => acp.updates.filter(indicator("ses_job")).length === 2, "the job shown again")
    await acp.until(() => acp.server.prompts.length === 2, "the second prompt")
    await settled(acp, sessionID)
    acp.server.send(
      backgroundJob(sessionID, "subagent", "ses_job", "completed"),
      jobNotice(sessionID, "msg_notice", "subagent", "ses_job"),
      ...turn(sessionID, "msg_notice", textDelta(sessionID, "msg_reaction", "reviewed")),
    )

    expect((await again).stopReason).toBe("end_turn")
    expect(updatesBeforeResponse(acp, 1).at(-1)).toMatchObject({ messageId: "msg_reaction" })
  })

  test("stop while a woken session works interrupts it", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => turn(sessionID, id, backgroundJob(sessionID, "codemode", "job_1")),
      onInterrupt: ({ sessionID }) => [interrupted(sessionID)],
    })
    const sessionID = acp.sessionId

    const prompt = acp.prompt(sessionID, "launch")
    await acp.waitForUpdate(indicator("job_1"))
    acp.server.send(
      backgroundJob(sessionID, "codemode", "job_1", "completed"),
      jobNotice(sessionID, "msg_notice", "codemode", "job_1"),
      delivered(sessionID, "msg_notice"),
      textDelta(sessionID, "msg_reaction", "working"),
    )
    await acp.waitForUpdate(({ update }) => JSON.stringify(update).includes("working"))
    await acp.notify("session/cancel", { sessionId: sessionID })

    expect((await prompt).stopReason).toBe("cancelled")
    expect(acp.server.interrupts).toEqual([sessionID])
  })

  test("ignores jobs of other sessions", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) =>
        turn(
          sessionID,
          id,
          backgroundJob("ses_other", "codemode", "job_other"),
          backgroundJob("ses_child", "shell", "sh_child"),
        ),
    })

    expect((await acp.prompt(acp.sessionId, "launch")).stopReason).toBe("end_turn")
    expect(acp.updates.filter(indicator("job_other"))).toEqual([])
    expect(acp.updates.filter(indicator("sh_child"))).toEqual([])
  })
})

// A round trip through the agent, so the events sent before it are folded.
async function settled(acp: Wire, sessionId: string) {
  await acp.request("session/set_mode", { sessionId, modeId: "build" })
}

// The session updates the client received before the response to its nth prompt.
function updatesBeforeResponse(acp: Wire, nth = 0) {
  const responses = acp.received.flatMap((message, index) =>
    "result" in message &&
    typeof message.result === "object" &&
    message.result !== null &&
    "stopReason" in message.result
      ? [index]
      : [],
  )
  const response = responses[nth]
  expect(response).toBeDefined()
  const count = acp.received
    .slice(0, response)
    .filter((message) => "method" in message && message.method === "session/update").length
  return turnUpdates(acp.updates.slice(0, count)).map((item) => item.update)
}
function turnUpdates(updates: readonly SessionNotification[]) {
  return updates.filter(
    (item) => item.update.sessionUpdate !== "available_commands_update" && item.update.sessionUpdate !== "usage_update",
  )
}
