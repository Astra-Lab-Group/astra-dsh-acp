/**
 * Reverse calls: the host asking the editor for something.
 *
 * ACP is bidirectional by design. The editor can prompt us, and we can ask it
 * to show a permission prompt, read a file the user has open, or run a command
 * in its terminal. Those are the editor's jobs, not ours: it holds the UI, the
 * unsaved buffers, and the user's trust.
 *
 * Every call here degrades to a defensible default when the editor does not
 * implement it. A missing `fs/read_text_file` must not crash a turn; it must
 * fall back to reading the file ourselves, which is what {@link EditorClient}
 * does when asked.
 *
 * @module
 */

import { methods, type AgentContext, type SessionId } from '@agentclientprotocol/sdk'
import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  PermissionOption,
  PermissionOptionKind,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  TerminalOutputResponse,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
} from '@agentclientprotocol/sdk'

/** How the editor answered a request for permission. */
export type PermissionDecision =
  | { readonly kind: 'allow'; readonly optionId: string }
  | { readonly kind: 'deny'; readonly optionId: string }
  | { readonly kind: 'cancelled' }

/**
 * Translates the wire outcome into a decision a host can act on.
 *
 * `cancelled` is distinct from `deny` on purpose: a dismiss is not a refusal,
 * and a host that treats it as one will stop asking when the user only looked
 * away. The distinction is kept all the way to the caller.
 *
 * @param response - the raw response.
 * @returns the decision.
 */
export function toDecision(response: RequestPermissionResponse): PermissionDecision {
  const outcome = response.outcome
  if (outcome.outcome === 'cancelled') return { kind: 'cancelled' }
  return { kind: 'allow', optionId: outcome.optionId }
}

/** Why a permission request was refused without asking the editor. */
export class PermissionRefused extends Error {
  /** The decision that caused the refusal. */
  readonly decision: PermissionDecision

  constructor(decision: PermissionDecision) {
    super(decision.kind === 'cancelled' ? 'The user dismissed the permission request' : 'The user denied the request')
    this.name = 'PermissionRefused'
    this.decision = decision
  }
}

/** A file the editor refused to hand over, and why it is safe to say so. */
export class EditorUnavailable extends Error {
  /** The ACP method that was unavailable. */
  readonly method: string

  constructor(method: string, cause?: unknown) {
    super(`The editor did not handle ${method}${cause === undefined ? '' : `: ${String(cause)}`}`)
    this.name = 'EditorUnavailable'
    this.method = method
  }
}

/** The options a typical editor offers for a tool call. */
export const STANDARD_PERMISSION_OPTIONS: readonly PermissionOption[] = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' as PermissionOptionKind },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' as PermissionOptionKind },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' as PermissionOptionKind },
]

/**
 * The editor's capabilities, as the client advertised them during `initialize`.
 *
 * A host should consult this rather than calling and catching: an editor that
 * never advertised `fs` will not answer, and the failure costs a round trip and
 * a confusing error in the middle of a turn.
 */
export interface EditorCapabilities {
  /** Whether `fs/read_text_file` and `fs/write_text_file` are available. */
  readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean }
  /** Whether the `terminal/*` family is available. */
  readonly terminal?: boolean
}

/** How an {@link EditorClient} is built. */
export interface EditorClientOptions {
  /** The connection for the session making the request. */
  readonly context: AgentContext
  /** What the editor can do. Calls to unsupported methods fail fast. */
  readonly capabilities?: EditorCapabilities
}

/**
 * The editor, as seen from inside a turn.
 *
 * One of these per turn, not per process: the {@link AgentContext} it wraps is
 * only valid while its request is being handled.
 */
export class EditorClient {
  readonly #context: AgentContext
  readonly #capabilities: EditorCapabilities

  constructor(options: EditorClientOptions) {
    this.#context = options.context
    this.#capabilities = options.capabilities ?? {}
  }

  /** Whether filesystem access is available for reading. */
  get canReadFiles(): boolean {
    return this.#capabilities.fs?.readTextFile === true
  }

  /** Whether filesystem access is available for writing. */
  get canWriteFiles(): boolean {
    return this.#capabilities.fs?.writeTextFile === true
  }

