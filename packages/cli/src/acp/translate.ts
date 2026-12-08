import type { PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk"
import type { OpenCodeEvent } from "@opencode/client/effect"
import type { Session } from "@opencode/schema/session"
import type { SessionError } from "@opencode/schema/session-error"
import type { SessionMessage } from "@opencode/schema/session-message"
import { TokenUsage } from "@opencode/schema/token-usage"
import { ACPChild } from "./child"
import { ACPCompaction } from "./compaction"
import { ACPError } from "./error"
import {
  completedToolUpdate,
  errorToolUpdate,
  pendingToolCall,
  runningToolUpdate,
  type DiffSource,
  type ToolInput,
} from "./tool"

const RetryMeta = "opencode/retry"

export type TurnStart = { readonly type: "input" | "compaction"; readonly id: SessionMessage.ID }

export type Terminal = "succeeded" | "failed" | "interrupted"

export type TurnContext = {
  readonly sessionID: Session.ID
  readonly cwd: string
  readonly start?: TurnStart
  readonly childUpdates: boolean
  readonly compaction: boolean
}

type Tool = {
  readonly sessionID: string
  readonly id: string
  readonly name: string
  readonly input: ToolInput
  readonly metadata: Record<string, unknown>
}

type RetryStatus = {
  readonly attempt: number
  readonly nextRetryAt: string
  readonly error: SessionError.Error
}

type Child = ACPChild.Session & { readonly turnID?: string }

export type TurnState = {
  readonly started: boolean
  readonly tools: ReadonlyMap<string, Tool>
  readonly retries: ReadonlyMap<string, RetryStatus>
  readonly compactions: ACPCompaction.Tracked
  readonly children: ReadonlyMap<string, Child>
  readonly openChildren: ReadonlySet<string>
  /** Background shells that will wake their session, with the inbox ID of their notice once it is queued. */
  readonly shells: ReadonlyMap<string, string | undefined>
  readonly jobs: ReadonlyMap<string, BackgroundJob>
  /** The root session settled its last execution and nothing has woken it since. */
  readonly idle: boolean
  readonly asks: ReadonlySet<string>
  readonly finish?: SessionMessage.Assistant["finish"]
  readonly usage?: { readonly turn: TokenUsage.Info; readonly last: TokenUsage.Info }
  readonly stepError?: SessionError.Error
  readonly executionError?: SessionError.Error
}

type PermissionEvent = Extract<OpenCodeEvent, { type: "permission.asked" }>
type FormEvent = Extract<OpenCodeEvent, { type: "form.created" }>
type CreatedEvent = Extract<OpenCodeEvent, { type: "session.created" }>
type JobInfo = Extract<OpenCodeEvent, { type: "experimental.job.updated" }>["data"]["info"]

/** A background job of the root session, followed until its notice wakes the session. */
type BackgroundJob = {
  readonly id: string
  readonly childSessionID?: string
  readonly title: string
  readonly ended: boolean
  /** The inbox ID of the notice that wakes the session, once it is queued. */
  readonly notice?: string
  readonly delivered: boolean
}

export type Output =
  | { readonly _tag: "SessionUpdate"; readonly update: SessionUpdate; readonly diff?: DiffSource }
  | { readonly _tag: "ChildUpdate"; readonly update: ACPChild.Update; readonly diff?: DiffSource }
  | {
      readonly _tag: "PermissionAsk"
      readonly event: PermissionEvent
      readonly tool?: Tool
      readonly child?: Child
    }
  | { readonly _tag: "FormAsk"; readonly form: FormEvent["data"]["form"]; readonly child?: Child }
  | { readonly _tag: "AskSettled"; readonly id: string }

export type Folded = {
  readonly state: TurnState
  readonly outputs: ReadonlyArray<Output>
  readonly terminal?: Terminal
}

export const initial: TurnState = {
  started: false,
  tools: new Map(),
  retries: new Map(),
  compactions: new Map(),
  children: new Map(),
  openChildren: new Set(),
  shells: new Map(),
  jobs: new Map(),
  idle: false,
  asks: new Set(),
}

export function fold(state: TurnState, event: OpenCodeEvent, ctx: TurnContext): Folded {
  if (event.type === "session.created") return childCreated(state, event, ctx)

  const sessionID = sessionIDFromEvent(event)
  const child = sessionID ? state.children.get(sessionID) : undefined
  const openChild = child && state.openChildren.has(child.id) ? child : undefined

  if (event.type === "permission.asked" && (event.data.sessionID === ctx.sessionID || openChild)) {
    const tool = event.data.source?.id
      ? state.tools.get(toolKey(event.data.sessionID, event.data.source.id))
      : undefined
    return {
      state: { ...state, asks: new Set(state.asks).add(event.data.id) },
      outputs: [{ _tag: "PermissionAsk", event, tool, child: openChild }],
    }
  }
  if (event.type === "form.created" && (event.data.form.sessionID === ctx.sessionID || openChild)) {
    return {
      state: { ...state, asks: new Set(state.asks).add(event.data.form.id) },
      outputs: [{ _tag: "FormAsk", form: event.data.form, child: openChild }],
    }
  }
  const settledID =
    event.type === "permission.replied"
      ? event.data.requestID
      : event.type === "form.replied" || event.type === "form.cancelled"
        ? event.data.id
        : undefined
  if (settledID && state.asks.has(settledID)) {
    const asks = new Set(state.asks)
    asks.delete(settledID)
    return { state: { ...state, asks }, outputs: [{ _tag: "AskSettled", id: settledID }] }
  }
  if (event.type === "experimental.job.updated") return jobUpdated(state, event.data.info, ctx)
  if (!sessionID || (sessionID !== ctx.sessionID && !child)) return { state, outputs: [] }
  if (event.type === "session.inbox.enqueued") {
    const noticed = shellNoticed(state, event)
    return { state: sessionID === ctx.sessionID ? jobNoticed(noticed, event) : noticed, outputs: [] }
  }
  if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
    const settled = jobsDelivered(noticeSettled(state, event.data.inboxID), event.data.inboxID)
    const root = sessionID === ctx.sessionID && event.type === "session.inbox.delivered"
    // A delivery happens inside an execution, so the session is no longer idle.
    const next = root ? { ...settled, idle: false } : settled
    const started = root && (!ctx.start || event.data.inboxID === ctx.start.id)
    return { state: started ? { ...next, started: true } : next, outputs: [] }
  }
  if (!child && !state.started) return { state, outputs: [] }
  return child ? childEvent(state, event, ctx, child) : rootEvent(state, event, ctx)
}

