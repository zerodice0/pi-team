import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import { BorderedLoader, convertToLlm, serializeConversation, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { saveAuto } from "./storage.ts";

const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new thread, generate a focused prompt that:

1. Summarizes relevant context from the conversation (decisions made, approaches taken, key findings, and approaches that were tried and dropped, each with the reason it was dropped)
2. Lists any relevant files that were discussed or modified
3. Clearly states the next task based on the user's goal
4. Is self-contained - the new thread should be able to proceed without the old conversation

Format your response as a prompt the user can send to start the new thread. Be concise but include all necessary context. Do not include any preamble like "Here's the prompt" - just output the prompt itself.
Write in the same language the user used in the conversation.

Example output format:
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
[Clear description of what to do next based on user's goal]`;

// Used by `/handoff` without arguments (omp-style: no goal needed).
const DEFAULT_MANUAL_GOAL =
	"Continue the current work in a fresh session. Include the original user request, decisions made, what is already done, what remains, and the exact next step. If nothing is in progress, capture the current state and end with: wait for the user's next instruction.";

type GenerateResult = { ok: true; text: string } | { ok: false; reason: "aborted" | "error"; message?: string };

async function saveDocument(doc: string, sessionFile: string | undefined): Promise<string | undefined> {
	const header = sessionFile ? `<!-- parent session: ${sessionFile} -->\n\n` : "";
	return saveAuto(header + doc, 'manual').catch(() => undefined);
}

async function generateDocument(ctx: ExtensionCommandContext, goal: string): Promise<GenerateResult> {
	// The model-visible context: compaction-aware, with custom messages (subagent-notify, mail, ...),
	// branch summaries and context edits, exactly as the agent sees it.
	const messages = ctx.sessionManager.buildSessionProjection().messages;
	if (messages.length === 0) return { ok: false, reason: "error", message: "conversation is empty" };
	const conversationText = serializeConversation(convertToLlm(messages));

	const result = await ctx.ui.custom<GenerateResult | undefined>((tui, theme, _kb, done) => {
		const loader = new BorderedLoader(tui, theme, "Generating handoff prompt...");
		loader.onAbort = () => done({ ok: false, reason: "aborted" });

		const run = async () => {
			const userMessage: Message = {
				role: "user",
				content: [
					{
						type: "text",
						text: `## Conversation History\n\n${conversationText}\n\n## User's Goal for New Thread\n\n${goal}`,
					},
				],
				timestamp: Date.now(),
			};
			// streamSimple routes virtual models (e.g. pi-team's team/<preset>.<role>) to a real model;
			// complete()/stream() do not and fail with "must be routed before streaming".
			const response = await ctx.modelRegistry
				.streamSimple(
					ctx.model!,
					{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
					{ signal: loader.signal, cacheRetention: "none", sessionId: uuidv7() },
				)
				.result();
			if (response.stopReason === "aborted") return { ok: false, reason: "aborted" } as const;
			if (response.stopReason === "error") {
				return { ok: false, reason: "error", message: response.errorMessage ?? "model request failed" } as const;
			}
			const text = response.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n")
				.trim();
			if (!text) {
				return { ok: false, reason: "error", message: `empty response (stopReason: ${response.stopReason})` } as const;
			}
			return { ok: true, text } as const;
		};

		run()
			.then(done)
			.catch((err) => {
				console.error("Handoff generation failed:", err);
				done({ ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) });
			});
		return loader;
	});
	return result ?? { ok: false, reason: "error", message: "handoff UI closed without a result" };
}

export function registerManual(pi: ExtensionAPI) {
	pi.registerCommand("handoff", {
		description: "Transfer context to a new focused session (/handoff [goal]; no goal = continue current work)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff requires interactive mode", "error");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}
			const goal = args.trim() || DEFAULT_MANUAL_GOAL;

			await ctx.waitForIdle();
			const currentSessionFile = ctx.sessionManager.getSessionFile();
			const generated = await generateDocument(ctx, goal).catch(
				(err): GenerateResult => ({
					ok: false,
					reason: "error",
					message: err instanceof Error ? err.message : String(err),
				}),
			);
			if (!generated.ok) {
				const cancelled = generated.reason === "aborted";
				ctx.ui.notify(cancelled ? "Handoff cancelled" : `Handoff failed: ${generated.message}`, cancelled ? "info" : "error");
				return;
			}
			const prompt = await ctx.ui.editor("Edit handoff prompt", generated.text);
			if (prompt === undefined) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}
			const savedPath = await saveDocument(prompt, currentSessionFile);

			const result = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (next) => {
					next.ui.setEditorText(prompt);
					next.ui.notify(`Handoff ready. Submit when ready.${savedPath ? ` (saved: ${savedPath})` : ""}`, "info");
				},
			});
			if (result.cancelled) ctx.ui.notify("New session cancelled", "info");
		},
	});

}
