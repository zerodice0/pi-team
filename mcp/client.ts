import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// A stdio MCP client for member-only servers (see blender-mcp/ and rea-mcp/). pi-subagents resolves
// `mcp:` selections only against servers the parent session already connected, so a server meant for
// one member is started by that member's own extension instead of Pi's built-in MCP.
//
// The server starts on the first call, not when the member starts, and stops with the member. With
// idleMs it also stops after that long without a call and starts again on the next one, losing any
// server-side state (open targets, scenes) in between.

export interface McpTool { name: string; description?: string; inputSchema?: Record<string, unknown> }
export interface McpContent { type: string; text?: string; data?: string; mimeType?: string; resource?: { text?: string; uri?: string } }
export interface McpResult { content?: McpContent[]; structuredContent?: unknown; isError?: boolean }
interface Options { name: string; command: () => { command: string; args: string[]; env?: Record<string, string> }; idleMs?: number; startTimeoutMs: number; callTimeoutMs: number }
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

// Servers whose process group may still hold processes. A server that ignores SIGTERM (Blender, a JVM) must
// not outlive this process, and the delayed SIGKILL of stop() cannot fire once the process is exiting, so an
// exit hook ends whatever is left.
const groups = new Set<Connection>();
let exitHook = false;
/** How many server process groups the exit hook would still signal. Exists for tests. */
export const trackedGroupCount = () => groups.size;
const groupWatchMs = 1000;
const killGroups = () => { for (const connection of groups) connection.killGroup('SIGKILL'); };

