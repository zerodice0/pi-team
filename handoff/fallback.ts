import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compact, getPackageDir, type CompactionSettings, type ExtensionAPI, type ExtensionContext, type SessionEntry, type TurnEndEvent } from "@earendil-works/pi-coding-agent";

const COMPACT_TIMEOUT_MS = Number(process.env.PI_AUTO_HANDOFF_TIMEOUT_MS ?? 180_000);
export const AUTO_INSTRUCTIONS = "Keep the original goal, user instructions and decisions, verified state, remaining work and exact next step, completed subagent results, worktree, branch, commits and artifact paths. Omit secrets and verbose tool output.";

type Prepare = (entries: SessionEntry[], settings: CompactionSettings) => Parameters<typeof compact>[0] | undefined;
// prepareCompaction is not exported; load it from the running pi so the cut follows pi's own rules.
let prepare: Promise<Prepare | undefined> | undefined;
const loadPrepare = () =>
	(prepare ??= (async () => {
		const file = join(getPackageDir(), "dist", "core", "compaction", "compaction.js");
		if (!existsSync(file)) return undefined;
		const mod = (await import(pathToFileURL(file).href)) as { prepareCompaction?: Prepare };
		return typeof mod.prepareCompaction === "function" ? mod.prepareCompaction : undefined;
	})().catch(() => undefined));

export function settingsOf(pi: ExtensionAPI): CompactionSettings {
	const c = pi.getSettings().compaction as Partial<CompactionSettings> | undefined;
	return {
		enabled: c?.enabled !== false,
		reserveTokens: c?.reserveTokens ?? 16_384,
		keepRecentTokens: c?.keepRecentTokens ?? 20_000,
	};
}

export async function compactTurn(pi: ExtensionAPI, event: TurnEndEvent, ctx: ExtensionContext, headroom: boolean, saved: (summary: string) => Promise<void>) {
		const settings = settingsOf(pi);
		if (!settings.enabled) return;
		const message = event.message as { provider?: string; model?: string };
		const model =
			(message.provider && message.model ? ctx.modelRegistry.find(message.provider, message.model) : undefined) ??
			ctx.model;
		if (!model) return;
		const prepareCompaction = await loadPrepare();
		if (!prepareCompaction) {
			ctx.ui.notify("Auto-handoff: between-turn fallback unavailable; leaving pi's native overflow protection in place.", "warning");
			return;
		}
		const branch = ctx.sessionManager.getBranch();
		const preparation = prepareCompaction(branch, settings);
		if (!preparation || !branch.some((e) => e.id === preparation.firstKeptEntryId)) return;
		// pi-autolearn (compaction:gate) may defer this compaction to run a lesson capture first; a
		// deferral is not a failure and leaves floor/measure/fresh as they are.
		const gate = { source: "handoff", phase: "turn_end", defer: false, entries: [] as typeof event.entries };
		pi.events.emit("compaction:gate", gate);
		if (gate.defer) return gate.entries.length ? { entries: [...event.entries, ...gate.entries], continue: true } : undefined;
		ctx.ui.notify(`Auto-handoff: ${headroom ? "not enough context room" : "switch not confirmed safe"}; compacting in place before the next step.`, "info");
		// Stop on the user's abort or after the timeout, and stop waiting even if the request ignores it.
		const controller = new AbortController();
		const stop = () => controller.abort();
		ctx.signal?.addEventListener("abort", stop, { once: true });
		let timer: NodeJS.Timeout | undefined;
		const timedOut = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => {
				stop();
				resolve(undefined);
			}, COMPACT_TIMEOUT_MS);
		});
		try {
			const streamFn = ((m, context, options) => ctx.modelRegistry.streamSimple(m, context, options)) as Parameters<
				typeof compact
			>[7];
			const result = await Promise.race([
				compact(preparation, model, undefined, undefined, AUTO_INSTRUCTIONS, controller.signal, ctx.thinkingLevel, streamFn),
				timedOut,
			]);
			if (!result?.summary?.trim()) throw new Error(controller.signal.aborted ? "stopped or timed out" : "empty summary");
			await saved(result.summary);
			return {
				entries: [
					...event.entries,
					{
						type: "compaction" as const,
						summary: result.summary,
						firstKeptEntryId: result.firstKeptEntryId,
						details: result.details,
						usage: result.usage,
					},
				],
			};
		} catch (err) {
			ctx.ui.notify(`In-place fallback failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
			return;
		} finally {
			clearTimeout(timer);
			ctx.signal?.removeEventListener("abort", stop);
		}
}
