// Every name pi-team reads from or writes to pi-subagents 0.90: tools, events, session entry types,
// environment variables and paths. Code outside runtime/ uses these through runtime/index.ts, so a
// change in pi-subagents, or a different member runtime, touches only this folder.

/** The model-facing launch tool and the tools pi-subagents declares with it. */
export const LAUNCH_TOOL = 'subagent';
/** A launch tool variant that some pi-subagents builds expose; guarded like LAUNCH_TOOL. */
export const LAUNCH_TOOL_ALIAS = 'subagent_launch';
export const SUPERVISOR_TOOL = 'subagent_supervisor';
export const WAIT_TOOL = 'bg_wait';
/** The loader that `toolActivation: "auto"` shows instead of LAUNCH_TOOL. */
export const LOADER_TOOL = 'subagents_enable';
/** Member-side tools: questions and progress to the parent, and peer messages. */
export const ASK_TOOL = 'contact_supervisor';
export const MESSAGE_TOOL = 'intercom';
/** Tools a lead or main session needs to delegate and to hear back. */
export const DELEGATION_TOOLS = [LAUNCH_TOOL, SUPERVISOR_TOOL, WAIT_TOOL] as const;
export const isLaunchTool = (name: string) => name === LAUNCH_TOOL || name === LAUNCH_TOOL_ALIAS;

/** The bundled skill that teaches the launch tool. */
export const RUNTIME_SKILL = 'pi-subagents';

/** Session entry types pi-subagents writes into the parent session. */
export const RESULT_MESSAGE = 'subagent-notify';
export const RESULT_PENDING = 'subagent-notify-pending';
export const QUESTION_MESSAGE = 'subagent_supervisor_request';
export const ANSWER_ENTRY = 'subagent_supervisor_reply';

/** Events on pi.events. */
export const EVENTS = {
  asyncStarted: 'subagent:async-started',
  asyncComplete: 'subagent:async-complete',
  foregroundComplete: 'subagent:foreground-complete',
  lifecycle: 'task:subagent:lifecycle',
  jobsChanged: 'subagent:jobs-changed',
  childStatus: 'subagent:child-status',
  processTerminal: 'subagent:process-terminal',
  rpcReady: 'subagents:rpc:v1:ready',
  rpcRequest: 'subagents:rpc:v1:request',
  rpcReplyPrefix: 'subagents:rpc:v1:reply:',
  registerAgent: 'pi-subagents:runtime-agent-register:v1',
} as const;

/** Set to "1" in a member process. */
export const MEMBER_ENV = 'PI_SUBAGENT_CHILD';
export const isMemberProcess = () => process.env[MEMBER_ENV] === '1';
/** The prompt cache retention members start with. */
export const MEMBER_CACHE_ENV = 'PI_SUBAGENT_CACHE_RETENTION';
/** Overrides where pi-subagents keeps its async run folders. */
export const RUNS_ROOT_ENV = 'PI_SUBAGENTS_TEMP_ROOT';

/** A path under one of pi-subagents' artifact folders. */
export const ARTIFACT_FILE = /(?:^|\/)(?:subagent-artifacts|\.pi\/subagents\/artifacts|pi-subagents-[^/]+\/artifacts)\//;
/** A path segment sequence that names a run or artifact folder. */
export const RUN_FOLDER = /(?:^|\/)(?:artifacts|(?:async-)?subagent-runs|subagent-artifacts|(?:pi-subagents(?:-[\w.-]+)?|\.pi\/subagents)\/(?:runs|artifacts))(?:\/|$)/;