class Connection {
  readonly proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private next = 1;
  stderr = '';
  exited: Error | undefined;
  /** stop() was called: the server is shutting down and takes no new requests. */
  stopping = false;
  /** Settles once the server process has exited or could not start. */
  readonly closed: Promise<void>;
  private settle!: () => void;
  /** The leader exited and nothing else was left in its process group, so the PID may be reused. */
  private groupGone = false;
  constructor(name: string, command: string, args: string[], env?: Record<string, string>) {
    // detached: the server gets its own process group so stop() also ends engines it started
    // (Blender, Ghidra's JVM) instead of leaving them behind.
    this.proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, detached: true });
    this.closed = new Promise<void>(resolve => { this.settle = resolve; });
    if (this.proc.pid) {
      groups.add(this);
      if (!exitHook) { exitHook = true; process.once('exit', killGroups); }
    }
    // A write to a server that is exiting reports EPIPE or write-after-end here. Without a handler that
    // error would be uncaught and end this whole Pi process; the exit event already fails the requests.
    this.proc.stdin.on('error', () => { /* handled by the exit event */ });
    this.proc.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    createInterface({ input: this.proc.stdout }).on('line', line => this.receive(line));
    const fail = (error: Error) => {
      this.exited ??= error;
      for (const p of this.pending.values()) p.reject(this.exited);
      this.pending.clear();
      this.settle();
    };
    this.proc.on('exit', code => {
      // The server may have left processes of its own behind; they stay on the exit hook's list until the
      // group is gone or stop() has ended it.
      if (!this.groupAlive()) this.release();
      else {
        // Once the last process of the group is gone its ID can be given to an unrelated process, which the exit
        // hook and the delayed SIGKILL must not touch. Watch for that moment instead of waiting for stop().
        const watch = setInterval(() => { if (this.groupGone || !this.groupAlive()) { this.release(); clearInterval(watch); } }, groupWatchMs);
        watch.unref();
      }
      fail(new Error(`${name} MCP server stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-5).join(' ')}`));
    });
    this.proc.on('error', error => { this.release(); fail(new Error(`${name} MCP server could not start: ${error.message}`)); });
  }
  private receive(line: string) {
    let message: { id?: number; method?: string; result?: unknown; error?: { message: string } };
    try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id !== undefined) {
      // Server-initiated requests: answer ping, decline anything else.
      this.write(message.method === 'ping' ? { jsonrpc: '2.0', id: message.id, result: {} } : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported' } });
      return;
    }
    const p = message.id !== undefined ? this.pending.get(message.id) : undefined;
    if (!p) return;
    this.pending.delete(message.id!);
    if (message.error) p.reject(new Error(message.error.message));
    else p.resolve(message.result);
  }
  /** False once the server has exited or been told to stop, so nothing writes to a finished stream. */
  get usable() { return !this.exited && !this.stopping; }
  private write(message: unknown) {
    const { stdin } = this.proc;
    if (this.exited || this.stopping || stdin.destroyed || stdin.writableEnded) return;
    try { stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the exit event reports a dead server */ }
  }
  request<T>(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    if (this.exited) return Promise.reject(this.exited);
    if (this.stopping) return Promise.reject(new Error('The MCP server is shutting down.'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => { this.pending.delete(id); done(); this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }); reject(new Error('Cancelled.')); };
      const timer = setTimeout(() => { this.pending.delete(id); done(); reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s.`)); }, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve: v => { done(); resolve(v); }, reject: e => { done(); reject(e); } });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method: string) { this.write({ jsonrpc: '2.0', method }); }
  groupAlive() {
    if (!this.proc.pid) return false;
    try { process.kill(-this.proc.pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  /** The group is empty: forget it, so its ID is never signalled again. */
  private release() { this.groupGone = true; groups.delete(this); }
  killGroup(signal: NodeJS.Signals) {
    if (!this.proc.pid || this.groupGone) return;
    // Re-check right before signalling a group whose leader is gone: it may have emptied since the last look.
    if (this.exited && !this.groupAlive()) { this.release(); return; }
    try { process.kill(-this.proc.pid, signal); } catch { /* already gone */ }
    if (signal === 'SIGKILL') groups.delete(this);
  }
  stop() {
    if (this.stopping) return;
    this.stopping = true;
    for (const p of this.pending.values()) p.reject(new Error('The MCP server is shutting down.'));
    this.pending.clear();
    try { this.proc.stdin.end(); } catch { /* the pipe is already closed */ }
    this.killGroup('SIGTERM');
    // The group is killed even after its leader exited: a descendant may have ignored SIGTERM.
    setTimeout(() => this.killGroup('SIGKILL'), 5000).unref();
  }
}

export class LazyMcp {
  private connection: Connection | undefined;
  private starting: Promise<Connection> | undefined;
  private idle: NodeJS.Timeout | undefined;
  private active = 0;
  private stoppedForIdle = false;
  tools: McpTool[] | undefined;
  private options: Options;
  constructor(options: Options) { this.options = options; }
  private get cacheFile() { return join(homedir(), '.cache', 'pi-team', 'mcp', `${this.options.name}-tools.json`); }
  /** Tool definitions from the last time this host listed the server, without starting it. */
  cachedTools(): McpTool[] | undefined {
    try { return JSON.parse(readFileSync(this.cacheFile, 'utf8')); } catch { return undefined; }
  }
  private async start() {
    const { command, args, env } = this.options.command();
    const connection = new Connection(this.options.name, command, args, env);
    try {
      await connection.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pi-team', version: '1' } }, this.options.startTimeoutMs);
      connection.notify('notifications/initialized');
      const { tools } = await connection.request<{ tools: McpTool[] }>('tools/list', {}, 120_000);
      this.tools = tools;
      try { mkdirSync(join(this.cacheFile, '..'), { recursive: true }); writeFileSync(this.cacheFile, JSON.stringify(tools)); } catch { /* the cache only helps the next start */ }
      return connection;
    } catch (error) {
      connection.stop();
      throw error;
    }
  }
  private async connect() {
    // A server that was told to stop may still be shutting down. Wait for it to be gone before starting
    // the next one, so the two never share ports or files, and never write to the finished stream.
    while (!(this.connection?.usable)) {
      if (this.connection && !this.connection.exited) { await this.connection.closed; continue; }
      // The leader of the previous server ended on its own. End what it left behind before starting again.
      this.connection?.stop();
      this.starting ??= this.start().finally(() => { this.starting = undefined; });
      this.connection = await this.starting;
    }
    return this.connection;
  }
  /** Starts the server if needed. `restarted` is true when an idle stop discarded earlier state. */
  async ensure(): Promise<{ restarted: boolean }> {
    const fresh = !this.connection?.usable;
    await this.connect();
    const restarted = fresh && this.stoppedForIdle;
    this.stoppedForIdle = false;
    this.arm();
    return { restarted };
  }
  async call(name: string, args: unknown, signal?: AbortSignal): Promise<McpResult & { restarted: boolean }> {
    this.active++;
    clearTimeout(this.idle);
    try {
      const { restarted } = await this.ensure();
      const result = await this.connection!.request<McpResult>('tools/call', { name, arguments: args ?? {} }, this.options.callTimeoutMs, signal);
      return { ...result, restarted };
    } finally {
      this.active--;
      this.arm();
    }
  }
  private arm() {
    clearTimeout(this.idle);
    if (!this.options.idleMs || this.active) return;
    this.idle = setTimeout(() => {
      if (this.active || !this.connection?.usable) return;
      this.stoppedForIdle = true;
      this.connection.stop();
    }, this.options.idleMs);
    this.idle.unref();
  }
  close() { clearTimeout(this.idle); this.connection?.stop(); }
}

/** Convert an MCP tool result into Pi tool content; image blocks stay images. */
export function toContent(result: McpResult, maxText = 200_000) {
  const content = (result.content ?? []).map(c => c.type === 'image' && c.data
    ? { type: 'image' as const, data: c.data, mimeType: c.mimeType ?? 'image/png' }
    : { type: 'text' as const, text: c.text ?? c.resource?.text ?? JSON.stringify(c) });
  if (!content.length && result.structuredContent !== undefined) content.push({ type: 'text', text: JSON.stringify(result.structuredContent) });
  for (const c of content) if (c.type === 'text' && c.text.length > maxText) c.text = `${c.text.slice(0, maxText)}\n… truncated ${c.text.length - maxText} characters.`;
  return content.length ? content : [{ type: 'text' as const, text: '(no output)' }];
}
export const errorText = (content: ReturnType<typeof toContent>) => content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