/** Whether work that outlives the turn, such as a background child or shell, can still wake the session. */
export function pending(state: TurnState) {
  return state.openChildren.size > 0 || state.shells.size > 0 || state.jobs.size > 0
}

/** Whether a background job of the root session has yet to end and wake it, so its turn stays open. */
export function waiting(state: TurnState) {
  return state.jobs.size > 0
}

/** Every awaited job ended, but a notice that would wake the idle session has not been delivered yet. */
export function awaitingNotices(state: TurnState) {
  return state.idle && state.jobs.size > 0 && [...state.jobs.values()].every((job) => job.ended)
}

/** Stops awaiting jobs that ended without a notice reaching the session. */
export function forgetEnded(state: TurnState): TurnState {
  return { ...state, jobs: new Map([...state.jobs].filter(([, job]) => !job.ended)) }
}

/** Shows the jobs a new turn inherits from an earlier one as still running. */
export function resumeJobs(state: TurnState): Output[] {
  return [...state.jobs.values()]
    .filter((job) => !job.ended)
    .map((job) => ({ _tag: "SessionUpdate", update: jobStarted(job) }) satisfies Output)
}

export function projectChild(ctx: TurnContext, child: Child) {
  return !ctx.childUpdates && ctx.start !== undefined && child.turnID === ctx.start.id
}

export function failure(state: TurnState) {
  const error = state.stepError ?? state.executionError
  if (error?.type === "provider.auth") return new ACPError.AuthRequiredError()
  if (error && error.type !== "aborted" && error.type !== "provider.content-filter") {
    return new ACPError.ServiceFailureError({
      safeMessage: error.message || "OpenCode prompt failed",
      service: "session",
      errorName: error.type,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
    })
  }
  return undefined
}

