import { tool } from "ai";
import { z } from "zod";

/** Minimal structural shape of a Cloudflare KV namespace we use. */
export type NoteStore = {
	get(key: string): Promise<string | null>;
	put(key: string, value: string): Promise<unknown>;
	delete?(key: string): Promise<unknown>;
	list(opts?: { prefix?: string }): Promise<{ keys: { name: string }[] }>;
};

const MAX_EVAL_DEPTH = 64;
const MAX_FETCH_BYTES = 64 * 1024;
const MAX_FETCH_CHARS = 8000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

/**
 * Wrap a NoteStore with a key prefix so each user's notes are strictly
 * isolated inside a shared Cloudflare KV namespace.
 */
export function scopeNoteStore(store: NoteStore, prefix: string): NoteStore {
	const safePrefix = prefix.endsWith(":") ? prefix : `${prefix}:`;
	return {
		get(key: string) {
			return store.get(`${safePrefix}${key}`);
		},
		put(key: string, value: string) {
			return store.put(`${safePrefix}${key}`, value);
		},
		delete(key: string) {
			return store.delete
				? store.delete(`${safePrefix}${key}`)
				: Promise.resolve();
		},
		async list(opts?: { prefix?: string }) {
			const subPrefix = opts?.prefix ?? "";
			const listed = await store.list({ prefix: `${safePrefix}${subPrefix}` });
			return {
				keys: listed.keys
					.filter((k) => k.name.startsWith(safePrefix))
					.map((k) => ({ name: k.name.slice(safePrefix.length) })),
			};
		},
	};
}

function isBlockedIpv4(host: string): boolean {
	// Reject decimal/hex/octal single-int or dotted IPv4 encodings cleanly
	const parts = host.split(".");
	if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) {
		return false;
	}
	const octets = parts.map(Number);
	if (octets.some((n) => n < 0 || n > 255)) return true;
	const [a, b] = octets as [number, number, number, number];
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a >= 224) return true;
	return false;
}

function isBlockedHost(rawHostname: string): boolean {
	const host = rawHostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (!host) return true;

	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host === "metadata.google.internal" ||
		host === "metadata"
	) {
		return true;
	}

	// Single-number IPv4 tricks (e.g. http://2130706433 or 0x7f000001)
	if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) {
		return true;
	}

	if (isBlockedIpv4(host)) return true;

	// IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped
	if (host.includes(":")) {
		if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
			return true;
		}
		if (
			host.startsWith("fc") ||
			host.startsWith("fd") ||
			host.startsWith("fe8") ||
			host.startsWith("fe9") ||
			host.startsWith("fea") ||
			host.startsWith("feb") ||
			host.startsWith("::ffff:")
		) {
			return true;
		}
		// Reject any embedded IPv4 address inside IPv6
		const lastSegment = host.slice(host.lastIndexOf(":") + 1);
		if (lastSegment.includes(".") && isBlockedIpv4(lastSegment)) {
			return true;
		}
	}

	return false;
}

/**
 * Validate that a URL is public HTTP(S) and does not target localhost,
 * private networks, loopback, or cloud metadata endpoints.
 */
export function validatePublicHttpUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error("Invalid URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Only http:// and https:// URLs are allowed");
	}
	if (parsed.username || parsed.password) {
		throw new Error("URLs with embedded credentials are not allowed");
	}
	if (isBlockedHost(parsed.hostname)) {
		throw new Error(
			"Fetching local, private, or metadata addresses is not allowed",
		);
	}
	return parsed;
}

async function readBoundedText(
	res: Response,
	maxBytes: number,
): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let totalBytes = 0;
	let out = "";

	try {
		while (totalBytes < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			const remaining = maxBytes - totalBytes;
			const slice =
				value.byteLength > remaining ? value.subarray(0, remaining) : value;
			out += decoder.decode(slice, { stream: true });
			totalBytes += slice.byteLength;
			if (totalBytes >= maxBytes) {
				await reader.cancel();
				break;
			}
		}
		out += decoder.decode();
	} finally {
		reader.releaseLock();
	}

	return out;
}

async function fetchPublicText(
	initialUrl: string,
	abortSignal?: AbortSignal,
): Promise<{
	finalUrl: string;
	status: number;
	ok: boolean;
	content?: string;
	error?: string;
}> {
	let current = validatePublicHttpUrl(initialUrl);

	for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
		const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const signal = abortSignal
			? AbortSignal.any([abortSignal, timeoutSignal])
			: timeoutSignal;

		const res = await fetch(current.toString(), {
			headers: { "user-agent": "ai-agent-playground/1.0" },
			redirect: "manual",
			signal,
		});

		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get("location");
			if (!location) {
				return {
					finalUrl: current.toString(),
					status: res.status,
					ok: false,
					error: `HTTP ${res.status}`,
				};
			}
			if (hops === MAX_REDIRECTS) {
				return {
					finalUrl: current.toString(),
					status: res.status,
					ok: false,
					error: "Too many redirects",
				};
			}
			current = validatePublicHttpUrl(new URL(location, current).toString());
			continue;
		}

		if (!res.ok) {
			return {
				finalUrl: current.toString(),
				status: res.status,
				ok: false,
				error: `HTTP ${res.status}`,
			};
		}

		const text = await readBoundedText(res, MAX_FETCH_BYTES);
		return {
			finalUrl: current.toString(),
			status: res.status,
			ok: true,
			content: text.slice(0, MAX_FETCH_CHARS),
		};
	}

	return {
		finalUrl: current.toString(),
		status: 0,
		ok: false,
		error: "Too many redirects",
	};
}

