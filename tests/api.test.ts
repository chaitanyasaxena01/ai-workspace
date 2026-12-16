import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyTokenMock = vi.fn();
const runAgentMock = vi.fn();

vi.mock("@workspace/auth/session", () => ({
	verifyToken: (...args: unknown[]) => verifyTokenMock(...args),
}));

vi.mock("@workspace/ai", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../packages/ai/src/index")>();
	return {
		...actual,
		runAgent: (...args: unknown[]) => runAgentMock(...args),
	};
});

import app from "../apps/api/src/index";

describe("Cloudflare Worker API (/health & /v1/agent)", () => {
	beforeEach(() => {
		verifyTokenMock.mockReset();
		runAgentMock.mockReset();
	});

	it("returns 200 on GET /health", async () => {
		const res = await app.request("/health", {}, {
			AUTH_SECRET: "secret",
		} as never);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("returns 500 when AUTH_SECRET is missing", async () => {
		const res = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: { authorization: "Bearer tok" },
				body: JSON.stringify({
					messages: [{ id: "1", role: "user", parts: [] }],
				}),
			},
			{} as never,
		);
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({
			error: "Server authentication is not configured",
		});
	});

	it("returns 401 when bearer token is missing or invalid", async () => {
		verifyTokenMock.mockResolvedValueOnce(null);
		const res = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: { authorization: "Bearer bad-token" },
				body: JSON.stringify({
					messages: [{ id: "1", role: "user", parts: [] }],
				}),
			},
			{ AUTH_SECRET: "secret" } as never,
		);
		expect(res.status).toBe(401);
	});

	it("validates JSON body, non-empty messages, and agentId", async () => {
		verifyTokenMock.mockResolvedValue({ sub: "user-1", email: "a@b.com" });

		const invalidJson = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: { authorization: "Bearer valid" },
				body: "{not-json",
			},
			{ AUTH_SECRET: "secret" } as never,
		);
		expect(invalidJson.status).toBe(400);

		const badAgent = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: {
					authorization: "Bearer valid",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					messages: [{ id: "1", role: "user", parts: [] }],
					agentId: "nonexistent",
				}),
			},
			{ AUTH_SECRET: "secret" } as never,
		);
		expect(badAgent.status).toBe(400);
	});

	it("forwards CLOUDFLARE_AI_GATEWAY_ID, per-user scoped KV, and abortSignal to runAgent", async () => {
		verifyTokenMock.mockResolvedValueOnce({ sub: "user-42", email: "a@b.com" });
		runAgentMock.mockReturnValueOnce({
			toUIMessageStreamResponse: () =>
				new Response("data: ok\n\n", {
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-vercel-ai-ui-message-stream": "v1",
					},
				}),
		});

		const putMock = vi.fn().mockResolvedValue(undefined);
		const fakeKv = {
			get: vi.fn().mockResolvedValue(null),
			put: putMock,
			delete: vi.fn().mockResolvedValue(undefined),
			list: vi.fn().mockResolvedValue({ keys: [] }),
		};

		const res = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: {
					authorization: "Bearer valid",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					messages: [
						{ id: "1", role: "user", parts: [{ type: "text", text: "hi" }] },
					],
					agentId: "coder",
					model: "cloudflare-workers-ai:@cf/moonshotai/kimi-k2.7-code",
				}),
			},
			{
				AUTH_SECRET: "secret",
				CLOUDFLARE_AI_GATEWAY_ID: "gw-prod",
				AGENT_KV: fakeKv,
			} as never,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(runAgentMock).toHaveBeenCalledTimes(1);

		const call = runAgentMock.mock.calls[0]?.[0];
		expect(call).toBeDefined();
		expect(call.agentId).toBe("coder");
		expect(call.env.CLOUDFLARE_AI_GATEWAY_ID).toBe("gw-prod");
		expect(call.abortSignal).toBeDefined();

		await call.kv.put("note1", "hello");
		expect(putMock).toHaveBeenCalledWith("user:user-42:note1", "hello");
	});

	it("returns structured 503 JSON when provider key is missing instead of crashing 500", async () => {
		verifyTokenMock.mockResolvedValueOnce({ sub: "user-1" });
		runAgentMock.mockImplementationOnce(() => {
			throw new Error("OPENAI_API_KEY is not configured");
		});

		const res = await app.request(
			"/v1/agent",
			{
				method: "POST",
				headers: {
					authorization: "Bearer valid",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					messages: [{ id: "1", role: "user", parts: [] }],
					model: "openai:gpt-4o-mini",
				}),
			},
			{ AUTH_SECRET: "secret" } as never,
		);

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({
			error: "OPENAI_API_KEY is not configured",
		});
	});
});