export function response(state: TurnState, sessionID: string, terminal: Terminal): PromptResponse {
  const tokens = state.usage?.turn
  const usage = tokens
    ? {
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        totalTokens: TokenUsage.total(tokens),
        ...(tokens.reasoning > 0 ? { thoughtTokens: tokens.reasoning } : {}),
        ...(tokens.cache.read > 0 ? { cachedReadTokens: tokens.cache.read } : {}),
        ...(tokens.cache.write > 0 ? { cachedWriteTokens: tokens.cache.write } : {}),
      }
    : undefined
  const error = (state.stepError ?? state.executionError)?.type
  const stopReason = resolveStopReason({ terminal, finish: state.finish, error })
  // Interruption clears the projected retry, so a retry pending at interrupt is reported here.
  const retry = state.retries.get(sessionID)
  return { stopReason, ...(usage ? { usage } : {}), _meta: retry ? { [RetryMeta]: retry } : {} }
}

// Child compactions are left to the background consumer.
export function abandon(state: TurnState, ctx: TurnContext): Folded {
  const compaction = state.compactions.get(ctx.sessionID)
  return {
    state: { ...state, tools: new Map(), compactions: without(state.compactions, ctx.sessionID) },
    outputs: [
      ...[...state.tools.values()].flatMap((tool) =>
        route(ctx, state.children.get(tool.sessionID), {
          sessionUpdate: "tool_call_update",
          ...errorToolUpdate({
            toolCallId: tool.id,
            toolName: tool.name,
            input: tool.input,
            metadata: tool.metadata,
            content: [],
            error: "Cancelled",
            cwd: ctx.cwd,
          }),
        }),
      ),
      ...(compaction
        ? route(ctx, undefined, ACPCompaction.abandon(compaction, ACPCompaction.usesStandardUpdates(ctx, false)))
        : []),
    ],
  }
}

export function reasoningMessageID(messageID: string, ordinal: number) {
  return `${messageID}:reasoning:${ordinal}`
}

function childCreated(state: TurnState, event: CreatedEvent, ctx: TurnContext): Folded {
  const parentID = event.data.parentID
  if (!parentID) return { state, outputs: [] }
  const parent = parentID === ctx.sessionID ? undefined : state.children.get(parentID)
  if (!parent && parentID !== ctx.sessionID) return { state, outputs: [] }
  const child: Child = {
    id: event.data.sessionID,
    parentID,
    depth: parent ? parent.depth + 1 : 1,
    title: event.data.title,
    turnID: parent ? parent.turnID : ctx.start?.id,
  }
  return {
    state: {
      ...state,
      children: new Map(state.children).set(child.id, child),
      openChildren: new Set(state.openChildren).add(child.id),
    },
    outputs: childStatus(ctx, child, { type: "status", status: "created" }),
  }
}

function rootEvent(state: TurnState, event: OpenCodeEvent, ctx: TurnContext): Folded {
  switch (event.type) {
    case "session.step.started":
      return sessionEvent({ ...state, stepError: undefined }, event, ctx, undefined)
    case "session.step.ended":
      return { state: { ...recordStep(state, event.data.tokens), finish: event.data.finish }, outputs: [] }
    case "session.step.failed": {
      const recorded = event.data.tokens ? recordStep(state, event.data.tokens) : state
      return { state: { ...recorded, stepError: event.data.error }, outputs: [] }
    }
    case "session.execution.started":
      return { state: { ...state, idle: false, executionError: undefined }, outputs: [] }
    case "session.execution.succeeded":
      return { state: { ...state, started: Boolean(ctx.start), idle: true }, outputs: [], terminal: "succeeded" }
    case "session.execution.interrupted":
      return { state: { ...state, started: Boolean(ctx.start), idle: true }, outputs: [], terminal: "interrupted" }
    case "session.execution.failed":
      return {
        state: { ...state, started: Boolean(ctx.start), idle: true, executionError: event.data.error },
        outputs: [],
        terminal: "failed",
      }
    default:
      return sessionEvent(state, event, ctx, undefined)
  }
}

