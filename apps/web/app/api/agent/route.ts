import { auth } from "@workspace/auth";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

/**
 * Server-side proxy to the Cloudflare Worker agent runtime.
 *
 * The browser calls this route (so the Worker URL + session token never leak
 * to the client). We forward the request body as a stream and pipe the
 * Worker's AI SDK UI-message stream straight back to `useChat`.
 */
export async function POST(req: NextRequest) {
	const session = await auth();
	if (!session?.user) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const cookieStore = await cookies();
	const token =
		cookieStore.get("authjs.session-token")?.value ??
		cookieStore.get("__Secure-authjs.session-token")?.value ??
		"";

	if (!token) {
		return Response.json({ error: "Missing session token" }, { status: 401 });
	}

	const workerBase = (
		process.env.NEXT_PUBLIC_WORKER_URL ?? "http://localhost:8787"
	).replace(/\/+$/, "");
	const workerUrl = `${workerBase}/v1/agent`;

	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
		},
		body: req.body,
		duplex: "half",
		signal: req.signal,
	};

	let upstream: Response;
	try {
		upstream = await fetch(workerUrl, init);
	} catch {
		if (req.signal.aborted) {
			return new Response(null, { status: 499 });
		}
		return Response.json(
			{ error: "Agent runtime is unreachable" },
			{ status: 502 },
		);
	}

	const headers = new Headers();
	headers.set(
		"content-type",
		upstream.headers.get("content-type") ?? "text/plain; charset=utf-8",
	);
	const streamHeader = upstream.headers.get("x-vercel-ai-ui-message-stream");
	if (streamHeader) {
		headers.set("x-vercel-ai-ui-message-stream", streamHeader);
	}
	headers.set(
		"cache-control",
		upstream.headers.get("cache-control") ?? "no-cache",
	);

	return new Response(upstream.body, {
		status: upstream.status,
		headers,
	});
}
