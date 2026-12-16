import type { Ai, KVNamespace } from "@cloudflare/workers-types";
import { type AiEnv, runAgent, scopeNoteStore } from "@workspace/ai";
import { verifyToken } from "@workspace/auth/session";
import type { UIMessage } from "ai";
import { Hono } from "hono";
import { z } from "zod";

type Bindings = {
	AUTH_SECRET: string;
	OPENAI_API_KEY?: string;
	ANTHROPIC_API_KEY?: string;
	CLOUDFLARE_API_KEY?: string;
	CLOUDFLARE_ACCOUNT_ID?: string;
	CLOUDFLARE_AI_GATEWAY_ID?: string;
	DEFAULT_MODEL?: string;
	AGENT_KV?: KVNamespace;
	AI?: Ai;
};

const agentRequestSchema = z.object({
	messages: z
		.array(z.record(z.unknown()))
		.min(1, "`messages` must be a non-empty array"),
	agentId: z.enum(["researcher", "coder", "helper"]).optional(),
	model: z.string().trim().min(1).optional(),
});

const app = new Hono<{ Bindings: Bindings }>();

app.onError((err, c) => {
	console.error(
		JSON.stringify({
			level: "error",
			event: "worker_unhandled_error",
			path: c.req.path,
			message: err instanceof Error ? err.message : String(err),
		}),
	);
	return c.json({ error: "Internal server error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

app.post("/v1/agent", async (c) => {
	if (!c.env.AUTH_SECRET) {
		return c.json({ error: "Server authentication is not configured" }, 500);
	}

	const authHeader = c.req.header("authorization") ?? "";
	const token = authHeader.startsWith("Bearer ")
		? authHeader.slice(7).trim()
		: "";

	const session = token ? await verifyToken(token, c.env.AUTH_SECRET) : null;

	if (!session) {
		return c.json({ error: "Unauthorized" }, 401);
	}

	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	const parsed = agentRequestSchema.safeParse(rawBody);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return c.json(
			{
				error: issue?.message ?? "Invalid request body",
				field: issue?.path.join(".") || undefined,
			},
			400,
		);
	}

	const env: AiEnv = {
		OPENAI_API_KEY: c.env.OPENAI_API_KEY,
		ANTHROPIC_API_KEY: c.env.ANTHROPIC_API_KEY,
		CLOUDFLARE_API_KEY: c.env.CLOUDFLARE_API_KEY,
		CLOUDFLARE_ACCOUNT_ID: c.env.CLOUDFLARE_ACCOUNT_ID,
		CLOUDFLARE_AI_GATEWAY_ID: c.env.CLOUDFLARE_AI_GATEWAY_ID,
		AI: c.env.AI,
	};

	const userNamespace = `user:${session.sub ?? session.email ?? "anonymous"}`;
	const scopedKv = c.env.AGENT_KV
		? scopeNoteStore(c.env.AGENT_KV, userNamespace)
		: undefined;

	try {
		const result = runAgent({
			messages: parsed.data.messages as unknown as UIMessage[],
			agentId: parsed.data.agentId ?? "helper",
			model:
				parsed.data.model ??
				c.env.DEFAULT_MODEL ??
				"cloudflare-workers-ai:@cf/moonshotai/kimi-k2.7-code",
			env,
			kv: scopedKv,
			abortSignal: c.req.raw.signal,
			onError: ({ error }) => {
				console.error(
					JSON.stringify({
						level: "error",
						event: "agent_stream_error",
						agentId: parsed.data.agentId ?? "helper",
						message: error instanceof Error ? error.message : String(error),
					}),
				);
			},
		});

		return result.toUIMessageStreamResponse({
			onError: (error) =>
				error instanceof Error ? error.message : "Agent stream failed",
		});
	} catch (err) {
		const message =
			err instanceof Error ? err.message : "Failed to start agent";
		const status = message.includes("not configured") ? 503 : 400;
		return c.json({ error: message }, status);
	}
});

export default app;