function childEvent(state: TurnState, event: OpenCodeEvent, ctx: TurnContext, child: Child): Folded {
  switch (event.type) {
    case "session.execution.started":
      return {
        state: { ...state, openChildren: new Set(state.openChildren).add(child.id) },
        outputs: childStatus(ctx, child, { type: "status", status: "running" }),
      }
    case "session.execution.succeeded":
      return childEnded(state, ctx, child, { type: "status", status: "completed" })
    case "session.execution.interrupted":
      return childEnded(state, ctx, child, { type: "status", status: "interrupted" })
    case "session.execution.failed":
      return childEnded(state, ctx, child, { type: "status", status: "failed", error: event.data.error })
    default:
      return sessionEvent(state, event, ctx, child)
  }
}

function sessionEvent(state: TurnState, event: OpenCodeEvent, ctx: TurnContext, child: Child | undefined): Folded {
  const sessionID = child?.id ?? ctx.sessionID
  const send = (update: SessionUpdate) => route(ctx, child, update)
  switch (event.type) {
    case "session.step.started":
      if (!state.retries.has(sessionID)) return { state, outputs: [] }
      return {
        state: { ...state, retries: without(state.retries, sessionID) },
        outputs: send({ sessionUpdate: "session_info_update", _meta: { [RetryMeta]: null } }),
      }
    case "session.retry.scheduled": {
      const retry = {
        attempt: event.data.attempt,
        nextRetryAt: new Date(event.data.at).toISOString(),
        error: event.data.error,
      }
      return {
        state: { ...state, retries: new Map(state.retries).set(sessionID, retry) },
        outputs: send({ sessionUpdate: "session_info_update", _meta: { [RetryMeta]: retry } }),
      }
    }
    case "session.compaction.started":
    case "session.compaction.ended":
    case "session.compaction.failed": {
      const applied = ACPCompaction.apply(
        event,
        state.compactions,
        ACPCompaction.usesStandardUpdates(ctx, child !== undefined),
      )
      return { state: { ...state, compactions: applied.tracked }, outputs: applied.updates.flatMap(send) }
    }
    case "session.compaction.delta": {
      const update = ACPCompaction.chunk(
        state.compactions.get(sessionID),
        event.data.text,
        ACPCompaction.usesStandardUpdates(ctx, child !== undefined),
      )
      return { state, outputs: update ? send(update) : [] }
    }
    case "session.text.delta":
      return {
        state,
        outputs: send({
          sessionUpdate: "agent_message_chunk",
          messageId: event.data.assistantMessageID,
          content: { type: "text", text: event.data.delta },
        }),
      }
    case "session.reasoning.delta":
      return {
        state,
        outputs: send({
          sessionUpdate: "agent_thought_chunk",
          messageId: reasoningMessageID(event.data.assistantMessageID, event.data.ordinal),
          content: { type: "text", text: event.data.delta },
        }),
      }
    case "session.tool.input.started":
      return {
        state: {
          ...state,
          tools: new Map(state.tools).set(
            toolKey(event.data.sessionID, event.data.id),
            newTool(event.data.sessionID, event.data.id, event.data.name),
          ),
        },
        outputs: send({
          sessionUpdate: "tool_call",
          ...pendingToolCall({
            toolCallId: event.data.id,
            toolName: event.data.name,
            state: { input: {} },
            cwd: ctx.cwd,
          }),
        }),
      }
    case "session.tool.called": {
      const key = toolKey(event.data.sessionID, event.data.id)
      const tool = {
        ...(state.tools.get(key) ?? newTool(event.data.sessionID, event.data.id)),
        input: event.data.input,
      }
      return {
        state: { ...state, tools: new Map(state.tools).set(key, tool) },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...runningToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            state: { input: tool.input },
            cwd: ctx.cwd,
          }),
        }),
      }
    }
    case "session.tool.progress": {
      const key = toolKey(event.data.sessionID, event.data.id)
      const current = state.tools.get(key)
      if (!current) return { state, outputs: [] }
      return {
        state: { ...state, tools: new Map(state.tools).set(key, { ...current, metadata: event.data.metadata }) },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...runningToolUpdate({
            toolCallId: event.data.id,
            toolName: current.name,
            state: { input: current.input },
            cwd: ctx.cwd,
          }),
        }),
      }
    }
    case "session.tool.success": {
      const key = toolKey(event.data.sessionID, event.data.id)
      const tool = state.tools.get(key) ?? newTool(event.data.sessionID, event.data.id)
      // A shell moved to the background reports its end through a notice that wakes the session.
      const shellID = event.data.metadata?.status === "running" ? event.data.metadata.shellID : undefined
      return {
        state: {
          ...state,
          tools: without(state.tools, key),
          // A command that exits at once can queue its notice first; keep the notice it already has.
          ...(typeof shellID === "string" && !state.shells.has(shellID)
            ? { shells: new Map(state.shells).set(shellID, undefined) }
            : {}),
        },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...completedToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            input: tool.input,
            metadata: event.data.metadata,
            content: event.data.content,
            cwd: ctx.cwd,
          }),
        }).map((output) => ({
          ...output,
          diff: { toolName: tool.name, input: tool.input, metadata: event.data.metadata },
        })),
      }
    }
    case "session.tool.failed": {
      const key = toolKey(event.data.sessionID, event.data.id)
      const tool = state.tools.get(key) ?? newTool(event.data.sessionID, event.data.id)
      return {
        state: { ...state, tools: without(state.tools, key) },
        outputs: send({
          sessionUpdate: "tool_call_update",
          ...errorToolUpdate({
            toolCallId: event.data.id,
            toolName: tool.name,
            input: tool.input,
            metadata: event.data.metadata ?? tool.metadata,
            content: event.data.content ?? [],
            error: event.data.error.message,
            cwd: ctx.cwd,
          }),
        }),
      }
    }
    default:
      return { state, outputs: [] }
  }
}

