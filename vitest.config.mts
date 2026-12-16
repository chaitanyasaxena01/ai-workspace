import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@workspace/ai/agents": path.resolve("packages/ai/src/agents.ts"),
			"@workspace/ai/providers": path.resolve("packages/ai/src/providers.ts"),
			"@workspace/ai/tools": path.resolve("packages/ai/src/tools.ts"),
			"@workspace/ai": path.resolve("packages/ai/src/index.ts"),
			"@workspace/auth/session": path.resolve("packages/auth/src/session.ts"),
			"@workspace/env": path.resolve("packages/env/src/index.ts"),
		},
	},
	test: {
		environment: "node",
		include: ["tests/**/*.test.ts"],
	},
});