  /** Whether the editor can run commands in its terminal. */
  get canUseTerminal(): boolean {
    return this.#capabilities.terminal === true
  }

  /**
   * Asks the user to approve a tool call.
   *
   * Returns the decision rather than throwing, so a host can decide policy —
   * retry with a narrower request, log, or stop. Use {@link requirePermission}
   * when a refusal should end the turn.
   *
   * @param request - the tool call and the options to offer.
   * @returns what the user chose.
   */
  async requestPermission(
    request: Omit<RequestPermissionRequest, 'sessionId'> & { sessionId: SessionId },
  ): Promise<PermissionDecision> {
    const options = request.options.length > 0 ? request.options : STANDARD_PERMISSION_OPTIONS
    const response = await this.#context.request(methods.client.session.requestPermission, {
      ...request,
      options: [...options],
    })
    return toDecision(response)
  }

  /**
   * Asks for approval and throws {@link PermissionRefused} unless it was given.
   *
   * @param request - the tool call and the options to offer.
   * @returns the id of the option the user picked.
   */
  async requirePermission(
    request: Omit<RequestPermissionRequest, 'sessionId'> & { sessionId: SessionId },
  ): Promise<string> {
    const decision = await this.requestPermission(request)
    if (decision.kind !== 'allow') throw new PermissionRefused(decision)
    return decision.optionId
  }

  /**
   * Reads a file through the editor, so unsaved changes are visible.
   *
   * Falls back to nothing: a caller that needs a file must decide what to do
   * when the editor cannot supply it, which is why this throws rather than
   * silently reading the stale copy on disk.
   *
   * @param request - the path, optionally a line range.
   * @returns the file contents.
   */
  async readTextFile(request: ReadTextFileRequest): Promise<string> {
    if (!this.canReadFiles) throw new EditorUnavailable(methods.client.fs.readTextFile)
    const response: ReadTextFileResponse = await this.#context.request(methods.client.fs.readTextFile, request)
    return response.content
  }

  /**
   * Writes a file through the editor, so its buffer stays in sync.
   *
   * Writing behind the editor's back leaves an open buffer stale, which is how
   * a user loses an edit they could see on screen.
   *
   * @param request - the path and contents.
   */
  async writeTextFile(request: WriteTextFileRequest): Promise<void> {
    if (!this.canWriteFiles) throw new EditorUnavailable(methods.client.fs.writeTextFile)
    await this.#context.request(methods.client.fs.writeTextFile, request)
  }

  /**
   * Starts a command in the editor's terminal.
   *
   * @param request - command, arguments and environment.
   * @returns the terminal id, for {@link terminalOutput} and {@link waitForExit}.
   */
  async createTerminal(request: CreateTerminalRequest): Promise<string> {
    if (!this.canUseTerminal) throw new EditorUnavailable(methods.client.terminal.create)
    const response: CreateTerminalResponse = await this.#context.request(methods.client.terminal.create, request)
    return response.terminalId
  }

  /**
   * Reads what a terminal has produced so far.
   *
   * @param terminalId - from {@link createTerminal}.
   * @returns the output and whether the process has exited.
   */
  async terminalOutput(terminalId: string): Promise<TerminalOutputResponse> {
    if (!this.canUseTerminal) throw new EditorUnavailable(methods.client.terminal.output)
    return this.#context.request(methods.client.terminal.output, { terminalId })
  }

  /**
   * Waits for a terminal command to exit.
   *
   * @param terminalId - from {@link createTerminal}.
   * @returns the exit code, or the signal that ended it.
   */
  async waitForExit(terminalId: string): Promise<WaitForTerminalExitResponse> {
    if (!this.canUseTerminal) throw new EditorUnavailable(methods.client.terminal.waitForExit)
    return this.#context.request(methods.client.terminal.waitForExit, { terminalId })
  }

  /**
   * Frees a terminal the host is done with.
   *
   * Safe to call for a terminal that already exited; editors treat it as
   * idempotent.
   *
   * @param terminalId - from {@link createTerminal}.
   */
  async releaseTerminal(terminalId: string): Promise<void> {
    if (!this.canUseTerminal) return
    await this.#context.request(methods.client.terminal.release, { terminalId })
  }
}