function newTool(sessionID: string, id: string, name = "tool"): Tool {
  return { sessionID, id, name, input: {}, metadata: {} }
}

function route(ctx: TurnContext, child: Child | undefined, update: SessionUpdate): Output[] {
  if (!child) return [{ _tag: "SessionUpdate", update }]
  const projected = ACPChild.project(update, child)
  if (ctx.childUpdates) return childStatus(ctx, child, { type: "update", update: projected })
  return projectChild(ctx, child) ? [{ _tag: "SessionUpdate", update: projected }] : []
}

function childStatus(ctx: TurnContext, child: ACPChild.Session, event: ACPChild.Event): Output[] {
  if (!ctx.childUpdates) return []
  return [{ _tag: "ChildUpdate", update: ACPChild.update(ctx.sessionID, child, event) }]
}

function childEnded(state: TurnState, ctx: TurnContext, child: ACPChild.Session, status: ACPChild.Event): Folded {
  const openChildren = new Set(state.openChildren)
  openChildren.delete(child.id)
  return { state: { ...state, openChildren }, outputs: childStatus(ctx, child, status) }
}

// A background shell's notice wakes the session once delivered, so the shell stays pending until then. Only a job's
// notice wakes it: a user's shell command queues one without a job ID that waits for the next prompt.
function shellNoticed(state: TurnState, event: Extract<OpenCodeEvent, { type: "session.inbox.enqueued" }>) {
  const metadata = event.data.item.type === "synthetic" ? event.data.item.payload.metadata : undefined
  if (typeof metadata?.shellID !== "string" || typeof metadata.jobID !== "string") return state
  return { ...state, shells: new Map(state.shells).set(metadata.shellID, event.data.inboxID) }
}

function jobUpdated(state: TurnState, info: JobInfo, ctx: TurnContext): Folded {
  if (info.sessionID !== ctx.sessionID) return { state, outputs: [] }
  const current = state.jobs.get(info.id)
  if (info.status === "running") {
    if (current) return { state, outputs: [] }
    const job: BackgroundJob = {
      id: info.id,
      ...(info.kind === "subagent" ? { childSessionID: info.childSessionID } : {}),
      title: jobTitle(info),
      ended: false,
      delivered: false,
    }
    return {
      state: { ...state, jobs: new Map(state.jobs).set(job.id, job) },
      outputs: [{ _tag: "SessionUpdate", update: jobStarted(job) }],
    }
  }
  if (!current || current.ended) return { state, outputs: [] }
  const ended = { ...current, ended: true }
  return {
    state: {
      ...state,
      jobs: ended.delivered ? without(state.jobs, ended.id) : new Map(state.jobs).set(ended.id, ended),
    },
    outputs: [{ _tag: "SessionUpdate", update: jobEnded(ended, info.status) }],
  }
}