/**
 * Safe recursive-descent math parser.
 * Supports: +, -, *, /, parentheses, unary minus, decimals.
 * Does NOT use eval/Function — safe for Cloudflare Workers.
 */
export function safeEval(expr: string): number {
	const trimmed = expr.trim();
	const cleaned = trimmed.replace(/[^0-9+\-*/().\s]/g, "");
	if (!trimmed || cleaned !== trimmed) {
		throw new Error("Only numbers and + - * / ( ) are allowed");
	}

	let pos = 0;
	let depth = 0;
	const src = cleaned.replace(/\s+/g, "");

	function parseExpr(): number {
		let left = parseTerm();
		while (pos < src.length && (src[pos] === "+" || src[pos] === "-")) {
			const op = src[pos];
			pos++;
			const right = parseTerm();
			left = op === "+" ? left + right : left - right;
		}
		return left;
	}

	function parseTerm(): number {
		let left = parseFactor();
		while (pos < src.length && (src[pos] === "*" || src[pos] === "/")) {
			const op = src[pos];
			pos++;
			const right = parseFactor();
			if (op === "/") {
				if (right === 0) throw new Error("Division by zero");
				left = left / right;
			} else {
				left = left * right;
			}
		}
		return left;
	}

	function parseFactor(): number {
		if (++depth > MAX_EVAL_DEPTH) {
			throw new Error("Expression is too deeply nested");
		}
		try {
			// Unary minus
			if (src[pos] === "-") {
				pos++;
				return -parseFactor();
			}
			// Unary plus
			if (src[pos] === "+") {
				pos++;
				return parseFactor();
			}
			// Parenthesised sub-expression
			if (src[pos] === "(") {
				pos++; // skip '('
				const val = parseExpr();
				if (src[pos] !== ")") throw new Error("Missing closing parenthesis");
				pos++; // skip ')'
				return val;
			}
			// Number literal (integer or decimal)
			const start = pos;
			while (pos < src.length) {
				const ch = src[pos];
				if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ".")) {
					break;
				}
				pos++;
			}
			if (pos === start) throw new Error("Unexpected token");
			const value = Number(src.slice(start, pos));
			if (!Number.isFinite(value)) throw new Error("Invalid number");
			return value;
		} finally {
			depth--;
		}
	}

	const result = parseExpr();
	if (pos !== src.length)
		throw new Error("Unexpected characters after expression");
	if (!Number.isFinite(result)) throw new Error("Invalid expression");
	return result;
}

/**
 * Build the tool set used by agents. Pass a Cloudflare KV binding to persist
 * notes; without one an isolated per-invocation in-memory store is used.
 */
export function createTools(kv?: NoteStore, abortSignal?: AbortSignal) {
	const localMemory = new Map<string, string>();
	const notes: NoteStore = kv ?? {
		async get(key: string) {
			return localMemory.get(key) ?? null;
		},
		async put(key: string, value: string) {
			localMemory.set(key, value);
		},
		async delete(key: string) {
			localMemory.delete(key);
		},
		async list(opts?: { prefix?: string }) {
			const prefix = opts?.prefix ?? "";
			return {
				keys: [...localMemory.keys()]
					.filter((name) => name.startsWith(prefix))
					.map((name) => ({ name })),
			};
		},
	};

	return {
		calculator: tool({
			description:
				"Evaluate a basic arithmetic expression (+, -, *, /, parentheses).",
			inputSchema: z.object({
				expression: z.string().describe("e.g. (1 + 2) * 3"),
			}),
			execute: async ({ expression }) => {
				const result = safeEval(expression);
				return { expression, result };
			},
		}),
		webFetch: tool({
			description:
				"Fetch a public HTTP(S) URL and return its readable text content (truncated).",
			inputSchema: z.object({
				url: z.string().url(),
			}),
			execute: async ({ url }) => {
				try {
					const res = await fetchPublicText(url, abortSignal);
					if (!res.ok) {
						return {
							url: res.finalUrl,
							ok: false,
							error: res.error ?? `HTTP ${res.status}`,
						};
					}
					return { url: res.finalUrl, ok: true, content: res.content ?? "" };
				} catch (err) {
					return {
						url,
						ok: false,
						error: err instanceof Error ? err.message : "Failed to fetch URL",
					};
				}
			},
		}),
		notes: tool({
			description:
				"Save, recall, list, or delete user notes/memory. Actions: 'save' (key + value), 'get' (key), 'delete' (key), 'list'.",
			inputSchema: z.object({
				action: z.enum(["save", "get", "delete", "list"]),
				key: z.string().optional(),
				value: z.string().optional(),
			}),
			execute: async ({ action, key, value }) => {
				if (action === "save") {
					if (!key) return { ok: false, error: "key is required" };
					await notes.put(key, value ?? "");
					return { ok: true, saved: key };
				}
				if (action === "get") {
					if (!key) return { ok: false, error: "key is required" };
					const stored = await notes.get(key);
					return { ok: true, key, found: stored !== null, value: stored };
				}
				if (action === "delete") {
					if (!key) return { ok: false, error: "key is required" };
					if (notes.delete) {
						await notes.delete(key);
					}
					return { ok: true, deleted: key };
				}
				const listed = await notes.list();
				return { ok: true, keys: listed.keys.map((k) => k.name) };
			},
		}),
	};
}

export type AgentTools = ReturnType<typeof createTools>;
