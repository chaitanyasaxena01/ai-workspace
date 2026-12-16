import {
	convertToModelMessages,
	stepCountIs,
	streamText,
	type UIMessage,
} from "ai";

import { AGENTS, getAgent } from "./agents";
import { type AiEnv, resolveModel } from "./providers";
import { createTools, type NoteStore } from "./tools";

export type { AgentDef, AgentId } from "./agents";
export { AGENT_LIST, AGENTS, getAgent } from "./agents";
export type { AiEnv } from "./providers";
export { resolveModel } from "./providers";
export type { AgentTools, NoteStore } from "./tools";
export {
	createTools,
	safeEval,
	scopeNoteStore,
	validatePublicHttpUrl,
} from "./tools";

export type RunAgentOptions = {
	messages: UIMessage[];
	agentId: string;
	model: string;
	env: AiEnv;
	kv?: NoteStore;
	abortSignal?: AbortSignal;
	onError?: (event: { error: unknown }) => void;
};

/**
 * Run an agent: resolve the model, filter the agent's allowed tools, and
 * stream the result. Returns the `streamText` result so the caller can choose
 * how to serialize it (e.g. `result.toUIMessageStreamResponse()`).
 */
export function runAgent(options: RunAgentOptions) {
	const agent = getAgent(options.agentId) ?? AGENTS.helper;
	const model = resolveModel(options.model, options.env);
	const allTools = createTools(options.kv, options.abortSignal);
	const tools =
		agent.tools === "*"
			? allTools
			: Object.fromEntries(
					Object.entries(allTools).filter(([name]) =>
						agent.tools.includes(name),
					),
				);

	return streamText({
		model,
		system: agent.system,
		messages: convertToModelMessages(options.messages),
		tools,
		stopWhen: stepCountIs(5),
		abortSignal: options.abortSignal,
		onError: options.onError,
	});
}