// A job's notice names it by job ID; a subagent's names its child session instead.
function jobNoticed(state: TurnState, event: Extract<OpenCodeEvent, { type: "session.inbox.enqueued" }>) {
  const metadata = event.data.item.type === "synthetic" ? event.data.item.payload.metadata : undefined
  if (!metadata) return state
  const job = [...state.jobs.values()].find(
    (job) =>
      job.notice === undefined &&
      ((typeof metadata.jobID === "string" && metadata.jobID === job.id) ||
        (typeof metadata.childID === "string" && metadata.childID === job.childSessionID)),
  )
  if (!job) return state
  return { ...state, jobs: new Map(state.jobs).set(job.id, { ...job, notice: event.data.inboxID }) }
}

function jobsDelivered(state: TurnState, inboxID: string) {
  const job = [...state.jobs.values()].find((job) => job.notice === inboxID)
  if (!job) return state
  return {
    ...state,
    jobs: job.ended ? without(state.jobs, job.id) : new Map(state.jobs).set(job.id, { ...job, delivered: true }),
  }
}

function jobTitle(info: JobInfo) {
  switch (info.kind) {
    case "subagent":
      return `${info.agent} · ${info.description}`
    case "shell":
      return info.title ?? info.command
    case "image":
    case "video":
      return info.title ?? info.path
    case "codemode":
      return info.title ?? "Script"
  }
}

function jobStarted(job: BackgroundJob): SessionUpdate {
  return {
    sessionUpdate: "tool_call",
    toolCallId: jobCallID(job.id),
    title: `Background: ${job.title}`,
    kind: "other",
    status: "in_progress",
  }
}

function jobEnded(job: BackgroundJob, status: JobInfo["status"]): SessionUpdate {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: jobCallID(job.id),
    status: status === "completed" ? "completed" : "failed",
    ...(status === "completed" ? {} : { title: `Background (${status}): ${job.title}` }),
  }
}

function jobCallID(id: string) {
  return `job:${id}`
}

function noticeSettled(state: TurnState, inboxID: string) {
  const shells = new Map([...state.shells].filter(([, notice]) => notice !== inboxID))
  return shells.size === state.shells.size ? state : { ...state, shells }
}

function recordStep(state: TurnState, tokens: TokenUsage.Info): TurnState {
  const turn = state.usage?.turn
  return {
    ...state,
    usage: {
      turn: turn
        ? {
            input: turn.input + tokens.input,
            output: turn.output + tokens.output,
            reasoning: turn.reasoning + tokens.reasoning,
            cache: { read: turn.cache.read + tokens.cache.read, write: turn.cache.write + tokens.cache.write },
          }
        : tokens,
      last: tokens,
    },
  }
}

function without<K, V>(map: ReadonlyMap<K, V>, key: K) {
  const next = new Map(map)
  next.delete(key)
  return next
}

function sessionIDFromEvent(event: OpenCodeEvent) {
  if ("sessionID" in event.data && typeof event.data.sessionID === "string") return event.data.sessionID
  if (event.type === "form.created") return event.data.form.sessionID
  return undefined
}

function toolKey(sessionID: string, id: string) {
  return `${sessionID}:${id}`
}

function resolveStopReason(input: {
  readonly terminal: Terminal
  readonly finish: SessionMessage.Assistant["finish"]
  readonly error?: string
}): PromptResponse["stopReason"] {
  if (input.terminal === "interrupted" || input.error === "aborted") return "cancelled"
  if (input.finish === "length") return "max_tokens"
  if (input.finish === "content-filter" || input.error === "provider.content-filter") return "refusal"
  return "end_turn"
}

export * as ACPTranslate from "./translate"
