// Public pi-acp-bridge v1 event payloads. Listeners fill reply synchronously on the same object.
export const ACP_HELLO = 'pi-acp-bridge:hello:v1';
export const ACP_RUN_START = 'pi-acp-bridge:run:start:v1';
export const ACP_RUN_CONTROL = 'pi-acp-bridge:run:control:v1';
export const ACP_RUN_UPDATE = 'pi-acp-bridge:run:update:v1';

export type AcpErrorReply = { error: string; supported?: number[] };
export interface AcpHelloReply {
  version: 1;
  bridgeVersion: string;
  agents: { id: 'agy'; available: boolean; agentVersion?: string; reason?: string;
    models?: { id: string; efforts: string[] }[]; modelsAt?: string }[];
  hostCommand: string[];
}
export interface AcpHello { version: 1; reply?: AcpHelloReply | AcpErrorReply }

export type AcpEffort = 'low' | 'medium' | 'high' | 'xhigh';
export type AcpSessionOpened = 'new' | 'resume' | 'load' | 'new_after_resume_failed';
interface AcpRunEvent { version: 1; runId: string }

export interface AcpRunStart extends AcpRunEvent {
  agent: 'agy'; cwd: string; prompt: string; systemPromptAppend?: string;
  model?: string; effort?: AcpEffort;
  policy: {
    readOnly?: false;
    exposeTools: string[];
    allowOtherMcp?: { server: string; tools?: string[] }[];
    agentToolKinds?: { allow?: string[]; deny?: string[] };
  };
  logDir: string;
  resume?: { agentSessionId: string; previousLogDir: string };
  reply?: { accepted: true; mcpServer: string } | AcpErrorReply;
}

export type AcpControlAction = 'steer' | 'followUp' | 'interrupt' | 'stop';
export interface AcpRunControl extends AcpRunEvent {
  controlId: string; action: AcpControlAction; text?: string;
  reply?: { queued: boolean } | AcpErrorReply;
}
export interface AcpUsage { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; total: number }
export type AcpStopReason = 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'error';
export type AcpRunUpdate = AcpRunEvent & { at: number } & (
  | { type: 'state'; state: 'starting' | 'running' | 'awaiting_answer' | 'reconnecting' | 'idle' | 'ended' }
  | { type: 'session'; agentSessionId: string; agentVersion: string; mcpServer: string; opened: AcpSessionOpened }
  | { type: 'message'; text: string; final: boolean }
  | { type: 'thought'; text: string }
  | { type: 'tool'; callId: string; source: 'gateway' | 'agent'; piTool?: string; title: string; kind?: string;
      status: 'pending' | 'in_progress' | 'completed' | 'failed'; locations?: string[]; output?: string }
  | { type: 'permission'; callId: string; decision: 'allow' | 'reject'; reason: string }
  | { type: 'question'; text: string; answered: false }
  | { type: 'control'; controlId: string; action: string; outcome: 'sent' | 'deferred' | 'dropped'; reason?: string }
  | { type: 'usage'; response: AcpUsage; total: AcpUsage; responses: number }
  | { type: 'quota'; remainingFraction?: number; resetAt?: string; when: 'before' | 'after' }
  | { type: 'end'; stopReason: AcpStopReason; cancelledBy?: 'interrupt' | 'stop'; agentSessionId?: string; result: string; error?: string }
);
