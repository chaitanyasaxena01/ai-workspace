import { describe, expect, it } from "vitest";
import { resolveModel } from "../packages/ai/src/providers";

describe("resolveModel", () => {
	it("throws clear configuration errors when provider keys or bindings are missing", () => {
		expect(() => resolveModel("openai:gpt-4o-mini", {})).toThrow(
			/OPENAI_API_KEY is not configured/,
		);
		expect(() => resolveModel("anthropic:claude-sonnet-4-5", {})).toThrow(
			/ANTHROPIC_API_KEY is not configured/,
		);
		expect(() => resolveModel("cloudflare-workers-ai:@cf/test", {})).toThrow(
			/AI binding is not configured/,
		);
		expect(() => resolveModel("cloudflare:@cf/test", {})).toThrow(
			/CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID are not configured/,
		);
		expect(() => resolveModel("unknown:model", {})).toThrow(/Unknown provider/);
	});

	it("resolves Workers AI binding models with optional AI Gateway id", () => {
		const fakeAi = { run: async () => ({}) } as never;
		const model = resolveModel(
			"cloudflare-workers-ai:@cf/moonshotai/kimi-k2.7-code",
			{
				AI: fakeAi,
				CLOUDFLARE_AI_GATEWAY_ID: "my-gateway",
			},
		);
		expect(model).toBeDefined();
	});
});
