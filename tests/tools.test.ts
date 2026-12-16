import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	createTools,
	type NoteStore,
	safeEval,
	scopeNoteStore,
	validatePublicHttpUrl,
} from "../packages/ai/src/tools";

const toolCtx = { toolCallId: "test-call", messages: [] };

function makeMemoryKv(): NoteStore & { raw: Map<string, string> } {
	const raw = new Map<string, string>();
	return {
		raw,
		async get(key) {
			return raw.get(key) ?? null;
		},
		async put(key, value) {
			raw.set(key, value);
		},
		async delete(key) {
			raw.delete(key);
		},
		async list(opts) {
			const prefix = opts?.prefix ?? "";
			return {
				keys: [...raw.keys()]
					.filter((name) => name.startsWith(prefix))
					.map((name) => ({ name })),
			};
		},
	};
}

describe("safeEval", () => {
	it("evaluates arithmetic expressions including leading/trailing whitespace", () => {
		expect(safeEval(" (1 + 2) * 3 ")).toBe(9);
		expect(safeEval("  -4.5 + 10 / 2  ")).toBe(0.5);
	});

	it("rejects unsafe tokens, division by zero, and excessive nesting", () => {
		expect(() => safeEval("1 / 0")).toThrow(/Division by zero/);
		expect(() => safeEval("process.exit(1)")).toThrow(/Only numbers/);
		const deep = `${"(".repeat(80)}1${")".repeat(80)}`;
		expect(() => safeEval(deep)).toThrow(/too deeply nested/);
	});
});

describe("validatePublicHttpUrl & webFetch", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("blocks non-HTTP(S), localhost, private IPs, IPv6 loopback, and metadata hosts", () => {
		const blocked = [
			"file:///etc/passwd",
			"ftp://example.com/a",
			"http://localhost:8787/health",
			"http://127.0.0.1/secret",
			"http://169.254.169.254/latest/meta-data/",
			"http://10.0.0.1/admin",
			"http://172.16.5.1/internal",
			"http://192.168.1.1/router",
			"http://[::1]/local",
			"http://[fd00::1]/ula",
			"http://2130706433/",
			"https://user:pass@example.com/",
		];
		for (const url of blocked) {
			expect(() => validatePublicHttpUrl(url), url).toThrow();
		}
		expect(validatePublicHttpUrl("https://example.com/docs").hostname).toBe(
			"example.com",
		);
	});

	it("streams bounded response bytes and blocks SSRF via redirect", async () => {
		const tools = createTools();

		// 1) Redirect to cloud metadata IP must be blocked
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: "http://169.254.169.254/latest/meta-data/" },
			}),
		);
		const ssrfRes = await tools.webFetch.execute?.(
			{ url: "https://example.com/redirect" },
			toolCtx,
		);
		expect(ssrfRes).toMatchObject({ ok: false });

		// 2) Large streaming payload is truncated cleanly without buffering unbounded data
		const bigChunk = new TextEncoder().encode("A".repeat(20_000));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bigChunk);
				controller.enqueue(bigChunk);
				controller.enqueue(bigChunk);
				controller.enqueue(bigChunk);
				controller.close();
			},
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(stream, { status: 200 }),
		);
		const okRes = await tools.webFetch.execute?.(
			{ url: "https://example.com/large" },
			toolCtx,
		);
		expect(okRes).toMatchObject({ ok: true });
		expect((okRes as { content: string }).content.length).toBe(8000);
	});
});

describe("notes tool & scopeNoteStore", () => {
	it("supports save, get, list, and delete with strict per-user KV isolation", async () => {
		const sharedKv = makeMemoryKv();
		const aliceTools = createTools(scopeNoteStore(sharedKv, "user:alice"));
		const bobTools = createTools(scopeNoteStore(sharedKv, "user:bob"));

		await aliceTools.notes.execute?.(
			{ action: "save", key: "plan", value: "Ship v2" },
			toolCtx,
		);
		await bobTools.notes.execute?.(
			{ action: "save", key: "secret", value: "Bob only" },
			toolCtx,
		);

		expect(
			await aliceTools.notes.execute?.({ action: "get", key: "plan" }, toolCtx),
		).toEqual({ ok: true, key: "plan", found: true, value: "Ship v2" });

		expect(
			await aliceTools.notes.execute?.(
				{ action: "get", key: "secret" },
				toolCtx,
			),
		).toEqual({ ok: true, key: "secret", found: false, value: null });

		expect(
			await aliceTools.notes.execute?.({ action: "list" }, toolCtx),
		).toEqual({ ok: true, keys: ["plan"] });

		expect(
			await aliceTools.notes.execute?.(
				{ action: "delete", key: "plan" },
				toolCtx,
			),
		).toEqual({ ok: true, deleted: "plan" });

		expect(
			await aliceTools.notes.execute?.({ action: "list" }, toolCtx),
		).toEqual({ ok: true, keys: [] });
		expect(await bobTools.notes.execute?.({ action: "list" }, toolCtx)).toEqual(
			{
				ok: true,
				keys: ["secret"],
			},
		);
	});

	it("does not leak in-memory notes across separate createTools() invocations", async () => {
		const first = createTools();
		const second = createTools();

		await first.notes.execute?.(
			{ action: "save", key: "ephemeral", value: "only-first" },
			toolCtx,
		);
		expect(
			await second.notes.execute?.(
				{ action: "get", key: "ephemeral" },
				toolCtx,
			),
		).toEqual({ ok: true, key: "ephemeral", found: false, value: null });
	});
});
