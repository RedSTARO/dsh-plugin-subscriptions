import z from "@deepseek-ai/schemastery";
import * as llm from "@deepseek-ai/dsh-llm";
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, LlmAdapter, LlmError, QUOTA_EXCEEDED_CODE, ReasoningEffortId, attributionHeaders, errorChain, isContextWindowExceededError, isQuotaExceededError, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual, webcrypto } from "node:crypto";
import { ProxyAgent, fetch as fetch$1 } from "undici";
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import { WebError } from "@deepseek-ai/dsh-web";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { ApiKeyStore, installApiKeyRpc } from "./api-key-store.js";
import { installApiKeyAdapters } from "./api-key-adapter.js";
import { globalUsage } from "./dsh-usage.js";

//#region src/auth/pkce.ts
/**
* Base64url-encode without padding.
* @param buffer - raw bytes.
* @returns the RFC 4648 §5 encoding.
*/
function base64url(buffer) {
	return buffer.toString("base64url");
}
/**
* Mint a fresh PKCE pair (32-byte verifier, S256 challenge).
* @returns the pair for one authorization attempt.
*/
function createPkce() {
	const verifier = base64url(randomBytes(32));
	return {
		verifier,
		challenge: base64url(createHash("sha256").update(verifier).digest())
	};
}
/**
* Mint a URL-safe random token (default 16 bytes) for OAuth `state`.
* @param bytes - entropy length.
* @returns base64url-encoded random bytes.
*/
function randomToken(bytes = 32) {
	return base64url(randomBytes(bytes));
}
/**
* Mint lowercase-hex random bytes for an OAuth `nonce`.
* @param bytes - entropy length; the hex string is twice as long.
* @returns hex-encoded random bytes.
*/
function randomHex(bytes = 8) {
	return randomBytes(bytes).toString("hex");
}

//#endregion
//#region src/auth/oauth-flow.ts
/** Default attempt lifetime: three minutes for the user to complete login. */
const DEFAULT_FLOW_TIMEOUT_MS = 18e4;
const SUCCESS_PAGE = "<!doctype html><html><head><meta charset=\"utf-8\"><title>Login successful</title></head><body style=\"font-family:sans-serif\"><h1>Login successful</h1><p>You can close this tab and return to DeepSeek Harness.</p></body></html>";
function failurePage(detail) {
	return `<!doctype html><html><head><meta charset="utf-8"><title>Login failed</title></head><body style="font-family:sans-serif"><h1>Login failed</h1><p>${detail.replace(/[<>&]/g, "")}</p></body></html>`;
}
/**
* Loopback addresses one listen host covers. `localhost` resolves to ::1 or
* 127.0.0.1 depending on the client, and Node binds exactly one of them per
* listen call — a browser picking the other family gets connection-refused
* and the login times out, so both families must serve the callback.
*/
function listenHosts(host) {
	return host === "localhost" ? ["127.0.0.1", "::1"] : [host];
}
/** True when the address family does not exist on this machine (safe to skip), unlike a taken port. */
function familyUnavailable(error) {
	const code = error.code;
	return code === "EADDRNOTAVAIL" || code === "EPROTONOSUPPORT";
}
/**
* Listen on the first port of the spec free on every loopback family;
* rejects when every port fails. Ephemeral ports (0) are retried so each
* family can be re-bound onto the first family's assigned port.
*/
async function listen(handler, spec) {
	const hosts = listenHosts(spec.host);
	const candidates = spec.ports.flatMap((port) => port === 0 ? [
		0,
		0,
		0
	] : [port]);
	let lastError;
	for (const candidate of candidates) {
		const servers = [];
		let port = candidate;
		let unusable = false;
		for (const host of hosts) {
			const server = createServer(handler);
			try {
				await new Promise((resolve, reject) => {
					const onError = (error) => reject(error);
					server.once("error", onError);
					server.listen(port, host, () => {
						server.removeListener("error", onError);
						resolve();
					});
				});
				const address = server.address();
				if (address === null) throw new Error(`callback server on ${host}:${port} has no address`);
				if (port === 0) port = address.port;
				servers.push(server);
			} catch (error) {
				server.close();
				if (familyUnavailable(error)) continue;
				lastError = error;
				unusable = true;
				break;
			}
		}
		if (unusable || servers.length === 0) {
			for (const server of servers) server.close();
			continue;
		}
		return {
			servers,
			port
		};
	}
	throw lastError instanceof Error ? lastError : /* @__PURE__ */ new Error(`callback server could not listen on ${spec.host} (ports ${spec.ports.join(", ")})`);
}
/**
* Own the set of in-flight login attempts, keyed by provider. One attempt per
* provider at a time; an attempt removes itself when it settles.
*/
var OAuthFlowManager = class {
	attempts = /* @__PURE__ */ new Map();
	/**
	* Whether a login attempt is running for one provider.
	* @param provider - the provider route.
	* @returns true while an attempt is waiting for its code.
	*/
	isBusy(provider) {
		return this.attempts.has(provider);
	}
	/**
	* The pending attempt for one provider, when any.
	* @param provider - the provider route.
	* @returns the in-flight attempt, or `undefined`.
	*/
	pending(provider) {
		return this.attempts.get(provider);
	}
	/**
	* Start a login attempt: mint PKCE/state, open the loopback callback
	* server, and build the authorize URL.
	* @param provider - the provider route (one attempt at a time).
	* @param spec - static flow facts for this provider.
	* @returns the live attempt; its `waitCode()` settles the login.
	* @throws when an attempt is already running or no callback port is free.
	*/
	async start(provider, spec) {
		if (this.attempts.has(provider)) throw new Error(`a ${provider} login attempt is already in progress`);
		const input = {
			redirectUri: "",
			state: randomToken(32),
			pkce: createPkce(),
			nonce: randomHex(32)
		};
		const timeoutMs = spec.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;
		let resolveCode;
		let rejectCode;
		const codePromise = new Promise((resolve, reject) => {
			resolveCode = resolve;
			rejectCode = reject;
		});
		let settled = false;
		let timer;
		let servers = [];
		const handler = (request, response) => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (url.pathname !== spec.callbackPath) {
				response.writeHead(404, { "content-type": "text/plain" });
				response.end("not found");
				return;
			}
			const matchingState = url.searchParams.get("state") === input.state;
			if (!matchingState && spec.requireCallbackState) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("state mismatch");
				return;
			}
			const errorDescription = url.searchParams.get("error_description") ?? url.searchParams.get("error");
			if (errorDescription !== null) {
				const detail = spec.requireCallbackState ? "Google sign-in was denied or cancelled. Start sign-in again." : errorDescription;
				response.writeHead(200, { "content-type": "text/html" });
				response.end(failurePage(detail));
				settle(/* @__PURE__ */ new Error(`authorization failed: ${detail}`));
				return;
			}
			if (!matchingState) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("state mismatch");
				return;
			}
			const code = url.searchParams.get("code");
			if (code === null || code.length === 0) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("missing authorization code");
				return;
			}
			response.writeHead(200, { "content-type": "text/html" });
			response.end(SUCCESS_PAGE);
			settle(void 0, code);
		};
		const settle = (error, code) => {
			if (settled) return;
			settled = true;
			if (timer !== void 0) clearTimeout(timer);
			for (const server of servers) {
				server.close();
				server.closeAllConnections();
			}
			this.attempts.delete(provider);
			if (error !== void 0) rejectCode(error);
			else if (code !== void 0) resolveCode(code);
		};
		const bound = await listen(handler, spec.listen);
		servers = bound.servers;
		input.redirectUri = `http://${spec.listen.host}:${bound.port}${spec.callbackPath}`;
		timer = setTimeout(() => {
			settle(/* @__PURE__ */ new Error(`login timed out after ${Math.round(timeoutMs / 1e3)}s`));
		}, timeoutMs);
		timer.unref();
		const attempt = {
			authorizeUrl: spec.buildAuthorizeUrl(input),
			redirectUri: input.redirectUri,
			pkce: input.pkce,
			state: input.state,
			nonce: input.nonce,
			waitCode: () => codePromise,
			manual(rawInput) {
				if (settled) throw new Error(`the ${provider} login attempt already finished`);
				const trimmed = rawInput.trim();
				let code;
				let pastedState;
				if (/^https?:\/\//i.test(trimmed)) {
					const url = new URL(trimmed);
					if (spec.requireCallbackState && url.origin + url.pathname !== input.redirectUri) throw new Error("Paste the full callback URL for this sign-in attempt");
					code = url.searchParams.get("code") ?? void 0;
					pastedState = url.searchParams.get("state") ?? void 0;
				} else if (!spec.requireCallbackState && trimmed.includes("code=")) {
					const params = new URLSearchParams(trimmed);
					code = params.get("code") ?? void 0;
					pastedState = params.get("state") ?? void 0;
				} else if (trimmed.length > 0 && !/\s/.test(trimmed)) code = trimmed;
				if (code === void 0 || code.length === 0) throw new Error("no authorization code found in the pasted input");
				if ((spec.requireCallbackState || pastedState !== void 0) && pastedState !== input.state) throw new Error("state mismatch: the pasted URL belongs to a different login attempt");
				settle(void 0, code);
			},
			cancel() {
				settle(/* @__PURE__ */ new Error("login cancelled"));
			}
		};
		this.attempts.set(provider, attempt);
		return attempt;
	}
};

//#endregion
//#region src/json-text.ts
/** Read plugin-owned JSON saved with or without a leading UTF-8 byte order mark. */
function parseJsonText(text) {
	return JSON.parse(text.charCodeAt(0) === 65279 ? text.slice(1) : text);
}

//#endregion
//#region src/http.ts
/**
* undici's own fetch, typed to the DOM fetch signature: its bundled types are
* stricter (Request requires `duplex`, `RequestInit.body` is non-null) and
* incompatible with the DOM shapes the provider code passes. The runtime
* object is the same Web-fetch implementation Node uses.
*/
const dispatchFetch = fetch$1;
/** Destination the `proxyTest` endpoint probes when none is given. */
const DEFAULT_PROXY_TEST_URL = "https://api.x.ai/v1/models";
/** Probe deadline; a hung proxy must not pin the Settings dialog forever. */
const DEFAULT_PROXY_TEST_TIMEOUT_MS = 15e3;
/**
* Minimum per-address connect attempt budget for Node's Happy Eyeballs
* (`net.autoSelectFamilyAttemptTimeout`). Node's default is 250ms, which is
* shorter than one TCP handshake to Cloudflare-fronted hosts (registry.npmjs.org,
* chatgpt.com) on a high-latency link: every address then fails with
* ETIMEDOUT and the whole fetch dies even though curl succeeds.
*/
const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 1500;
/**
* Raise the process-wide Happy Eyeballs attempt timeout to at least `minMs`.
* Never lowers a host-configured value. The setting is per process (there is
* no per-dispatcher knob that survives the host's global dispatcher), so the
* plugin restores the previous value on dispose.
* @param minMs - the floor to enforce.
* @returns the value in effect before the call.
*/
function ensureConnectAttemptTimeout(minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS) {
	const previous = getDefaultAutoSelectFamilyAttemptTimeout();
	if (previous < minMs) setDefaultAutoSelectFamilyAttemptTimeout(minMs);
	return previous;
}
/** Restore a value captured by {@link ensureConnectAttemptTimeout}. */
function restoreConnectAttemptTimeout(previous) {
	setDefaultAutoSelectFamilyAttemptTimeout(previous);
}
/** Disabled configuration: the module state before the first load. */
const DISABLED = {
	enabled: false,
	url: "",
	bypass: []
};
/** Current config; updated by every load/apply/save. */
let current$1 = DISABLED;
/** The live dispatcher, or undefined when proxies are off/errored. */
let agent;
/** Last load/apply failure, surfaced by the config view. */
let configError;
/** One lazy load of the on-disk config (module-import cheap; file read once). */
let ready$1;
/** Absolute path of the proxy config file. */
function proxyFilePath() {
	return dshHomePath("plugins", "subscriptions", "proxy.json");
}
/** The message of a thrown value, for warnings and error results. */
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Flatten a fetch failure into a readable message: undici wraps the true
* cause (`connect ECONNREFUSED ...`) behind a bare "fetch failed", so walk
* the cause chain and append each distinct layer (up to four, cycle-safe).
* A hostname resolving to several addresses (e.g. `localhost` → ::1 and
* 127.0.0.1) fails as an `AggregateError` with an empty message, so its
* per-address `errors` entries are folded in too.
*/
function describeFetchError(error) {
	const parts = [];
	let node = error;
	for (let depth = 0; depth < 4 && node !== void 0 && node !== null; depth += 1) {
		const layer = node;
		if (Array.isArray(layer.errors)) for (const child of layer.errors) {
			const childText = child instanceof Error && child.message !== "" ? child.message : String(child);
			if (childText !== "" && !parts.includes(childText)) parts.push(childText);
		}
		let text = layer instanceof Error ? layer.message : String(node);
		const code = layer.code;
		if (typeof code === "string" && code !== "") {
			if (text === "") text = code;
			else if (!text.includes(code)) text = `${text} (${code})`;
		}
		if (text !== "" && !parts.includes(text)) parts.push(text);
		const next = layer.cause;
		if (next === void 0 || next === null || next === node) break;
		node = next;
	}
	return parts.join(" → ");
}
function withError(error) {
	configError = errorMessage(error);
}
/**
* Parse and validate a proxy URL. Only HTTP(S) proxies are supported because
* the undici dispatcher speaks CONNECT over HTTP; socks5 is not supported.
* @param raw - the URL the user configured.
* @returns the parsed URL (credentials attached by the caller).
*/
function parseProxyUrl(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`proxy URL "${raw}" is not a valid URL`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`proxy URL must use the http:// or https:// scheme (got "${raw}")`);
	if (url.hostname === "") throw new Error("proxy URL must include a host");
	return url;
}
/**
* Whether a request hostname bypasses the proxy.
* @param hostname - the request's hostname.
* @param entries - configured bypass entries: exact host, plain suffix
*   (`example.com` also matches `api.example.com`), or `*.example.com`.
*/
function matchesBypass(hostname, entries) {
	const host = hostname.toLowerCase();
	for (const raw of entries) {
		let entry = raw.trim().toLowerCase();
		if (entry === "") continue;
		if (entry.includes("://")) try {
			entry = new URL(entry).hostname;
		} catch {
			continue;
		}
		entry = entry.replace(/:\d+$/, "");
		if (entry === "" || entry === "*") continue;
		if (entry.startsWith("*.")) {
			if (host.endsWith(entry.slice(1))) return true;
		} else if (host === entry || host.endsWith(`.${entry}`)) return true;
	}
	return false;
}
/** Validate and normalize one config (throws with a user-facing message). */
function normalizeConfig(input) {
	const url = input.url.trim();
	if (input.enabled && url === "") throw new Error("a proxy URL is required when the proxy is enabled");
	if (url !== "") parseProxyUrl(url);
	const bypass = Array.from(new Set((input.bypass ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "")));
	return {
		enabled: input.enabled,
		url,
		...input.username !== void 0 && input.username !== "" ? { username: input.username.trim() } : {},
		...input.password !== void 0 && input.password !== "" && input.password !== null ? { password: input.password } : {},
		bypass
	};
}
/** Build the undici agent for a config (throws on an unusable URL). */
function buildAgent(cfg) {
	if (!cfg.enabled || cfg.url === "") return void 0;
	const url = parseProxyUrl(cfg.url);
	if (cfg.username !== void 0) url.username = cfg.username;
	if (cfg.password !== void 0) url.password = cfg.password;
	return new ProxyAgent(url.toString());
}
/** Swap in a config and its agent; a failed agent falls back to host routing. */
async function applyConfig(cfg) {
	let next;
	if (cfg !== void 0) {
		configError = void 0;
		try {
			next = buildAgent(cfg);
		} catch (error) {
			withError(error);
			next = void 0;
		}
		current$1 = cfg;
	}
	const previous = agent;
	agent = next;
	if (previous !== void 0) previous.close().catch(() => void 0);
}
/** Read the on-disk config. A missing file is the disabled default. */
async function loadConfigFile(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return {
			...DISABLED,
			bypass: []
		};
		throw error;
	}
	let parsed;
	try {
		parsed = parseJsonText(text);
	} catch {
		throw new Error(`subscriptions proxy config at ${path} is not valid JSON; fix or delete the file`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("subscriptions proxy config must be a JSON object");
	const record$1 = parsed;
	const enabled = record$1.enabled === true;
	const url = typeof record$1.url === "string" ? record$1.url : "";
	const username = typeof record$1.username === "string" ? record$1.username : void 0;
	const password = typeof record$1.password === "string" ? record$1.password : void 0;
	const bypass = Array.isArray(record$1.bypass) ? record$1.bypass.filter((entry) => typeof entry === "string") : [];
	return normalizeConfig({
		enabled,
		url,
		...username === void 0 ? {} : { username },
		...password === void 0 ? {} : { password },
		bypass
	});
}
/** Resolve the module state once from disk; failures disable the proxy. */
async function ensureReady$1() {
	ready$1 ??= loadConfigFile(proxyFilePath()).then(async (cfg) => {
		await applyConfig(cfg);
		return current$1;
	}, async (error) => {
		withError(error);
		await applyConfig(void 0);
		return current$1;
	});
	return ready$1;
}
/** Persist a config atomically with owner-only permissions, then apply it. */
async function persistConfig(cfg, path) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 384 });
		await chmod(tmp, 384);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}
/**
* Current proxy config as served to the client (secrets omitted).
* @returns the view; {@link ProxyConfigView.error} carries the last
*   load/apply failure when the stored config is unusable.
*/
async function proxyGetConfig() {
	await ensureReady$1();
	return {
		enabled: current$1.enabled,
		url: current$1.url,
		...current$1.username === void 0 ? {} : { username: current$1.username },
		passwordSet: current$1.password !== void 0 && current$1.password !== "",
		bypass: [...current$1.bypass],
		...configError === void 0 ? {} : { error: configError }
	};
}
/**
* Validate, persist, and apply one proxy config. A `password` of `undefined`
* keeps the stored value; `null` or `''` clears it.
* @param input - the client's payload.
* @returns the resulting view (secrets omitted).
*/
async function proxySetConfig(input) {
	await ensureReady$1();
	const password = input.password === void 0 ? current$1.password : input.password === null || input.password === "" ? void 0 : input.password;
	const next = normalizeConfig({
		enabled: input.enabled,
		url: input.url,
		...input.username === void 0 ? {} : { username: input.username },
		...password === void 0 ? {} : { password },
		bypass: input.bypass ?? current$1.bypass
	});
	await persistConfig(next, proxyFilePath());
	await applyConfig(next);
	return proxyGetConfig();
}
/**
* The fetch caller all subscription code uses: routes through the configured
* proxy unless the host bypasses it. Identity-passthrough otherwise: the host
* may itself route global fetch through an environment-configured proxy.
*
* Proxied requests run on undici's own fetch (not the global one) so the
* ProxyAgent dispatcher always comes from the same undici build the request
* is issued with — a mismatched dispatcher can be silently ignored by the
* host's global fetch.
*/
async function proxiedFetch(input, init = {}) {
	await ensureReady$1();
	let dispatcher;
	if (current$1.enabled && agent !== void 0) {
		let hostname = "";
		try {
			hostname = (typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url)).hostname;
		} catch {
			hostname = "";
		}
		if (!matchesBypass(hostname, current$1.bypass)) dispatcher = agent;
	}
	if (dispatcher === void 0) return fetch(input, init);
	return dispatchFetch(input, {
		...init,
		dispatcher
	});
}
/**
* Probe a destination through a proxy, answering with the HTTP status or a
* flattened transport error. The probe uses `draft` when given (the dialog's
* current inputs, without saving) and the stored config otherwise.
* @param target - `http(s)` URL to fetch; defaults to {@link DEFAULT_PROXY_TEST_URL}.
* @param draft - unsaved proxy inputs to test; absent means the stored config.
* @returns the result; any HTTP status counts as a successful connection,
*   only a transport failure is an error.
*/
async function proxyTestConnection(target = DEFAULT_PROXY_TEST_URL, draft) {
	let parsed;
	try {
		parsed = new URL(target);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return {
			ok: false,
			viaProxy: false,
			error: `test destination must be http or https (got "${parsed.protocol}//")`
		};
	} catch (error) {
		return {
			ok: false,
			viaProxy: false,
			error: errorMessage(error)
		};
	}
	await ensureReady$1();
	let probeAgent;
	let viaProxy;
	let closeProbe = false;
	if (draft !== void 0) try {
		probeAgent = buildAgent(normalizeConfig({
			enabled: true,
			url: draft.url,
			...draft.username === void 0 || draft.username === "" ? {} : { username: draft.username },
			...draft.password === void 0 || draft.password === "" ? {} : { password: draft.password },
			bypass: []
		}));
		viaProxy = probeAgent !== void 0;
		closeProbe = true;
	} catch (error) {
		return {
			ok: false,
			viaProxy: false,
			error: errorMessage(error)
		};
	}
	else {
		viaProxy = current$1.enabled && agent !== void 0 && !matchesBypass(parsed.hostname, current$1.bypass);
		probeAgent = viaProxy ? agent : void 0;
	}
	const started = Date.now();
	try {
		const init = probeAgent !== void 0 ? {
			method: "GET",
			dispatcher: probeAgent,
			signal: AbortSignal.timeout(DEFAULT_PROXY_TEST_TIMEOUT_MS)
		} : {
			method: "GET",
			signal: AbortSignal.timeout(DEFAULT_PROXY_TEST_TIMEOUT_MS)
		};
		const response = probeAgent !== void 0 ? await dispatchFetch(parsed.toString(), init) : await fetch(parsed.toString(), init);
		response.arrayBuffer().catch(() => void 0);
		return {
			ok: true,
			viaProxy,
			status: response.status,
			latencyMs: Date.now() - started
		};
	} catch (error) {
		return {
			ok: false,
			viaProxy,
			latencyMs: Date.now() - started,
			error: describeFetchError(error)
		};
	} finally {
		if (closeProbe && probeAgent !== void 0) await probeAgent.close().catch(() => void 0);
	}
}

//#endregion
//#region src/auth/device-flow.ts
/** Default poll interval when the device-code response omits one. */
const DEFAULT_INTERVAL_SEC = 5;
/** Default device-code lifetime when the response omits one (GitHub: 15 minutes). */
const DEFAULT_EXPIRES_IN_SEC = 900;
/** Transport attempts for one device-code request. */
const DEVICE_CODE_ATTEMPTS = 3;
/** Base backoff between device-code attempts; grows linearly per retry. */
const DEVICE_CODE_BACKOFF_MS = 400;
/** Consecutive transport failures a poll may survive before the login fails. */
const POLL_TRANSPORT_ATTEMPTS = 5;
/** Sleep for `ms`, rejecting early when the signal aborts. */
function sleep$2(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
/** Sleep without a cancellation signal (used before an attempt exists). */
function wait(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}
/**
* Request a device code, retrying transport failures.
*
* A device-code request is not idempotent: every call mints a new code. A retry
* is therefore only safe when the transport failed before any response arrived,
* which is exactly when `fetch` rejects. Any response — success or an HTTP error
* — ends the retries so a slow network cannot orphan issued codes.
* @param fetchFn - fetch implementation (injected by tests).
* @param spec - the flow facts for this provider.
* @returns the device-code response, once one arrives.
*/
async function requestDeviceCode(fetchFn, spec) {
	for (let attempt = 1;; attempt += 1) try {
		return await fetchFn(spec.deviceCodeUrl, {
			method: "POST",
			headers: {
				"accept": "application/json",
				"content-type": "application/x-www-form-urlencoded"
			},
			body: new URLSearchParams({
				client_id: spec.clientId,
				scope: spec.scope
			}).toString()
		});
	} catch (error) {
		if (attempt >= DEVICE_CODE_ATTEMPTS) throw error;
		await wait(DEVICE_CODE_BACKOFF_MS * attempt);
	}
}
/**
* Own the set of in-flight device-flow attempts, keyed by provider. One
* attempt per provider at a time; an attempt removes itself when it settles.
*/
var DeviceFlowManager = class {
	attempts = /* @__PURE__ */ new Map();
	/**
	* Whether a device-flow attempt is running for one provider.
	* @param provider - the provider route.
	* @returns true while an attempt is polling.
	*/
	isBusy(provider) {
		return this.attempts.has(provider);
	}
	/**
	* The pending attempt for one provider, when any.
	* @param provider - the provider route.
	* @returns the in-flight attempt, or `undefined`.
	*/
	pending(provider) {
		return this.attempts.get(provider);
	}
	/**
	* Start a device-flow attempt: request a device code, then poll the token
	* endpoint in the background of `waitToken`.
	* @param provider - the provider route (one attempt at a time).
	* @param spec - static flow facts for this provider.
	* @returns the live attempt; its `waitToken()` settles the login.
	* @throws when an attempt is already running or the device-code request fails.
	*/
	async start(provider, spec) {
		if (this.attempts.has(provider)) throw new Error(`a ${provider} login attempt is already in progress`);
		const fetchFn = spec.fetchFn ?? proxiedFetch;
		const response = await requestDeviceCode(fetchFn, spec);
		if (!response.ok) throw new Error(`${provider} device-code request failed (HTTP ${String(response.status)})`);
		const wire = await response.json();
		if (typeof wire.device_code !== "string" || wire.device_code.length === 0 || typeof wire.user_code !== "string" || wire.user_code.length === 0 || typeof wire.verification_uri !== "string" || wire.verification_uri.length === 0) throw new Error(`${provider} device-code response is missing device_code/user_code/verification_uri`);
		const intervalSec = typeof wire.interval === "number" && wire.interval > 0 ? wire.interval : DEFAULT_INTERVAL_SEC;
		const expiresInSec = typeof wire.expires_in === "number" && wire.expires_in > 0 ? wire.expires_in : DEFAULT_EXPIRES_IN_SEC;
		const controller = new AbortController();
		let resolveToken;
		let rejectToken;
		const tokenPromise = new Promise((resolve, reject) => {
			resolveToken = resolve;
			rejectToken = reject;
		});
		tokenPromise.catch(() => void 0);
		const settle = (error, token) => {
			if (this.attempts.get(provider) !== attempt) return;
			this.attempts.delete(provider);
			if (error !== void 0) rejectToken(error);
			else if (token !== void 0) resolveToken(token);
		};
		const poll = async () => {
			let intervalMs = intervalSec * 1e3;
			let transportFailures = 0;
			const deadline = Date.now() + expiresInSec * 1e3;
			while (true) {
				await sleep$2(intervalMs, controller.signal);
				if (Date.now() >= deadline) {
					settle(/* @__PURE__ */ new Error(`login timed out after ${String(Math.round(expiresInSec))}s`));
					return;
				}
				let pollResponse;
				let result;
				try {
					pollResponse = await fetchFn(spec.tokenUrl, {
						method: "POST",
						headers: {
							"accept": "application/json",
							"content-type": "application/x-www-form-urlencoded"
						},
						body: new URLSearchParams({
							client_id: spec.clientId,
							device_code: wire.device_code,
							grant_type: "urn:ietf:params:oauth:grant-type:device_code"
						}).toString(),
						signal: controller.signal
					});
					result = await pollResponse.json();
				} catch (error) {
					if (controller.signal.aborted) throw error;
					transportFailures += 1;
					if (transportFailures >= POLL_TRANSPORT_ATTEMPTS) throw error;
					continue;
				}
				transportFailures = 0;
				if (typeof result.access_token === "string" && result.access_token.length > 0) {
					settle(void 0, result.access_token);
					return;
				}
				switch (result.error) {
					case "authorization_pending": break;
					case "slow_down":
						intervalMs += 5e3;
						break;
					case "access_denied":
						settle(/* @__PURE__ */ new Error("login declined on the GitHub authorization page"));
						return;
					case "expired_token":
						settle(/* @__PURE__ */ new Error("the device code expired before authorization completed"));
						return;
					default:
						settle(/* @__PURE__ */ new Error(`${provider} device-flow polling failed: ${result.error_description ?? result.error ?? `HTTP ${String(pollResponse.status)}`}`));
						return;
				}
			}
		};
		const attempt = {
			verificationUrl: wire.verification_uri,
			userCode: wire.user_code,
			waitToken: () => tokenPromise,
			cancel: () => {
				controller.abort(/* @__PURE__ */ new Error("login cancelled"));
				settle(/* @__PURE__ */ new Error("login cancelled"));
			}
		};
		this.attempts.set(provider, attempt);
		poll().catch((error) => {
			settle(error instanceof Error ? error : new Error(String(error)));
		});
		return attempt;
	}
};

//#endregion
//#region src/auth/claude-code-creds.ts
const PRIMARY_SERVICE = "Claude Code-credentials";
const DEFAULT_SCOPES = "user:profile user:inference user:sessions:claude_code user:mcp_servers";
function toSession(data) {
	if (typeof data.accessToken !== "string" || data.accessToken.length === 0 || typeof data.refreshToken !== "string" || data.refreshToken.length === 0 || typeof data.expiresAt !== "number" || !Number.isFinite(data.expiresAt)) return;
	const scopes = Array.isArray(data.scopes) ? data.scopes.join(" ") : typeof data.scopes === "string" ? data.scopes : DEFAULT_SCOPES;
	return {
		accessToken: data.accessToken,
		refreshToken: data.refreshToken,
		expiresAt: Math.trunc(data.expiresAt),
		scopes,
		...typeof data.emailAddress === "string" ? { emailAddress: data.emailAddress } : {},
		...typeof data.subscriptionType === "string" ? { subscriptionType: data.subscriptionType } : {}
	};
}
function parseBlob(raw) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	return toSession(parsed.claudeAiOauth ?? parsed);
}
function credentialsFilePath() {
	return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), ".credentials.json");
}
function readKeychainRaw() {
	try {
		return execFileSync("/usr/bin/security", [
			"find-generic-password",
			"-s",
			PRIMARY_SERVICE,
			"-w"
		], {
			timeout: 3e3,
			encoding: "utf8",
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			]
		}).trim();
	} catch {
		return;
	}
}
function readFileRaw() {
	try {
		return readFileSync(credentialsFilePath(), "utf8");
	} catch {
		return;
	}
}
/** Read the current Claude Code session from its source of truth: macOS Keychain, falling back to the credentials file. */
function readClaudeCodeCredentials() {
	if (process.platform === "darwin") {
		const raw$1 = readKeychainRaw();
		const session = raw$1 !== void 0 ? parseBlob(raw$1) : void 0;
		if (session) return session;
	}
	const raw = readFileRaw();
	return raw !== void 0 ? parseBlob(raw) : void 0;
}
function blobMatches(raw, expectedAccessToken) {
	return parseBlob(raw)?.accessToken === expectedAccessToken;
}
function getKeychainAccountName() {
	try {
		const output = execFileSync("/usr/bin/security", [
			"find-generic-password",
			"-s",
			PRIMARY_SERVICE
		], {
			timeout: 2e3,
			encoding: "utf8",
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			]
		});
		return /"acct"<blob>="([^"]*)"/.exec(output)?.[1];
	} catch {
		return;
	}
}
/** Merge fresh tokens into an existing raw blob, preserving unrelated fields. */
function mergeIntoBlob(existingRaw, next) {
	let parsed;
	try {
		parsed = JSON.parse(existingRaw);
	} catch {
		return;
	}
	const target = parsed.claudeAiOauth ?? parsed;
	target.accessToken = next.accessToken;
	target.refreshToken = next.refreshToken;
	target.expiresAt = next.expiresAt;
	return JSON.stringify(parsed);
}
/**
* Write a refreshed session back to Claude Code's own credential store, so
* the `claude` CLI and any other consumer of the same account see the token
* we just rotated. A stale-blob mismatch (something else rotated it first)
* is a no-op — the caller already has that other rotation via readClaudeCodeCredentials.
* @param next - the freshly refreshed session to persist.
* @param expectedPriorAccessToken - the access token this refresh started from.
* @returns whether the write-back succeeded.
*/
function writeBackClaudeCodeCredentials(next, expectedPriorAccessToken) {
	if (process.platform === "darwin") {
		const raw$1 = readKeychainRaw();
		if (raw$1 === void 0 || !blobMatches(raw$1, expectedPriorAccessToken)) return false;
		const updated$1 = mergeIntoBlob(raw$1, next);
		if (updated$1 === void 0) return false;
		const account = getKeychainAccountName() ?? PRIMARY_SERVICE;
		try {
			execFileSync("/usr/bin/security", [
				"add-generic-password",
				"-s",
				PRIMARY_SERVICE,
				"-a",
				account,
				"-w",
				updated$1,
				"-U"
			], {
				timeout: 2e3,
				stdio: "ignore"
			});
			return true;
		} catch {
			return false;
		}
	}
	const path = credentialsFilePath();
	let raw;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return false;
	}
	if (!blobMatches(raw, expectedPriorAccessToken)) return false;
	const updated = mergeIntoBlob(raw, next);
	if (updated === void 0) return false;
	try {
		const dir = dirname(path);
		if (!existsSync(dir)) mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		writeFileSync(path, updated, {
			encoding: "utf8",
			mode: 384
		});
		chmodSync(path, 384);
		return true;
	} catch {
		return false;
	}
}
/**
* Refresh a Claude session, first checking whether Claude Code's own store
* already holds a fresher token (rotated by the `claude` CLI or another
* consumer) before hitting the OAuth endpoint ourselves — and writing our own
* refresh back to that store so every consumer of the account stays synced.
* @param session - the session TokenManager wants refreshed.
* @param doRefresh - the actual OAuth refresh-token grant (network call).
* @returns the freshest available session.
*/
async function refreshClaudeSynced(session, doRefresh) {
	const fromSource = readClaudeCodeCredentials();
	const base = fromSource !== void 0 && fromSource.accessToken !== session.accessToken ? fromSource : session;
	if (base.expiresAt > Date.now() + 6e4) return base;
	const next = await doRefresh(base);
	writeBackClaudeCodeCredentials(next, base.accessToken);
	return next;
}

//#endregion
//#region src/providers/reset-redemption.ts
/** Manual-only redemption. Tickets are single-use; uncertain submissions park the account. */
var ResetRedemption = class {
	tickets = /* @__PURE__ */ new Map();
	busy = /* @__PURE__ */ new Set();
	uncertain = /* @__PURE__ */ new Set();
	constructor(read, consume, invalidate, onRedeemed) {
		this.read = read;
		this.consume = consume;
		this.invalidate = invalidate;
		this.onRedeemed = onRedeemed;
	}
	eligible(usage) {
		const weekly = usage.windows?.find((w) => w.kind === "weekly" && w.scope === void 0);
		if (!weekly || !Number.isFinite(weekly.usedPercent) || weekly.usedPercent < 80 || weekly.resetsAt === void 0 || weekly.resetsAt <= Date.now()) throw new Error("Reset blocked: fresh weekly usage must be at least 80%.");
		if (usage.resetCreditsError) throw new Error("Reset credits could not be verified.");
		return weekly.usedPercent;
	}
	async prepare(account, signal) {
		if (this.busy.has(account) || this.uncertain.has(account)) throw new Error("Reset blocked: an operation is pending or its outcome is uncertain. Check Codex before retrying.");
		const usage = await this.read(account, signal);
		const weeklyUsedPercent = this.eligible(usage);
		const credit = usage.resetCredits?.filter((c) => c.id && (c.expiresAt === void 0 || c.expiresAt > Date.now())).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
		if (!credit?.id) throw new Error("No available reset credit.");
		for (const [key, value] of this.tickets) if (value.account === account || value.expiresAt <= Date.now()) this.tickets.delete(key);
		const ticket = randomUUID();
		const expiresAt = Date.now() + 6e4;
		this.tickets.set(ticket, {
			account,
			creditId: credit.id,
			expiresAt
		});
		return {
			ticket,
			expiresAt,
			weeklyUsedPercent,
			...credit.expiresAt === void 0 ? {} : { creditExpiresAt: credit.expiresAt }
		};
	}
	async redeem(account, ticket, signal) {
		const pending = this.tickets.get(ticket);
		this.tickets.delete(ticket);
		if (!pending || pending.account !== account || pending.expiresAt <= Date.now()) throw new Error("Confirmation expired. Start again.");
		if (this.busy.has(account) || this.uncertain.has(account)) throw new Error("Reset blocked: operation pending or uncertain.");
		this.busy.add(account);
		try {
			const usage = await this.read(account, signal);
			this.eligible(usage);
			if (!usage.resetCredits?.some((c) => c.id === pending.creditId && (c.expiresAt === void 0 || c.expiresAt > Date.now()))) throw new Error("The selected reset is no longer available.");
			this.uncertain.add(account);
			try {
				await this.consume(account, pending.creditId, randomUUID(), signal);
			} catch {
				throw new Error("Reset outcome could not be confirmed. Do not retry or restart to bypass this block; verify credits and limits in Codex first.");
			}
			this.uncertain.delete(account);
			try {
				this.onRedeemed?.(account, Date.now());
			} catch {}
		} finally {
			this.invalidate(account);
			this.busy.delete(account);
		}
	}
};

//#endregion
import { AntigravityAdapter, ANTIGRAVITY_PREEMPT_MS, antigravityFlow, exchangeAntigravityCode, fetchAntigravityUsage, refreshAntigravity, resolveAntigravityOAuthConfig, isAntigravityPermanentRefreshError } from './providers/antigravity.js';
import { antigravityModelId, antigravityQuotaApplies } from './antigravity-model-id.js';
import { isGeminiModelId } from './providers/antigravity-models.js';
//#region src/providers/google-ai-ultra-dpop.ts
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
function isEcPrivateJwk(value) {
	if (typeof value !== "object" || value === null) return false;
	const key = value;
	return key.kty === "EC" && key.crv === "P-256" && [
		key.x,
		key.y,
		key.d
	].every((field) => typeof field === "string" && field.length > 0);
}
const algorithm = {
	name: "ECDSA",
	namedCurve: "P-256"
};
async function generateDpopKey() {
	const { privateKey } = await webcrypto.subtle.generateKey(algorithm, true, ["sign"]);
	const { kty, crv, x, y, d } = await webcrypto.subtle.exportKey("jwk", privateKey);
	const key = {
		kty,
		crv,
		x,
		y,
		d
	};
	if (!isEcPrivateJwk(key)) throw new Error("Could not generate Google OAuth proof key");
	return key;
}
function importDpopKey(key) {
	if (!isEcPrivateJwk(key)) throw new Error("Invalid Google OAuth proof key");
	const { kty, crv, x, y, d } = key;
	return webcrypto.subtle.importKey("jwk", {
		kty,
		crv,
		x,
		y,
		d
	}, algorithm, false, ["sign"]);
}
async function signDpopProof(key, signingKey, options = {}) {
	const { kty, crv, x, y } = key;
	const input = [{
		typ: "dpop+jwt",
		alg: "ES256",
		jwk: {
			kty,
			crv,
			x,
			y
		}
	}, {
		jti: options.code === void 0 ? randomBytes(24).toString("base64url") : createHash("sha256").update(options.code).digest("base64url"),
		htm: "POST",
		htu: GOOGLE_TOKEN_URL,
		iat: options.iat ?? Math.floor(Date.now() / 1e3),
		...options.nonce === void 0 ? {} : { nonce: options.nonce }
	}].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
	const signature = Buffer.from(await webcrypto.subtle.sign({
		name: "ECDSA",
		hash: "SHA-256"
	}, signingKey, Buffer.from(input)));
	if (signature.length !== 64) throw new Error("Unexpected Google OAuth proof signature format");
	return input + "." + signature.toString("base64url");
}

//#endregion
//#region src/auth/jwt.ts
/** Minimal JWT payload decoding for claims extraction (no signature verification). */
/**
* Decode a JWT payload without verifying the signature. Used only to read
* account claims from `id_token`s issued over the provider's own TLS channel
* during a code exchange we initiated — never to authorize anything.
* @param token - the compact JWT string.
* @returns the parsed payload object, or `undefined` when the token is not a
*   well-formed JWT with a JSON object payload.
*/
function decodeJwtPayload(token) {
	const parts = token.split(".");
	if (parts.length < 2) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	return parsed;
}

//#endregion
//#region src/auth/store.ts
/** Every provider route, in display order. */
const PROVIDER_IDS = [
	"codex",
	"claude",
	"grok",
	"copilot",
	"antigravity",
	"google-ai-ultra"
];
/**
* The stable identity of one session's account: Codex keys on workspace AND
* user (email fallback, workspace-only for unidentified legacy sessions),
* the others on their display identity, falling
* back to a refresh-token hash for sessions stored before identity fields
* existed. Logging the same account in again lands on the same key, so a
* re-login updates in place instead of duplicating. (The hash fallback can
* miss that dedup once for a legacy session re-logged with a now-known
* identity — the duplicate is visible on the Settings page and can simply
* be logged out.)
* @param provider - the provider route.
* @param session - the session to key.
* @returns the account map key.
*/
function accountKeyOf(provider, session) {
	switch (provider) {
		case "codex": {
			const codex = session;
			const payload = typeof codex.idToken === "string" ? decodeJwtPayload(codex.idToken) : void 0;
			const auth = claimObject(payload?.["https://api.openai.com/auth"]);
			const user = nonEmpty$1(auth?.chatgpt_user_id) ?? nonEmpty$1(auth?.user_id);
			const profile = claimObject(payload?.["https://api.openai.com/profile"]);
			const email = nonEmpty$1(codex.emailAddress) ?? nonEmpty$1(payload?.email) ?? nonEmpty$1(profile?.email);
			if (user === void 0 && email === void 0) return codex.accountId;
			return JSON.stringify([
				codex.accountId,
				user === void 0 ? "email" : "user",
				user ?? email.toLowerCase()
			]);
		}
		case "claude": return session.emailAddress ?? tokenHash(session.refreshToken);
		case "grok": return session.account ?? tokenHash(session.refreshToken);
		case "antigravity": return session.account ?? tokenHash(session.refreshToken);
		case "google-ai-ultra": return session.account ?? session.sub ?? tokenHash(session.refreshToken);
		case "copilot": return session.account ?? tokenHash(session.refreshToken);
	}
}
function nonEmpty$1(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function claimObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
/** Resolve only recorded aliases, not an ambiguous workspace-wide match. */
function resolveAccount(entry, key) {
	const seen = /* @__PURE__ */ new Set();
	while (!Object.hasOwn(entry.accounts, key) && entry.aliases !== void 0 && Object.hasOwn(entry.aliases, key) && !seen.has(key)) {
		seen.add(key);
		key = entry.aliases[key];
	}
	return key;
}
/**
* Resolve a Codex reference that is neither a stored key nor a recorded alias:
* a config `account` may name the login email (as the other providers' keys
* do) or the bare workspace ID that keys stored before per-user keys. Only an
* unambiguous match resolves; two users sharing the workspace stay apart, and
* the reference is returned unchanged so the caller reports it as missing.
*/
function resolveCodexReference(entry, reference) {
	const wanted = reference.trim().toLowerCase();
	if (wanted.length === 0) return reference;
	const matches = Object.entries(entry.accounts).filter(([, session]) => session.accountId === reference.trim() || codexEmail(session) === wanted);
	return matches.length === 1 ? matches[0][0] : reference;
}
/**
* Resolve a persisted legacy account key to its canonical account identity.
* For Codex, a reference that matches no key or alias also resolves through
* a unique login email or workspace ID (see {@link resolveCodexReference}).
*/
async function resolveAccountKey(provider, account, path = authFilePath()) {
	const entry = (await loadStore(path))[provider];
	if (entry === void 0) return account;
	const key = resolveAccount(entry, account);
	if (provider === "codex" && !Object.hasOwn(entry.accounts, key)) return resolveCodexReference(entry, key);
	return key;
}
/** Migrate workspace-only keys once; retain collisions rather than discard credentials. */
function codexEmail(session) {
	const payload = typeof session.idToken === "string" ? decodeJwtPayload(session.idToken) : void 0;
	const profile = claimObject(payload?.["https://api.openai.com/profile"]);
	return (nonEmpty$1(session.emailAddress) ?? nonEmpty$1(payload?.email) ?? nonEmpty$1(profile?.email))?.toLowerCase();
}
function codexUserKey(session) {
	const key = accountKeyOf("codex", session);
	try {
		const tuple = JSON.parse(key);
		return Array.isArray(tuple) && tuple[1] === "user" ? key : void 0;
	} catch {
		return;
	}
}
/** Upgrade one unambiguous email fallback to the stable user key. */
function reconcileCodexIdentity(entry, session) {
	const userKey = codexUserKey(session);
	const email = codexEmail(session);
	if (userKey === void 0 || email === void 0) return void 0;
	const emailKey = JSON.stringify([
		session.accountId,
		"email",
		email
	]);
	const previous = entry.accounts[emailKey];
	if (previous === void 0 || codexEmail(previous) !== email) return void 0;
	if (!Object.hasOwn(entry.accounts, userKey)) entry.accounts[userKey] = previous;
	delete entry.accounts[emailKey];
	entry.aliases = {
		...entry.aliases,
		[emailKey]: userKey
	};
	for (const [alias, target] of Object.entries(entry.aliases)) if (target === emailKey) entry.aliases[alias] = userKey;
	if (entry.default === emailKey) entry.default = userKey;
	return userKey;
}
function migrateCodex(entry) {
	for (const [oldKey, session] of Object.entries(entry.accounts)) {
		if (oldKey !== session.accountId) continue;
		const key = accountKeyOf("codex", session);
		if (key === oldKey || Object.hasOwn(entry.accounts, key)) continue;
		entry.accounts[key] = session;
		delete entry.accounts[oldKey];
		entry.aliases = {
			...entry.aliases,
			[oldKey]: key
		};
		if (entry.default === oldKey) entry.default = key;
	}
}
/** Short stable hash for sessions without an identity field. */
function tokenHash(refreshToken) {
	return `token-${createHash("sha256").update(refreshToken).digest("hex").slice(0, 16)}`;
}
/**
* Absolute path of the auth store file.
* @returns `dshHomePath('plugins', 'subscriptions', 'auth.json')`.
*/
function authFilePath() {
	return dshHomePath("plugins", "subscriptions", "auth.json");
}
/** Store location used before the plugin was renamed; migrated on first read. */
function legacyAuthFilePath() {
	return dshHomePath("plugins", "router", "auth.json");
}
/** Check that one durable session carries the fields every session needs. */
function assertSessionShape(provider, account, value) {
	if (typeof value !== "object" || value === null) throw new Error(`subscriptions auth store: entry "${provider}/${account}" is not an object; fix or delete the store file`);
	const entry = value;
	if (typeof entry.accessToken !== "string" || entry.accessToken.length === 0 || typeof entry.refreshToken !== "string" || entry.refreshToken.length === 0 || typeof entry.expiresAt !== "number" || !Number.isFinite(entry.expiresAt)) throw new Error(`subscriptions auth store: entry "${provider}/${account}" is missing accessToken/refreshToken/expiresAt; fix or delete the store file`);
	if (provider === "antigravity" && (typeof entry.projectId !== "string" || !entry.projectId.trim())) throw new Error("Invalid Antigravity project; sign in again");
	if (provider === "google-ai-ultra" && !validGoogleSession(entry)) throw new Error("Invalid Google AI Ultra session; sign in again");
}
/**
* Read the whole store. A missing file is an empty store; malformed JSON or a
* malformed entry throws, because silently discarding tokens would strand the
* user without a diagnosis. Single-account entries are migrated in memory;
* the next write persists the new shape.
* @param path - store file path; defaults to {@link authFilePath}.
* @returns the parsed session map.
*/
async function loadStore(path = authFilePath()) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		if (path !== authFilePath()) return {};
		try {
			text = await readFile(legacyAuthFilePath(), "utf8");
		} catch (legacyError) {
			if (legacyError.code === "ENOENT") return {};
			throw legacyError;
		}
		const migrated = parseStore(text, legacyAuthFilePath());
		await writeStore(migrated, path);
		await rm(legacyAuthFilePath(), { force: true });
		return migrated;
	}
	return parseStore(text, path);
}
/**
* Parse and migrate store JSON read from `path`. An ACCOUNT entry whose shape
* is invalid (empty or missing tokens — corruption seen in the wild from a
* broken keychain import) is SKIPPED instead of rejected: one bad entry must
* not blind every provider's status read, and a session without tokens is
* unusable by definition, so nothing of value is discarded. The next write
* persists the store without the skipped entry. Structural failures (invalid
* JSON, a non-object file) still throw — those say the file itself is broken.
*/
function parseStore(text, path) {
	let parsed;
	try {
		parsed = parseJsonText(text);
	} catch {
		throw new Error(`subscriptions auth store at ${path} is not valid JSON; fix or delete the file`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`subscriptions auth store at ${path} must be a JSON object keyed by provider; fix or delete the file`);
	const raw = parsed;
	const store = {};
	for (const provider of PROVIDER_IDS) {
		const entry = raw[provider];
		if (entry === void 0) continue;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			console.warn(`subscriptions auth store: entry "${provider}" is not an object; skipped`);
			continue;
		}
		const record$1 = entry;
		if (typeof record$1.accessToken === "string") {
			if (!isValidSessionShape(record$1) || provider === "google-ai-ultra" && !validGoogleSession(record$1)) {
				console.warn(`subscriptions auth store: legacy entry "${provider}" has no usable tokens; skipped`);
				continue;
			}
			const session = record$1;
			const key = provider === "codex" ? session.accountId : accountKeyOf(provider, session);
			store[provider] = {
				default: key,
				accounts: { [key]: session }
			};
			continue;
		}
		const accounts = record$1.accounts;
		if (typeof accounts !== "object" || accounts === null || Array.isArray(accounts)) {
			console.warn(`subscriptions auth store: entry "${provider}" has no accounts map; skipped`);
			continue;
		}
		if (record$1.default !== void 0 && typeof record$1.default !== "string") {
			console.warn(`subscriptions auth store: entry "${provider}" default is not a string; skipped`);
			continue;
		}
		const kept = {};
		for (const [account, session] of Object.entries(accounts)) if (isValidSessionShape(session) && (provider !== "google-ai-ultra" || validGoogleSession(session))) kept[account] = session;
		else console.warn(`subscriptions auth store: entry "${provider}/${account}" has no usable accessToken/refreshToken/expiresAt; skipped`);
		if (Object.keys(kept).length === 0) continue;
		const validDefault = record$1.default === void 0 || record$1.default in kept ? record$1.default : Object.keys(kept)[0];
		store[provider] = {
			...record$1,
			default: validDefault,
			accounts: kept
		};
	}
	if (store.codex !== void 0) migrateCodex(store.codex);
	return store;
}
/** Whether a value carries the fields every stored session needs (non-empty tokens). */
function validGoogleSession(value) {
	const entry = value;
	return isEcPrivateJwk(entry.dpopKey) && typeof entry.sub === "string" && entry.sub.trim().length > 0 && (entry.refreshTokenExpiresAt === void 0 || typeof entry.refreshTokenExpiresAt === "number" && Number.isFinite(entry.refreshTokenExpiresAt)) && [
		"account",
		"name",
		"scopes",
		"dpopNonce"
	].every((field) => entry[field] === void 0 || typeof entry[field] === "string");
}
function isValidSessionShape(value) {
	if (typeof value !== "object" || value === null) return false;
	const entry = value;
	return typeof entry.accessToken === "string" && entry.accessToken.length > 0 && typeof entry.refreshToken === "string" && entry.refreshToken.length > 0 && typeof entry.expiresAt === "number" && Number.isFinite(entry.expiresAt);
}
/** Persist the whole store atomically with owner-only permissions. */
async function writeStore(store, path) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(store, null, 2), { mode: 384 });
		await chmod(tmp, 384);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}
/**
* One write chain per store path. Every mutation is a read-modify-write of a
* single JSON file, and the plugin has several independent writers — a login,
* a logout, and one token refresh per provider account, each on its own
* schedule. Overlapping them unserialized costs whichever account read the
* store first its entry.
*
* A chain is dropped once nothing is queued behind it, so the map holds an
* entry only while writes are in flight.
*/
const writeChains = /* @__PURE__ */ new Map();
/**
* Run one read-modify-write of a store path after every write already queued
* for it. Callers join the chain synchronously, so call order is write order.
* @param path - the store file being mutated.
* @param action - the read-modify-write to run.
* @returns whatever `action` returns.
*/
async function serialize(path, action) {
	const next = (writeChains.get(path) ?? Promise.resolve()).then(action, action);
	const tail = next.then(() => void 0, () => void 0);
	writeChains.set(path, tail);
	try {
		return await next;
	} finally {
		if (writeChains.get(path) === tail) writeChains.delete(path);
	}
}
/**
* List one provider's accounts, default first.
* @param provider - the provider route.
* @param path - store file path; defaults to {@link authFilePath}.
* @returns the account entries in stable order (empty when logged out).
*/
async function listAccounts(provider, path = authFilePath()) {
	const entry = (await loadStore(path))[provider];
	if (entry === void 0) return [];
	const accounts = Object.entries(entry.accounts).map(([key, session]) => ({
		key,
		session
	}));
	accounts.sort((a, b) => Number(b.key === entry.default) - Number(a.key === entry.default));
	return accounts;
}
/**
* Read one account's session.
* @param provider - the provider route.
* @param account - the account key; defaults to the provider's default account.
* @param path - store file path; defaults to {@link authFilePath}.
* @returns the stored session, or `undefined` when absent.
*/
async function getAccountSession(provider, account, path = authFilePath()) {
	const entry = (await loadStore(path))[provider];
	if (entry === void 0) return void 0;
	const key = account ?? entry.default;
	if (key === void 0) return void 0;
	return entry.accounts[resolveAccount(entry, key)];
}
/**
* Write one account's session, preserving the others. The first account of a
* provider becomes its default.
*
* The session is validated before it lands: a corrupt entry written here
* would fail every later read of the whole store (one bad entry breaks all
* providers' status), so the write path must be as strict as the read path.
* @param provider - the provider route.
* @param account - the account key (see {@link accountKeyOf}).
* @param session - the fresh session from a login or refresh.
* @param path - store file path; defaults to {@link authFilePath}.
* @throws when the session is missing accessToken/refreshToken/expiresAt.
*/
async function saveAccountSession(provider, account, session, path = authFilePath(), expected) {
	assertSessionShape(provider, account, session);
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (entry !== void 0) {
			account = resolveAccount(entry, account);
			if (provider === "codex") account = reconcileCodexIdentity(entry, session) ?? accountKeyOf("codex", session);
		}
		if (expected !== void 0) {
			const current$2 = entry?.accounts[account];
			if (current$2?.accessToken !== expected.accessToken || current$2.refreshToken !== expected.refreshToken) throw new LlmError("Google AI Ultra sign-in changed during token refresh. Retry with the current account.", "MISSING_CREDENTIAL");
		}
		store[provider] = {
			...entry,
			default: entry?.default ?? account,
			accounts: {
				...entry?.accounts,
				[account]: session
			}
		};
		await writeStore(store, path);
	});
}
/**
* Delete one account's session (logout). Deleting the default moves the badge
* to the next remaining account.
* @param provider - the provider route.
* @param account - the account key.
* @param path - store file path; defaults to {@link authFilePath}.
*/
async function deleteAccountSession(provider, account, path = authFilePath(), matches) {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (entry === void 0) return;
		account = resolveAccount(entry, account);
		if (!Object.hasOwn(entry.accounts, account) || matches?.(entry.accounts[account]) === false) return;
		const accounts = { ...entry.accounts };
		delete accounts[account];
		if (Object.keys(accounts).length === 0) delete store[provider];
		else store[provider] = {
			...entry,
			...entry.default === account ? { default: Object.keys(accounts)[0] } : { default: entry.default },
			accounts
		};
		await writeStore(store, path);
	});
}
/**
* Pin the account direct (non-pool) routes serve.
* @param provider - the provider route.
* @param account - the account key; must exist.
* @param path - store file path; defaults to {@link authFilePath}.
*/
async function setDefaultAccount(provider, account, path = authFilePath()) {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (entry !== void 0) account = resolveAccount(entry, account);
		if (entry === void 0 || !Object.hasOwn(entry.accounts, account)) throw new Error(`no ${provider} account "${account}" is logged in`);
		store[provider] = {
			...entry,
			default: account
		};
		await writeStore(store, path);
	});
}

//#endregion
//#region src/usage/constants.ts
/** Providers whose usage is tracked; the one list every provider check uses. */
const USAGE_TRACKED_PROVIDERS = PROVIDER_IDS.filter((provider) => provider !== "copilot" && provider !== "google-ai-ultra");
const HOUR_MS = 60 * 6e4;
const DAY_MS$1 = 24 * HOUR_MS;
/** Window lengths used for classification and the nominal start rule, in milliseconds. */
const WINDOW_LENGTH_MS = {
	fiveHour: 5 * HOUR_MS,
	weekly: 7 * DAY_MS$1,
	monthlyMin: 28 * DAY_MS$1,
	monthlyMax: 31 * DAY_MS$1
};
/** Start rule 3: the nominal length of each kind that has one. Monthly has none. */
const NOMINAL_LENGTH_MS = {
	"5h": WINDOW_LENGTH_MS.fiveHour,
	weekly: WINDOW_LENGTH_MS.weekly
};
/** How a provider-reported window kind maps onto a tracker kind; `other` is classified by length. */
const REPORTED_KIND = {
	session: "5h",
	weekly: "weekly"
};
/**
* Which providers DISCLOSE their window's length in `UsageWindow.durationMs`,
* and which start rule that disclosure is. Grok derives
* `durationMs` from `currentPeriod.start`, so `resetsAt − durationMs` is the
* disclosed start (rule 1). Codex reports `limit_window_seconds` (rule 2).
* Claude sets `durationMs` itself from fixed values, so it is nominal (rule
* 3) and absent here.
*/
const DISCLOSED_START_SOURCE = {
	grok: "disclosed",
	codex: "length"
};
/** Kinds a Codex credit redeemed through the plugin resets at the redemption instant. */
const REDEMPTION_RESET_KINDS = ["5h", "weekly"];
/**
* The strict reset-matching tolerance: an observed reset within
* this distance of the open entry's reset is the same window (jitter); a
* larger difference is an early reset.
*
* How it was chosen (offline; no provider request was made): the only
* provider value that moves between fetches by construction is Codex's
* `reset_after_seconds` fallback, where `resetsAt = response time + seconds`.
* It shifts by the response latency (bounded by the 10 s pool usage
* timeout and the 20 s redemption read; the Settings RPC has none) plus up
* to 1 s of second rounding. Absolute resets (`reset_at`, Claude's and
* Grok's RFC 3339 times) are fixed between fetches. 60 s is three times the
* longest bounded latency and stays far below any real early reset, which
* moves the reset by minutes to days. It is strict on purpose: splitting one
* window in two is corrected by the merge on read; merging two real
* windows cannot be undone. Revisit with measured live jitter.
*/
const RESET_MATCH_TOLERANCE_MS = 6e4;
/** The only provider whose entries keep cache writes split by duration; others store no split. */
const CACHE_WRITE_SPLIT_PROVIDER = "claude";
/**
* The C5 save delay, counted from the first unsaved change: a crash
* loses at most this much counting. Measured offline:
* one save (lock, read, merge, atomic rename, unlock) of a provider with
* three accounts' open entries took 1.1 ms median, 1.8 ms p95 over 200
* saves, so the delay is not bounded by write
* cost; it bounds how often two processes contend for the lock. Five
* seconds keeps a busy agent (a request every few seconds) to at most one
* save per delay, while a crash loses only the last few seconds.
*/
const USAGE_SAVE_DELAY_MS = 5e3;
/**
* A usage lock older than this (strictly) belongs to a process that died
* mid-save and is taken over (SAVE-LOCK). A save holds the lock for
* milliseconds; 10 s leaves three orders of magnitude for a slow disk, and
* also bounds how long shutdown waits on another process's lock.
* Taking over a live lock only happens past that, and then the two saves
* still each write whole files by atomic rename: the worst case is one save's
* delta lost, never a corrupt file.
*/
const USAGE_LOCK_STALE_MS = 1e4;
/** How often shutdown and a clear re-try a held lock while they wait for it. */
const USAGE_LOCK_POLL_MS = 100;
/**
* The shutdown save's bound, in lock waits: one wait for a
* held lock to turn stale, and as long again for the save's own work, so a
* save that hangs (a stuck disk) cannot hold up shutdown indefinitely.
*/
const USAGE_SHUTDOWN_LOCK_WAITS = 2;
/**
* How often the store advances the tracker clock with no traffic. A window
* still closes at its exact reset instant (the tracker applies transitions
* at their own instants); this only bounds how late that close is saved.
*/
const USAGE_ADVANCE_INTERVAL_MS = 6e4;
/** File names under the usage directory. */
const USAGE_FILES = {
	meta: "meta.json",
	open: "open.json",
	preTracking: "pre-tracking.json",
	closedPrefix: "closed-",
	closedSuffix: ".jsonl",
	lockSuffix: ".lock",
	metaLock: "meta",
	tempMark: ".tmp-",
	corruptMark: ".corrupt-"
};
/** The usage directory under the DSH home: `plugins/subscriptions/usage`. */
const USAGE_DIR_SEGMENTS = [
	"plugins",
	"subscriptions",
	"usage"
];

//#endregion
//#region src/codex-budget-defaults.ts
const CODEX_CONTEXT_WINDOW = 4e5;
const CODEX_DEFAULT_MAX_TOKENS = 8192;

//#endregion
//#region src/compat.ts
/** Brand a string as a tool-call id: alpha's `ToolCallId`, rc.2's `CallId`. */
const ToolCallId = (() => {
	const exports = llm;
	return exports["ToolCallId"] ?? exports["CallId"];
})();

//#endregion
//#region src/providers/rate-limit.ts
/**
* Extra time added to every provider-disclosed wait. Absorbs clock skew
* between the harness and the provider, so a retry does not land a moment
* before the window actually reopens and burn an attempt on a second 429.
*/
const RESET_GRACE_MS = 2e3;
/** Shortest wait ever scheduled, including for a reset instant already in the past. */
const MIN_WAIT_MS = 1e3;
/** Below this a bare number is a delay in seconds rather than an epoch stamp. */
const EPOCH_SECONDS_FLOOR = 1e9;
/** At or above this a bare epoch stamp is already in milliseconds. */
const EPOCH_MILLIS_FLOOR = 0xe8d4a51000;
/** Node's maximum timer delay; a longer wait cannot be scheduled at all. */
const MAX_TIMER_DELAY_MS = 2147483647;
/** Default ceiling on a rate-limit wait: six hours covers a five-hour session window with slack. */
const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 360 * 60 * 1e3;
/**
* Interpret a bare numeric rate-limit value, which providers write in three
* shapes: epoch milliseconds, epoch seconds, or a delay in seconds. The
* magnitude separates them unambiguously for any plausible value — an epoch in
* seconds is ~1.8e9 today, while a delay of even a full week is ~6e5.
* @param value - the raw numeric value.
* @param now - the current epoch milliseconds.
* @returns epoch milliseconds of the reset, or undefined when the value is unusable.
*/
function resetInstantFromNumber(value, now) {
	if (!Number.isFinite(value) || value <= 0) return void 0;
	if (value >= EPOCH_MILLIS_FLOOR) return value;
	if (value >= EPOCH_SECONDS_FLOOR) return value * 1e3;
	return now + value * 1e3;
}
/**
* Parse a Go-style duration (`6m0s`, `1h2m3.5s`, `150ms`) into milliseconds —
* the form OpenAI-compatible `x-ratelimit-reset-*` headers use.
* @param text - the raw header value.
* @returns the duration in milliseconds, or undefined when the text is not one.
*/
function durationMs(text) {
	const trimmed = text.trim();
	if (trimmed.length === 0) return void 0;
	const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/y;
	const units = {
		h: 36e5,
		m: 6e4,
		s: 1e3,
		ms: 1
	};
	let total = 0;
	let matched = false;
	let index = 0;
	let previousUnit = Number.POSITIVE_INFINITY;
	for (;;) {
		pattern.lastIndex = index;
		const match = pattern.exec(trimmed);
		if (match === null) break;
		const unit = units[match[2]];
		if (unit >= previousUnit) return void 0;
		previousUnit = unit;
		total += Number(match[1]) * unit;
		index = pattern.lastIndex;
		matched = true;
	}
	if (!matched || index !== trimmed.length) return void 0;
	return total > 0 ? total : void 0;
}
/**
* Interpret any single rate-limit value — a number, a numeric string, a
* duration (`6m0s`), or a date — as the instant a window reopens. One reader
* for every shape, so a provider that changes the encoding of a field it
* already sends does not need a code change here.
* @param value - the raw header value or JSON field.
* @param now - the current epoch milliseconds.
* @returns epoch milliseconds of the reset, or undefined when the value is unusable.
*/
function resetInstantFromValue(value, now) {
	if (typeof value === "number") return resetInstantFromNumber(value, now);
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	if (trimmed.length === 0) return void 0;
	const numeric = Number(trimmed);
	if (Number.isFinite(numeric)) return resetInstantFromNumber(numeric, now);
	const duration$1 = durationMs(trimmed);
	if (duration$1 !== void 0) return now + duration$1;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/**
* Read a header carrying any of the {@link resetInstantFromValue} shapes.
* @param response - the failed response.
* @param name - the header to read.
* @param now - the current epoch milliseconds.
* @returns epoch milliseconds of the reset, or undefined when absent or unusable.
*/
function resetInstantFromHeader(response, name$1, now) {
	return resetInstantFromValue(response.headers.get(name$1), now);
}
/**
* Read the RFC 7231 `retry-after` header in both its forms: a delay in seconds
* (never an epoch stamp, whatever its magnitude) or an HTTP-date.
* @param response - the failed response.
* @param now - the current epoch milliseconds.
* @returns epoch milliseconds of the reset, or undefined when absent or unusable.
*/
function retryAfterInstant(response, now) {
	const raw = response.headers.get("retry-after");
	if (raw === null) return void 0;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return void 0;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds)) return seconds > 0 ? now + seconds * 1e3 : void 0;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/**
* Parse a response body as JSON without throwing on the non-JSON bodies
* providers occasionally return under load (an HTML gateway page, say).
* @param body - the complete response body.
* @returns the parsed value, or undefined when the body is not JSON.
*/
function jsonBody(body) {
	if (body.length === 0) return void 0;
	try {
		return JSON.parse(body);
	} catch {
		return;
	}
}
/** How deep {@link resetFromFields} walks; every observed payload nests one or two levels. */
const MAX_BODY_DEPTH = 4;
/**
* Find a reset instant under any of the named keys, anywhere in a parsed body.
*
* The search is by key rather than by path on purpose: providers move the same
* field between containers (`detail`, `error`, top level) across endpoints and
* versions, and a path-shaped reader silently stops working when they do. Only
* the key list is provider-specific.
* @param value - the parsed body, or any nested value.
* @param keys - field names this provider uses for a reset or delay.
* @param now - the current epoch milliseconds.
* @param depth - remaining recursion depth.
* @returns the earliest instant found, or undefined when no key matched.
*/
function resetFromFields(value, keys, now, depth = MAX_BODY_DEPTH) {
	if (depth <= 0 || value === null || typeof value !== "object") return void 0;
	let earliest;
	const consider = (candidate) => {
		if (candidate !== void 0 && (earliest === void 0 || candidate < earliest)) earliest = candidate;
	};
	if (Array.isArray(value)) {
		for (const item of value) consider(resetFromFields(item, keys, now, depth - 1));
		return earliest;
	}
	for (const [key, nested] of Object.entries(value)) if (keys.includes(key)) consider(resetInstantFromValue(nested, now));
	else consider(resetFromFields(nested, keys, now, depth - 1));
	return earliest;
}
/**
* The earliest of several candidate reset instants, ignoring absent ones. The
* earliest is the one that matters: it is the first moment any of the reported
* limits allows a request again.
* @param candidates - reset instants in no particular order.
* @returns the earliest instant, or undefined when every candidate is absent.
*/
function earliestReset(...candidates) {
	let earliest;
	for (const candidate of candidates) {
		if (candidate === void 0) continue;
		if (earliest === void 0 || candidate < earliest) earliest = candidate;
	}
	return earliest;
}
/**
* Turn a reset instant into the wait to report as `providerRetryAfterMs`.
*
* Deliberately not capped: a reset beyond the policy's `maxDelayMs` makes the
* retry plugin delegate immediately, failing the turn at once with the real
* reset in the message, rather than clamping the wait down and burning the
* retry budget against a window that is still closed.
* @param instant - epoch milliseconds the window reopens.
* @param now - the current epoch milliseconds.
* @returns the wait in milliseconds, never below {@link MIN_WAIT_MS}.
*/
function waitFromReset(instant, now) {
	return Math.max(MIN_WAIT_MS, instant - now + RESET_GRACE_MS);
}
/** Header names worth showing when a 429 disclosed no reset this code recognizes. */
const DIAGNOSTIC_HEADER = /rate-?limit|retry|reset|^x-codex-/i;
/**
* Render the rate-limit-shaped headers and the head of the body of a 429 whose
* reset instant nothing parsed. Emitted through the adapter's `onWarn`, this is
* how an unrecognized provider field gets named from live traffic instead of
* being guessed at.
*
* It is also where the per-bucket rollover snapshots land by design — no reader
* parks a turn on one, because on a 429 they cannot say which bucket refused —
* so the operator still sees what the provider disclosed.
* @param response - the failed response.
* @param body - the complete response body.
* @returns a one-line diagnostic.
*/
function rateLimitDiagnostics(response, body) {
	const headers = [];
	response.headers.forEach((value, key) => {
		if (DIAGNOSTIC_HEADER.test(key)) headers.push(`${key}: ${value}`);
	});
	headers.sort();
	const rendered = headers.length > 0 ? headers.join("; ") : "(none)";
	const head = body.slice(0, 200);
	return `429 disclosed no reset time; headers [${rendered}]; body ${head.length > 0 ? head : "(empty)"}`;
}
/**
* The retry shape every subscription route starts from: Claude Code's own SDK
* numbers — ten retries after the first attempt, exponential backoff from 1s
* doubling per attempt, capped at 60s, plus 20% jitter.
*
* Shared across all four routes rather than kept to claude, because what these
* numbers are tuned for is the shape of a subscription endpoint — a consumer
* plan behind a session window, which sheds load in bursts and rewards an
* attempt that outlasts them — and that is the same on all four. The dsh-llm
* defaults (5 retries from 500ms to 10s) give up after about fifteen seconds,
* which is short for that.
*
* The 60s cap governs local backoff only: a disclosed rate-limit reset is
* accepted up to the configured wait ceiling instead.
*/
const DEFAULT_RETRY = Object.freeze({
	maxRetries: 10,
	initialDelayMs: 1e3,
	maxDelayMs: 6e4,
	jitterRatio: .2
});
/** Waiting behavior a route falls back to when the plugin passed none (waiting on, six-hour ceiling). */
const DEFAULT_RATE_LIMIT_WAIT = Object.freeze({
	wait: true,
	maxWaitMs: DEFAULT_RATE_LIMIT_MAX_WAIT_MS
});
/**
* Validate and default the rate-limit waiting config.
* @param config - the raw plugin config section, when present.
* @param path - diagnostic path naming the config that owns the value.
* @returns the resolved, immutable behavior.
*/
function resolveRateLimitWait(config, path) {
	const wait$1 = config?.wait ?? true;
	const maxWaitMs = config?.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS;
	if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) throw new Error(`${path}.maxWaitMs must be a positive finite number of milliseconds`);
	if (maxWaitMs > MAX_TIMER_DELAY_MS) throw new Error(`${path}.maxWaitMs must be no greater than ${String(MAX_TIMER_DELAY_MS)} (the maximum schedulable delay)`);
	return Object.freeze({
		wait: wait$1,
		maxWaitMs
	});
}
/**
* Resolve one route's retry policy, widening the delay ceiling to the
* configured wait so a disclosed reset hours out is accepted rather than
* refused.
*
* The ceiling is shared with local exponential backoff, so widening it also
* raises how long an unrelated transient failure may back off for. That stays
* bounded by the finite retry budget — the claude route's ten retries reach
* 512 s per attempt at most — and it only governs when the provider disclosed
* nothing, which is exactly the case where a longer wait is the safer guess.
* @param defaults - the route's retry shape.
* @param rateLimit - resolved waiting behavior.
* @param path - diagnostic path naming the provider route.
* @returns the policy to report from `providerRetryPolicy`.
*/
function subscriptionRetryPolicy(defaults, rateLimit, path) {
	const maxDelayMs = rateLimit.wait ? Math.max(defaults.maxDelayMs, rateLimit.maxWaitMs) : defaults.maxDelayMs;
	return resolveRetryPolicy({
		mode: "normal",
		maxRetries: defaults.maxRetries,
		backoff: {
			initialDelayMs: defaults.initialDelayMs,
			maxDelayMs,
			jitterRatio: defaults.jitterRatio
		}
	}, path);
}

//#endregion
//#region src/providers/common.ts
/**
* Validate a configured model catalog (mirrors llm-deepseek's resolveModels).
* @param models - raw configured entries.
* @param label - diagnostic prefix naming the provider.
* @returns the validated entries.
*/
function validateModels(models, label) {
	const seen = /* @__PURE__ */ new Set();
	return models.map((model) => {
		if (model.id.length === 0) throw new Error(`${label}: catalog model ids must be non-empty`);
		if (model.name !== void 0 && model.name.length === 0) throw new Error(`${label}: catalog model "${model.id}" has an empty name`);
		if (model.contextWindow !== void 0 && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) throw new Error(`${label}: catalog model "${model.id}" contextWindow must be a positive integer`);
		if (model.maxTokens !== void 0 && (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)) throw new Error(`${label}: catalog model "${model.id}" maxTokens must be a positive integer`);
		if (model.inputModalities !== void 0 && (model.inputModalities.length === 0 || model.inputModalities.some((modality) => modality !== "text" && modality !== "image"))) throw new Error(`${label}: catalog model "${model.id}" inputModalities must be a non-empty list of "text"/"image"`);
		if (model.wire !== void 0 && model.wire !== "chat-completions" && model.wire !== "responses") throw new Error(`${label}: catalog model "${model.id}" wire must be "chat-completions" or "responses"`);
		if (seen.has(model.id)) throw new Error(`${label}: duplicate catalog model "${model.id}"`);
		seen.add(model.id);
		return {
			id: model.id,
			...model.name === void 0 ? {} : { name: model.name },
			...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
			...model.maxTokens === void 0 ? {} : { maxTokens: model.maxTokens },
			...model.inputModalities === void 0 ? {} : { inputModalities: [...model.inputModalities] },
			...model.wire === void 0 ? {} : { wire: model.wire }
		};
	});
}
/** Re-raise an external or plugin-specific failure without losing its code or facts.
* DSH 0.2.2 narrows the constructor to built-in codes and adds fromFailure;
* earlier supported hosts accept arbitrary codes in the constructor instead.
*/
function llmErrorFromFailure(failure$1, options) {
	const constructor = LlmError;
	if (typeof constructor.fromFailure === "function") return constructor.fromFailure(failure$1, options);
	return new LlmError(failure$1.message, failure$1.code, {
		...failure$1,
		...options
	});
}
/**
* The code for an account Google has disabled for a terms-of-service violation.
*
* The cast is deliberate. `BuiltinLlmFailureCode` is a closed union of the
* codes dsh-llm ships, and none of them distinguishes a permanently suspended
* account from a broken credential; widening that union is upstream's call, not
* this plugin's. At runtime an LlmError accepts any non-empty string as its
* code, so the value survives construction and reaches the UI intact, where
* rendering previously showed every `AUTH` as an invalid API key and hid the
* real reason the account was rejected.
*/
const ACCOUNT_SUSPENDED_CODE = "ACCOUNT_SUSPENDED";
/**
* Decide whether a 403 body reports an account Google has disabled for a
* terms-of-service violation.
*
* Some Google-backed routes answer a ToS ban with a Google RPC
* error carrying `details[].reason: "TOS_VIOLATION"`, an appeal URL, and the
* wording "This service has been disabled in this account for violation of
* Terms of Service". That is a permanent state of the account, not a rejected
* request: re-authenticating cannot lift it and only an appeal can. Matching the
* reason token rather than parsing the envelope keeps this working across the
* response's positional variations, and the whole body is searched so a detail
* object beyond the displayed 500-character prefix still decides the code.
* @param body - the complete response body.
* @returns whether the body carries the ToS-violation reason.
*/
function googleAccountSuspended(body) {
	return body.includes("TOS_VIOLATION");
}
/**
* Build an LlmError from a non-2xx provider response, mapping the status to a
* stable code and, for a rate-limited request, the disclosed reset instant to
* the `providerRetryAfterMs` the retry plugin waits out.
*
* A 429 classifies as `RATE_LIMIT` on the strength of the status alone, ahead
* of the quota-wording check. On these routes there is no terminal quota to
* distinguish: a subscription has no balance to top up, only a window that
* reopens, and providers announce an exhausted window with wording
* (`usage_limit_reached`) the shared classifier reads as permanent.
* @param response - the failed response.
* @param label - diagnostic prefix naming the provider API.
* @param options - the calling provider's rate-limit reader and warning sink.
* @returns the classified error.
*/
async function httpLlmError(response, label, options = {}) {
	let body = "";
	try {
		body = await response.text();
	} catch {}
	const shown = body.slice(0, 500);
	const rawRequestId = options.requestIdHeader === void 0 ? void 0 : response.headers.get(options.requestIdHeader)?.trim();
	const requestId = rawRequestId !== void 0 && rawRequestId.length > 0 ? rawRequestId : void 0;
	const requestTag = requestId === void 0 || options.requestIdHeader === void 0 ? "" : ` [${options.requestIdHeader}: ${requestId}]`;
	const message = shown.length > 0 ? `${label} error (HTTP ${String(response.status)})${requestTag}: ${shown}` : `${label} error (HTTP ${String(response.status)})${requestTag}`;
	let code;
	if (response.status === 401) code = "AUTH";
	else if (response.status === 403) code = googleAccountSuspended(body) ? ACCOUNT_SUSPENDED_CODE : "AUTH";
	else if (response.status === 429) code = "RATE_LIMIT";
	else if (isQuotaExceededError(shown)) code = QUOTA_EXCEEDED_CODE;
	else if (response.status === 400 && isContextWindowExceededError(shown)) code = CONTEXT_WINDOW_EXCEEDED_CODE;
	else if (response.status === 408 || response.status === 504) code = "TIMEOUT";
	else if (response.status >= 500) code = "SERVER";
	else code = `HTTP_${String(response.status)}`;
	const now = Date.now();
	const rateLimited = response.status === 429;
	const reset = rateLimited ? options.rateLimitReset?.(response, body, now) ?? retryAfterInstant(response, now) : retryAfterInstant(response, now);
	if (reset === void 0 && rateLimited) options.onWarn?.(`${label}: ${rateLimitDiagnostics(response, body)}`);
	return new LlmError(message, code, {
		status: response.status,
		...reset === void 0 ? {} : { providerRetryAfterMs: waitFromReset(reset, now) },
		...requestId === void 0 ? {} : { requestId }
	});
}
/**
* Parse a response's `retry-after` header (seconds) into milliseconds.
* @param response - the failed response.
* @returns the delay in ms, or undefined when absent/unusable.
*/
function parseRetryAfterMs(response) {
	const retryAfter$1 = response.headers.get("retry-after");
	if (retryAfter$1 === null) return void 0;
	const seconds = Number(retryAfter$1);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1e3 : void 0;
}
/**
* Create an idle watchdog chained to the caller's signal.
* @param caller - the request's own abort signal, when present.
* @param timeoutMs - maximum idle interval while a stream read is outstanding.
* @returns the watchdog; always {@link IdleWatchdog.stop} it when the stream ends.
*/
function idleWatchdog(caller, timeoutMs) {
	const controller = new AbortController();
	let expired = false;
	let timer;
	const arm = () => {
		if (timer !== void 0) clearTimeout(timer);
		timer = setTimeout(() => {
			expired = true;
			controller.abort(/* @__PURE__ */ new Error(`stream idle timeout after ${String(timeoutMs)}ms`));
		}, timeoutMs);
		timer.unref();
	};
	const onCallerAbort = () => controller.abort(caller?.reason);
	if (caller?.aborted === true) controller.abort(caller.reason);
	else caller?.addEventListener("abort", onCallerAbort, { once: true });
	arm();
	return {
		signal: controller.signal,
		pulse: arm,
		pause() {
			if (timer !== void 0) clearTimeout(timer);
		},
		stop() {
			if (timer !== void 0) clearTimeout(timer);
			caller?.removeEventListener("abort", onCallerAbort);
		},
		timedOut: () => expired
	};
}
/**
* Classify a thrown fetch failure. Caller cancellation maps to ABORTED, idle
* expiry to TIMEOUT, and everything else (DNS, TLS, refused connection) to
* TRANSPORT with the cause chained.
* @param label - diagnostic prefix naming the provider API.
* @param error - the thrown value.
* @param watchdog - the request's idle watchdog.
* @param caller - the request's own abort signal, when present.
* @returns the classified error.
*/
function mapFetchFailure(label, error, watchdog, caller) {
	if (watchdog.timedOut()) return new LlmError(`${label} stream idle timeout`, "TIMEOUT", { cause: error });
	if (caller?.aborted === true) return new LlmError(`${label} request aborted by caller`, "ABORTED", { cause: error });
	if (error instanceof LlmError) return error;
	return new LlmError(`${label} request failed`, "TRANSPORT", { cause: error });
}
/** OAuth token-endpoint failure carrying the provider's `error` code when it sent one. */
var OAuthEndpointError = class extends Error {
	/** HTTP status of the token endpoint response. */
	status;
	/** The provider's OAuth `error` code (e.g. `invalid_grant`), when present. */
	oauthCode;
	/**
	* The endpoint's `retry-after`, in ms, when it sent one. Usage/models
	* endpoints reuse this error type and can rate-limit progressively (each
	* hit within the window extends the next one), so a caller retrying on a
	* fixed schedule instead of honoring this can keep an account locked out
	* indefinitely.
	*/
	retryAfterMs;
	constructor(message, status, oauthCode, retryAfterMs$1) {
		super(message);
		this.name = "OAuthEndpointError";
		this.status = status;
		this.oauthCode = oauthCode;
		this.retryAfterMs = retryAfterMs$1;
	}
};
/**
* Read an OAuth JSON error body into an {@link OAuthEndpointError}. Two body
* shapes are understood: RFC 6749 (`{ error: "invalid_grant", error_description }`)
* and the OpenAI API envelope the auth.openai.com token endpoint now answers
* with (`{ error: { code: "refresh_token_reused", message } }`). The code
* must land in `oauthCode` either way — the permanent-failure classifiers
* key on it, and an unrecognized shape would keep a dead login forever.
* @param response - the failed token-endpoint response.
* @param label - diagnostic prefix naming the provider.
* @returns the error to throw.
*/
async function oauthEndpointError(response, label) {
	let oauthCode;
	let detail = "";
	try {
		const parsed = await response.json();
		if (typeof parsed.error === "string") oauthCode = parsed.error;
		else if (typeof parsed.error === "object" && parsed.error !== null) {
			const nested = parsed.error;
			if (typeof nested.code === "string" && nested.code.length > 0) oauthCode = nested.code;
			if (typeof nested.message === "string") detail = nested.message;
		}
		if (typeof parsed.error_description === "string") detail = parsed.error_description;
		if (detail.length === 0) detail = oauthCode ?? "";
	} catch {}
	return new OAuthEndpointError(detail.length > 0 ? `${label} token endpoint error (HTTP ${String(response.status)}): ${detail}` : `${label} token endpoint error (HTTP ${String(response.status)})`, response.status, oauthCode, parseRetryAfterMs(response));
}
/**
* Per-provider session freshness: loads the stored session, refreshes
* proactively inside the preempt window or on demand after a 401, and
* coalesces concurrent refreshes behind one in-flight promise. Permanent
* refresh failures delete the stored session and surface INVALID_CREDENTIAL
* with a re-login hint; transient failures fall back to a still-valid token.
*/
var TokenManager = class {
	inflight;
	/** The session whose refresh token the in-flight refresh is spending. */
	attempted;
	constructor(options) {
		this.options = options;
		this.options = options;
	}
	/**
	* Read the stored session without any refresh side effect. Catalog queries
	* (`listModels`) use this to decide whether the provider is logged in.
	* @returns the stored session, or `undefined` when logged out.
	*/
	peek() {
		return this.options.load();
	}
	/**
	* Whether a session is currently stored (cheap; never refreshes).
	* @returns true when logged in.
	*/
	async hasSession() {
		return await this.options.load() !== void 0;
	}
	/**
	* Resolve a usable session, refreshing proactively or on demand.
	* @param forceRefresh - refresh regardless of expiry (used after a 401).
	* @returns the persisted session to send.
	* @throws LlmError MISSING_CREDENTIAL when logged out, INVALID_CREDENTIAL
	*   when the refresh grant is permanently rejected.
	*/
	async session(forceRefresh = false) {
		const session = await this.options.load();
		if (session === void 0) throw new LlmError(`dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; log in via Settings → Subscriptions in the dsh web app`, "MISSING_CREDENTIAL");
		if (!forceRefresh && session.expiresAt - Date.now() > this.options.preemptMs) return session;
		this.inflight ??= this.doRefresh(session).finally(() => {
			this.inflight = void 0;
		});
		try {
			return await this.inflight;
		} catch (error) {
			if (this.options.isPermanent(error)) {
				const attempted = this.attempted;
				const stored = await this.options.load();
				if (stored !== void 0 && attempted !== void 0 && stored.refreshToken !== attempted.refreshToken) return stored;
				await this.options.remove(attempted);
				this.options.onRemoved?.();
				throw new LlmError(`${this.options.displayName} login expired or was revoked; log in again via Settings → Subscriptions`, "INVALID_CREDENTIAL", { cause: error });
			}
			if (error instanceof LlmError && error.code === "MISSING_CREDENTIAL") throw error;
			if (!forceRefresh && session.expiresAt > Date.now()) return session;
			throw error instanceof LlmError ? error : new LlmError(`${this.options.displayName} token refresh failed`, "AUTH", { cause: error });
		}
	}
	async doRefresh(session) {
		const current$2 = await this.options.load();
		if (current$2 !== void 0 && current$2.accessToken !== session.accessToken && current$2.expiresAt - Date.now() > this.options.preemptMs) return current$2;
		const attempted = current$2 ?? session;
		this.attempted = attempted;
		const next = await this.options.refresh(attempted);
		await this.options.save(next, attempted);
		return next;
	}
};
/** Bound on one account catalog fetch or usage poll — a hang must not block the picker. */
const DISCOVERY_TIMEOUT_MS = 1e4;
/** Cancel one caller's wait without cancelling catalog work shared with other callers. */
async function withAbortSignal(work, signal) {
	signal?.throwIfAborted();
	if (signal === void 0) return work();
	return new Promise((resolve, reject) => {
		const cleanup = () => signal.removeEventListener("abort", abort);
		const abort = () => {
			cleanup();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve().then(() => {
			signal.throwIfAborted();
			return work();
		}).then((value) => {
			cleanup();
			resolve(value);
		}, (error) => {
			cleanup();
			reject(error);
		});
	});
}
/**
* Run `work` with an aborting signal. Resolves undefined when the timeout
* fires (the fetch is aborted); other failures propagate.
*/
function withTimeout(work, timeoutMs) {
	const signal = AbortSignal.timeout(timeoutMs);
	const aborted = new Promise((resolve) => {
		if (signal.aborted) resolve(void 0);
		else signal.addEventListener("abort", () => resolve(void 0), { once: true });
	});
	return Promise.race([work(signal).then((value) => signal.aborted ? void 0 : value, (error) => {
		if (signal.aborted) return void 0;
		throw error;
	}), aborted]);
}
/** Display name for a wire reasoning-effort identifier. */
function effortDisplayName(effort) {
	return effort === "xhigh" ? "Extra High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
/**
* Fold a configured per-model default effort into a reasoning block, keeping
* the DSH runtime invariant `defaultEffort ∈ efforts` (the runtime rejects an
* unknown default with `INVALID_MODEL_REASONING`).
*
* A configured level the base set does not advertise is *dropped*, not
* appended: for claude/grok/copilot the base is the provider's live catalog,
* i.e. the truth about what the model accepts, so honouring a stale override
* would put an unsupported effort on every single request instead of letting
* the harness reject it before provider I/O. The override then simply falls
* back to the provider's own default until the user picks a level the catalog
* still lists.
*
* `extendable` opts into the opposite rule for a base that is a *built-in
* fallback* rather than discovered truth (codex, whose static effort list is
* known to trail the backend): there, appending the configured level is how a
* newly shipped tier becomes selectable at all.
* @param configuredDefault - the user-configured default effort id, or undefined.
* @param base - the discovered/built-in reasoning block, or undefined.
* @param options - `extendable` marks the base as a fallback that may be extended.
* @returns the merged block, or undefined when neither side contributes one.
*/
function mergeReasoning(configuredDefault, base, options) {
	const detached = base === void 0 ? void 0 : {
		efforts: [...base.efforts],
		...base.defaultEffort === void 0 ? {} : { defaultEffort: base.defaultEffort }
	};
	if (configuredDefault === void 0) return detached;
	const effort = ReasoningEffortId(configuredDefault);
	if (base === void 0) return options?.extendable === true ? {
		efforts: [{
			id: effort,
			name: effortDisplayName(effort)
		}],
		defaultEffort: effort
	} : void 0;
	if (base.efforts.some((entry) => entry.id === effort)) return {
		efforts: [...base.efforts],
		defaultEffort: effort
	};
	if (options?.extendable !== true) return detached;
	return {
		efforts: [...base.efforts, {
			id: effort,
			name: effortDisplayName(effort)
		}],
		defaultEffort: effort
	};
}
/**
* First account catalog that lists `model` (callers pass default-first).
* One failing lookup sits that account out so a sibling's metadata still
* resolves — the same isolation as the picker catalog union.
*/
async function discoverAcrossAccounts(accounts, lookup) {
	for (const account of accounts) try {
		const found = await lookup(account);
		if (found !== void 0) return found;
	} catch {}
}
/** Skip scheduled refreshes when the last successful catalog is this recent. */
const DISCOVERY_TTL_MS = 5 * 6e4;
/**
* Cache for one provider's discovered model catalog. The TTL only decides
* when to REFRESH; it never makes the cache forget: capability metadata
* (reasoning efforts) must stay stable for a session that selected an effort,
* or mid-conversation calls fail UNSUPPORTED_REASONING_EFFORT the moment the
* cache goes stale. `get` awaits freshness unless its caller opts into
* cache-only picker/routing reads. The startup/hourly job owns automatic
* refreshes; `resolveModel` uses {@link resolve}, which serves the last-known
* catalog and only awaits the fetch when nothing is known yet. An optional {@link CatalogPersistence} seeds the
* last-known state across restarts and receives every successful fetch. A 401
* that still fails after a forced token refresh must call {@link invalidate}.
*/
var ModelCatalogCache = class {
	entry;
	inflight;
	/** Settles once the persisted snapshot (when any) has been considered. */
	seeded;
	/** Set by {@link invalidate} so an in-flight disk read cannot resurrect dropped state. */
	seedDisabled = false;
	/** Bumped by {@link invalidate} so a loser in-flight fetch cannot write back. */
	generation = 0;
	constructor(persistence, ttlMs = DISCOVERY_TTL_MS, onChanged) {
		this.persistence = persistence;
		this.ttlMs = ttlMs;
		this.onChanged = onChanged;
	}
	/**
	* The cached catalog when fresh, without fetching.
	* @returns the cached models, or `undefined` when absent or stale.
	*/
	cached() {
		if (this.entry === void 0 || Date.now() - this.entry.at >= this.ttlMs) return void 0;
		return this.entry.models;
	}
	/**
	* The last successfully fetched catalog, ignoring TTL. Used to carry
	* capability metadata forward when a later fetch cannot re-enrich.
	* @returns the last-known models, or `undefined` when nothing has been stored.
	*/
	lastKnown() {
		return this.entry?.models;
	}
	/** Load the persisted snapshot once; a fetch or invalidate that landed first wins. */
	ensureSeeded() {
		if (this.persistence === void 0) return Promise.resolve();
		this.seeded ??= this.persistence.load().then((snapshot) => {
			if (snapshot !== void 0 && this.entry === void 0 && !this.seedDisabled) this.entry = snapshot;
		}, () => void 0);
		return this.seeded;
	}
	/** Run (or join) the single in-flight fetch, updating memory and disk on success. */
	refresh(fetcher) {
		if (this.inflight !== void 0) return this.inflight;
		const gen = this.generation;
		const pending = fetcher().then((models) => {
			if (this.generation !== gen) return models;
			const changed = this.entry === void 0 || JSON.stringify(this.entry.models) !== JSON.stringify(models);
			const snapshot = {
				at: Date.now(),
				models
			};
			this.entry = snapshot;
			this.persistence?.save(snapshot).catch(() => void 0);
			if (changed) this.onChanged?.();
			return models;
		}).finally(() => {
			if (this.generation === gen) this.inflight = void 0;
		});
		this.inflight = pending;
		return pending;
	}
	/**
	* Return the cached catalog when fresh, otherwise fetch and cache it.
	* @param fetcher - performs the provider's model-list request.
	* @param preferCached - serve saved metadata; the startup/hourly job owns automatic refreshes.
	* @returns the discovered models.
	* @throws the fetcher's failure (the `listModels` caller warns and falls back).
	*/
	async get(fetcher, preferCached = false) {
		await this.ensureSeeded();
		const fresh = this.cached();
		if (fresh !== void 0) return fresh;
		if (preferCached && this.entry !== void 0) return this.entry.models;
		return this.refresh(fetcher);
	}
	/**
	* The models for capability resolution. A fresh cache answers directly; a
	* stale one answers immediately from the last-known catalog. Only the
	* startup/hourly job refreshes known metadata automatically; a cold cache
	* awaits one fetch.
	* @param fetcher - performs the provider's model-list request.
	* @returns the models, or `undefined` when nothing is known (the caller
	*   falls back to its static metadata). Never throws.
	*/
	async resolve(fetcher) {
		await this.ensureSeeded();
		const fresh = this.cached();
		if (fresh !== void 0) return fresh;
		const known = this.entry?.models;
		if (known !== void 0) return known;
		try {
			return await this.refresh(fetcher);
		} catch {
			return;
		}
	}
	/** Drop the cached catalog (e.g. after a 401 proved the credential changed). */
	invalidate() {
		this.generation += 1;
		this.entry = void 0;
		this.inflight = void 0;
		this.seedDisabled = true;
		this.persistence?.clear().catch(() => void 0);
	}
};
/** Whether discovery failed because the stored login is gone. */
function isMissingOrInvalidCredential(error) {
	return error instanceof LlmError && (error.code === "MISSING_CREDENTIAL" || error.code === "INVALID_CREDENTIAL");
}
/** Whether discovery stopped because the caller cancelled or the timeout fired. */
function isDiscoveryAborted(error, signal) {
	if (signal?.aborted === true) return true;
	return signal !== void 0 && error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}
/**
* Whether discovery failed because the access token was rejected. After
* {@link discoverOrRetryAuth} this means the token was rejected AGAIN right
* after a forced refresh: the login is dead server-side (revoked) even though
* the refresh grant still answers, so the store keeps the session.
*/
function isDiscoveryAuthFailure(error) {
	return error instanceof OAuthEndpointError && error.status === 401 || error instanceof LlmError && error.code === "AUTH";
}
/**
* Run a catalog fetch, retrying once after a forced token refresh when the
* first attempt is a 401/AUTH. Only {@link ModelCatalogCache.invalidate}s
* when the retry is also an auth failure, so a refresh race cannot erase
* last-known capability metadata.
*/
async function discoverOrRetryAuth(session, catalog, run) {
	try {
		return await run();
	} catch (error) {
		if (isMissingOrInvalidCredential(error) || !isDiscoveryAuthFailure(error)) throw error;
		try {
			await session(true);
			return await run();
		} catch (retryError) {
			if (!isMissingOrInvalidCredential(retryError) && isDiscoveryAuthFailure(retryError)) catalog.invalidate();
			throw retryError;
		}
	}
}
/**
* Keep Codex's session header stable for a supplied, non-empty session ID.
* Existing UUIDs are preserved; other IDs use a SHA-256-derived UUIDv8 (a
* custom deterministic layout). UUID formatting is a client convention,
* not a claim about gateway validation or guaranteed prompt-cache hits.
* Missing and empty IDs have no session identity and receive a fresh UUIDv4.
*/
function deterministicSessionId(sessionId) {
	if (sessionId === void 0 || sessionId.length === 0) return randomUUID();
	const str = String(sessionId);
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str)) return str;
	const bytes = createHash("sha256").update(str).digest().subarray(0, 16);
	bytes[6] = bytes[6] & 15 | 128;
	bytes[8] = bytes[8] & 63 | 128;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

//#endregion
//#region src/translate/resolved.ts
/**
* Wires with text-only tool outputs receive images in a following user turn.
* Defer that turn until all consecutive user messages have been processed:
* parallel tool results can arrive in separate harness messages, and a user
* image message must not interrupt their tool-call/output pairing.
*/
function withToolResultImages(messages) {
	const out = [];
	let images$1 = [];
	const flush = () => {
		if (images$1.length > 0) out.push({
			role: "user",
			content: images$1
		});
		images$1 = [];
	};
	for (const message of messages) {
		if (message.role === "assistant") flush();
		out.push(message);
		if (message.role === "tool") {
			const parts = message.content.filter((part) => part.type === "image" && "dataBase64" in part);
			if (parts.length > 0) images$1.push({
				type: "text",
				text: `Images from tool result ${String(message.toolCallId)}:`
			}, ...parts);
		}
		for (const block of message.content) {
			if (block.type !== "tool-result") continue;
			const parts = block.content.filter((part) => part.type === "image" && "dataBase64" in part);
			if (parts.length > 0) images$1.push({
				type: "text",
				text: `Images from tool result ${String(block.toolCallId)}:`
			}, ...parts);
		}
	}
	flush();
	return out;
}
/**
* Failure code a host's image-offload executor answers by replacing the oldest
* retained images with text and retrying (`IMAGE_OFFLOAD_REQUIRED_CODE` in
* dsh-llm 0.2+). Spelled out so the build links against older hosts too.
*/
const IMAGE_OFFLOAD_REQUIRED = "IMAGE_OFFLOAD_REQUIRED";
/**
* Whether the installed host records image offloads. Hosts that predate the
* executor never mark images `offloaded`, so asking them to would fail every
* later request instead of shrinking it.
*/
function hostSupportsImageOffload() {
	const exports = llm;
	return exports["IMAGE_OFFLOAD_REQUIRED_CODE"] === IMAGE_OFFLOAD_REQUIRED && typeof exports["offloadedImageText"] === "function";
}
/**
* How many of the oldest images still sent inline must be offloaded before
* the resolved request fits `maxBase64Bytes` of image data; zero when it fits.
* Images are counted depth-first in request order, skipping assistant
* messages, the same order the host's executor selects occurrences in.
* @param messages - the resolved request, after {@link resolveImages}.
* @param maxBase64Bytes - the route's budget for all inline image data.
*/
function requiredImageOffloadCount(messages, maxBase64Bytes) {
	const lengths = [];
	const visit = (blocks) => {
		for (const block of blocks) if (block.type === "image" && "dataBase64" in block) lengths.push(block.dataBase64.length);
		else if (block.type === "tool-result") visit(block.content);
	};
	for (const message of messages) if (message.role !== "assistant") visit(message.content);
	let excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBase64Bytes;
	let count = 0;
	while (excess > 0 && count < lengths.length) {
		excess -= lengths[count];
		count += 1;
	}
	return count;
}
/**
* The request projection for one oversized image, or undefined when it fits.
* An image is oversized when its long edge exceeds `maxEdge`, or when its
* stored bytes exceed `softBytes`; the latter keeps its dimensions and is only
* re-encoded. Hosts before DSH 0.1.7 read a pixel budget (`maxPixels`), later
* ones the target edges (`width`/`height`). DSH 0.2.3 split the byte budget
* into a hard cap (`maxImageBytes`) and a preferred target
* (`imageTargetBytes`) and rejects a target that lacks them; hosts before it
* read the single `maxBytes`. Each host validates only its own fields, so one
* projection carries all of them.
*/
function imageRequestTarget(ref, limit) {
	const maxBytes = limit.softBytes === void 0 ? limit.maxBytes : Math.min(limit.maxBytes, limit.softBytes);
	const budget = {
		maxBytes,
		maxImageBytes: limit.maxBytes,
		imageTargetBytes: maxBytes
	};
	const longEdge = Math.max(ref.width, ref.height);
	if (!(longEdge > limit.maxEdge)) {
		if (limit.softBytes === void 0 || !(ref.bytes !== void 0 && ref.bytes > maxBytes)) return void 0;
		return {
			width: ref.width,
			height: ref.height,
			maxPixels: ref.width * ref.height,
			...budget
		};
	}
	const short = (edge) => Math.max(1, Math.floor(edge * limit.maxEdge / longEdge));
	const width = ref.width >= ref.height ? limit.maxEdge : short(ref.width);
	const height = ref.width >= ref.height ? short(ref.height) : limit.maxEdge;
	return {
		width,
		height,
		maxPixels: width * height,
		...budget
	};
}
/**
* Read path of one stored image for the offload placeholder, so the model can
* reopen an omitted image with its own tools as on the host's built-in routes.
* Undefined when the host predates `resolveImageAttachmentAccess`, no mapper
* is mounted, or the reference cannot be resolved: the placeholder then keeps
* its no-path wording rather than failing the request.
*/
function offloadedImageAccess(attachments, mapHostPath, ref) {
	if (attachments === void 0 || mapHostPath === void 0) return void 0;
	const resolve = llm.resolveImageAttachmentAccess;
	if (typeof resolve !== "function") return void 0;
	try {
		return resolve(attachments, mapHostPath, ref);
	} catch {
		return;
	}
}
/**
* Resolve every ImageBlock's attachment reference to inline base64 bytes.
* Messages without images pass through unchanged. A request carrying an image
* with no attachment service available fails loudly rather than silently
* dropping the image.
* @param messages - the request's conversation messages.
* @param attachments - the deployment's attachment service, when mounted.
* @param signal - cancellation for the storage reads.
* @param limit - the route's outgoing image cap; oversized images are sent
*   downscaled while the stored attachment and history stay untouched.
* @param mapHostPath - the mounted filesystem's host-path mapping; when
*   present, offload placeholders name a read-only copy the model can reopen.
* @returns the same messages with image blocks resolved for the translators.
*/
async function resolveImages(messages, attachments, signal, limit, mapHostPath) {
	const hasImage = (block) => block.type === "image" || block.type === "tool-result" && block.content.some(hasImage);
	if (!messages.some((message) => message.content.some(hasImage))) return messages;
	const hasRetainedImage = (block) => block.type === "image" ? !("offloaded" in block && block.offloaded === true) : block.type === "tool-result" && block.content.some(hasRetainedImage);
	if (attachments === void 0 && messages.some((message) => message.content.some(hasRetainedImage))) throw llmErrorFromFailure({
		message: "dsh-plugin-subscriptions: the request carries an image but no attachments service is mounted; image input requires the harness attachment store",
		code: "UNSUPPORTED"
	});
	const readForRequest = async (ref) => {
		if (attachments === void 0) throw llmErrorFromFailure({
			message: "No attachment service for retained image",
			code: "UNSUPPORTED"
		});
		const target = limit === void 0 ? void 0 : imageRequestTarget(ref, limit);
		if (target !== void 0) try {
			const version = await attachments.readImageRequest(ref, target, signal);
			return {
				data: version.data,
				mediaType: version.mediaType,
				ref: version.attachment
			};
		} catch (error) {
			if (signal?.aborted) throw error;
		}
		const stored = await attachments.readImage(ref, signal);
		return {
			data: stored.data,
			mediaType: stored.ref.mediaType,
			ref: stored.ref
		};
	};
	const resolveBlock = async (block, assistant = false) => {
		if (block.type === "tool-result") return [{
			...block,
			content: (await Promise.all(block.content.map((part) => resolveBlock(part)))).flat()
		}];
		if (block.type !== "image") return [block];
		if ("offloaded" in block && block.offloaded === true) {
			const format = llm.offloadedImageText;
			return [{
				type: "text",
				text: format?.(block.attachment, offloadedImageAccess(attachments, mapHostPath, block.attachment)) ?? `[image omitted to fit request image limits; ${block.attachment.attachmentId}]`
			}];
		}
		const { data, mediaType: sentType, ref } = await readForRequest(block.attachment);
		const { attachmentId, mediaType, bytes, width, height, name: name$1 } = ref;
		const image = {
			type: "image",
			mediaType: sentType,
			dataBase64: Buffer.from(data).toString("base64")
		};
		if (assistant) return [image];
		return [image, {
			type: "text",
			text: `Image reference (for image_generate.referenceImages): ${JSON.stringify({
				attachmentId,
				mediaType,
				bytes,
				width,
				height,
				...name$1 === void 0 ? {} : { name: name$1 }
			})}`
		}];
	};
	return Promise.all(messages.map(async (message) => ({
		...message,
		content: (await Promise.all(message.content.map((block) => resolveBlock(block, message.role === "assistant")))).flat()
	})));
}

//#endregion
//#region src/translate/sse.ts
/**
* Decode an SSE byte stream into events.
* @param stream - raw response bytes; reads may split anywhere, including mid-UTF-8 sequence.
* @param onActivity - called on every received chunk and comment line; drives the idle watchdog.
* @returns events in arrival order.
*/
async function* parseSse(stream, onActivity) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let dataLines = [];
	let eventName;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			onActivity?.();
			pending += decoder.decode(value, { stream: true });
			let newline = pending.indexOf("\n");
			while (newline >= 0) {
				let line = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.length === 0) {
					if (dataLines.length > 0) yield {
						data: dataLines.join("\n"),
						...eventName === void 0 ? {} : { event: eventName }
					};
					dataLines = [];
					eventName = void 0;
				} else if (line.startsWith(":")) onActivity?.();
				else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
				else if (line.startsWith("event:")) eventName = line.slice(6).replace(/^ /, "");
			}
		}
	} finally {
		try {
			await reader.cancel();
		} catch {}
		reader.releaseLock();
	}
}

//#endregion
//#region src/translate/responses.ts
/** Flatten a tool result's content to plain text for `function_call_output`. */
function toolResultText$1(block) {
	return block.content.map((part) => part.type === "text" ? part.text : "").join("");
}
/**
* Convert harness messages into Responses `instructions` + `input` items.
* System-role messages become `instructions`; an explicit `system` argument
* wins over them when both exist. Reasoning blocks are never replayed in
* their text form: a Responses model continuing past a tool call needs its
* reasoning back as the provider's completed reasoning items (id, summary,
* and the ENCRYPTED payload), so `reasoningFor` may resolve per-call
* captured items, replayed ahead of the matching function_call item. Images
* must arrive pre-resolved
* ({@link TranslatableMessage}); an unresolved ImageBlock is skipped because
* its bytes are unreachable here.
* @param messages - ordered conversation messages with resolved images.
* @param system - explicit system prompt, which takes precedence.
* @param reasoningFor - resolves one tool call id to the COMPLETED reasoning
*   items captured for it (id, summary, status, encrypted payload), replayed
*   ahead of the matching function_call item, when the adapter kept them.
* @returns request fields ready to merge into the request body.
*/
function toResponsesInput(messages, system, reasoningFor) {
	const input = [];
	const systemTexts = [];
	let lastReplay;
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			for (const block of message.content) if (block.type === "text") systemTexts.push(block.text);
			continue;
		}
		if (message.role === "tool") {
			const callId = message.toolCallId ?? message.tool_call_id ?? (message.source?.kind === "tool" ? String(message.source.callId) : void 0);
			if (callId === void 0) throw new LlmError("tool result has no call id", "INVALID_REQUEST");
			input.push({
				type: "function_call_output",
				call_id: callId,
				output: message.content.map((block) => block.type === "text" ? block.text : "").join("")
			});
			continue;
		}
		const role = message.role;
		let content = [];
		const flushMessage = () => {
			if (content.length === 0) return;
			input.push({
				type: "message",
				role,
				content
			});
			content = [];
		};
		for (const block of message.content) switch (block.type) {
			case "text":
				content.push({
					type: role === "assistant" ? "output_text" : "input_text",
					text: block.text
				});
				break;
			case "tool-call": {
				flushMessage();
				const encrypted = reasoningFor?.(String(block.id));
				if (encrypted !== void 0 && encrypted !== lastReplay) {
					for (const item of encrypted) input.push({
						type: "reasoning",
						...item.id === void 0 ? {} : { id: item.id },
						...item.summary === void 0 ? {} : { summary: item.summary },
						...item.status === void 0 ? {} : { status: item.status },
						encrypted_content: item.encrypted_content
					});
					lastReplay = encrypted;
				}
				input.push({
					type: "function_call",
					call_id: String(block.id),
					name: block.name,
					arguments: block.arguments
				});
				break;
			}
			case "tool-result":
				flushMessage();
				input.push({
					type: "function_call_output",
					call_id: String(block.toolCallId),
					output: toolResultText$1(block)
				});
				break;
			case "image":
				if ("dataBase64" in block) content.push({
					type: "input_image",
					image_url: `data:${block.mediaType};base64,${block.dataBase64}`
				});
				break;
			default: break;
		}
		flushMessage();
	}
	const instructions = system ?? (systemTexts.length > 0 ? systemTexts.join("\n\n") : void 0);
	return {
		...instructions === void 0 ? {} : { instructions },
		input
	};
}
/**
* Map harness tool schemas to Responses function tools.
*
* OpenAI Responses may normalize schemas into strict mode when `strict` is
* omitted. Codex and Copilot opt out to preserve harness optional parameters;
* this does not prevent a model from voluntarily supplying optional fields.
* Other providers keep their existing defaults unless explicitly opted out.
* @param tools - tool schemas from the request.
* @param options - provider-specific opt-out from strict schema normalization.
* @returns Responses `tools` array entries.
*/
function toResponsesTools(tools, options = {}) {
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...options.strict === void 0 ? {} : { strict: options.strict }
	}));
}
/**
* Map Responses usage to disjoint harness counts (cached input is subtracted
* out of `inputTokens` and reported as `cacheReadTokens`).
* @param usage - wire usage from `response.completed`.
* @returns harness token usage.
*/
function mapResponsesUsage(usage) {
	const cached = usage.input_tokens_details?.cached_tokens;
	const reasoning = usage.output_tokens_details?.reasoning_tokens;
	return {
		inputTokens: usage.input_tokens - (cached ?? 0),
		outputTokens: usage.output_tokens,
		...cached !== void 0 ? { cacheReadTokens: cached } : {},
		...reasoning !== void 0 ? { reasoningTokens: reasoning } : {}
	};
}
/**
* Read the provider's own backoff hint off a Responses error payload.
*
* Overload shedding arrives as
* `{"error":{"code":"server_is_overloaded","headers":{"retry-after":"317","retry-after-ms":"317000"}}}`.
* The retry plugin honours `providerRetryAfterMs` for every retryable code
* (see `httpLlmError`), so surfacing it here replaces a blind exponential
* backoff with the delay upstream actually asked for.
* @param headers - the error payload's `headers` member, when present.
* @returns the wait in ms, or undefined when the payload carried none.
*/
function retryAfterMsFromPayload(headers) {
	if (typeof headers !== "object" || headers === null) return void 0;
	const record$1 = headers;
	for (const [name$1, multiplier] of [["retry-after-ms", 1], ["retry-after", 1e3]]) {
		const raw = record$1[name$1];
		if (typeof raw !== "number" && typeof raw !== "string") continue;
		const value = Number(raw);
		if (!Number.isFinite(value) || value <= 0) continue;
		const delay = Math.max(1, Math.round(value * multiplier));
		if (Number.isSafeInteger(delay) && delay <= 2147483647) return delay;
	}
}
/**
* Classify a Responses failure payload into a thrown LlmError.
* @param code - provider error code, when present.
* @param message - provider error message, when present.
* @param headers - the payload's `headers` member, carrying `retry-after`.
* @returns the mapped error (context overflow, quota, otherwise SERVER).
*/
function responsesFailure(code, message, headers) {
	const text = message ?? code ?? "the provider reported a failed response";
	const detail = `${code ?? ""} ${message ?? ""}`;
	const retryAfterMs$1 = retryAfterMsFromPayload(headers);
	const extra = retryAfterMs$1 === void 0 ? {} : { providerRetryAfterMs: retryAfterMs$1 };
	if (code === "context_window_exceeded" || isContextWindowExceededError(detail)) return new LlmError(text, CONTEXT_WINDOW_EXCEEDED_CODE, extra);
	if (code !== void 0 && /insufficient|quota/i.test(code) || isQuotaExceededError(detail)) return new LlmError(text, QUOTA_EXCEEDED_CODE, extra);
	return new LlmError(text, "SERVER", extra);
}
/** Assemble the final ContentBlock for one open block. */
function closeBlock$2(block) {
	switch (block.kind) {
		case "text": return {
			type: "text",
			text: block.text
		};
		case "reasoning": return {
			type: "reasoning",
			text: block.text
		};
		case "tool-call": return {
			type: "tool-call",
			id: ToolCallId(block.callId),
			name: block.name ?? "",
			arguments: block.text
		};
	}
}
/**
* Push-model Responses SSE translator: feed each parsed event object to
* {@link push} and collect the emitted harness StreamChunks. Block indexes
* are allocated in first-seen order; `usage` is emitted before the terminal
* `finish`, and nothing is emitted after it. Terminal provider failures
* throw {@link LlmError}.
*/
var ResponsesStreamTranslator = class {
	blocks = /* @__PURE__ */ new Map();
	order = [];
	nextIndex = 0;
	sawToolCall = false;
	declaredCalls = /* @__PURE__ */ new Set();
	completedCallItems = /* @__PURE__ */ new Set();
	/** Set once `response.completed` produced the terminal finish chunk. */
	terminated = false;
	open(key, kind, chunks, callId = "", name$1) {
		const block = {
			key,
			index: this.nextIndex++,
			kind,
			text: "",
			callId,
			...name$1 === void 0 ? {} : { name: name$1 }
		};
		this.blocks.set(key, block);
		this.order.push(block);
		chunks.push({
			type: "block-start",
			index: block.index,
			blockType: kind
		});
		return block;
	}
	textBlock(key, chunks) {
		return this.blocks.get(key) ?? this.open(key, "text", chunks);
	}
	reasoningBlock(key, chunks) {
		return this.blocks.get(key) ?? this.open(key, "reasoning", chunks);
	}
	close(key, chunks) {
		const block = this.blocks.get(key);
		if (block === void 0) return;
		this.blocks.delete(key);
		chunks.push({
			type: "block-end",
			index: block.index,
			block: closeBlock$2(block)
		});
	}
	/** Close every still-open block for one output item (prefix match on the key). */
	closeItem(itemId, chunks) {
		for (const key of [...this.blocks.keys()]) if (key.startsWith(`${itemId}:`)) this.close(key, chunks);
	}
	/** Close every still-open block (provider ended the response without done events). */
	closeAll(chunks) {
		for (const block of this.order) this.closeKeyIfOpen(block, chunks);
	}
	closeKeyIfOpen(block, chunks) {
		for (const [key, candidate] of this.blocks) if (candidate === block) {
			this.blocks.delete(key);
			chunks.push({
				type: "block-end",
				index: block.index,
				block: closeBlock$2(block)
			});
			return;
		}
	}
	/**
	* Process one parsed Responses SSE event.
	* @param event - the parsed event object.
	* @returns the StreamChunks this event produced (possibly none).
	*/
	push(event) {
		if (this.terminated) return [];
		const chunks = [];
		if ((event.type === "response.output_item.added" || event.type === "response.output_item.done") && event.item?.type === "function_call") this.declaredCalls.add(typeof event.item.call_id === "string" ? event.item.call_id : "");
		if (event.type === "response.function_call_arguments.done") this.completedCallItems.add(typeof event.item_id === "string" ? `${event.item_id}:call` : "");
		switch (event.type) {
			case "response.output_item.added": {
				const item = event.item;
				if (item?.type === "function_call" && item.id !== void 0) {
					this.sawToolCall = true;
					const callId = item.call_id ?? "";
					const block = this.open(`${item.id}:call`, "tool-call", chunks, callId, item.name);
					chunks.push({
						type: "tool-call-delta",
						index: block.index,
						id: ToolCallId(callId),
						...item.name === void 0 ? {} : { name: item.name },
						argumentsDelta: ""
					});
				}
				return chunks;
			}
			case "response.output_text.delta": {
				const key = `${event.item_id ?? ""}:text:${String(event.content_index ?? 0)}`;
				const block = this.textBlock(key, chunks);
				block.text += event.delta ?? "";
				chunks.push({
					type: "text-delta",
					index: block.index,
					text: event.delta ?? ""
				});
				return chunks;
			}
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta": {
				const sub = event.summary_index ?? event.content_index ?? 0;
				const key = `${event.item_id ?? ""}:reason:${String(sub)}`;
				const block = this.reasoningBlock(key, chunks);
				block.text += event.delta ?? "";
				chunks.push({
					type: "reasoning-delta",
					index: block.index,
					text: event.delta ?? ""
				});
				return chunks;
			}
			case "response.function_call_arguments.delta": {
				const key = `${event.item_id ?? ""}:call`;
				let block = this.blocks.get(key);
				if (block === void 0) {
					this.sawToolCall = true;
					block = this.open(key, "tool-call", chunks);
				}
				block.text += event.delta ?? "";
				chunks.push({
					type: "tool-call-delta",
					index: block.index,
					id: ToolCallId(block.callId),
					...block.name === void 0 ? {} : { name: block.name },
					argumentsDelta: event.delta ?? ""
				});
				return chunks;
			}
			case "response.output_item.done": {
				const item = event.item;
				if (item === void 0 || item.id === void 0) return chunks;
				if (item.type === "function_call") {
					const key = `${item.id}:call`;
					const block = this.blocks.get(key);
					if (block !== void 0 && block.text.length === 0 && item.arguments !== void 0) block.text = item.arguments;
					this.close(key, chunks);
				} else if (item.type === "message") {
					if (![...this.blocks.keys()].some((key) => key.startsWith(`${item.id}:text:`))) for (const [partIndex, part] of (item.content ?? []).entries()) {
						if (part?.type !== "output_text" || typeof part.text !== "string") continue;
						const block = this.open(`${item.id}:text:${partIndex}`, "text", chunks);
						block.text = part.text;
						this.close(`${item.id}:text:${partIndex}`, chunks);
					}
					this.closeItem(item.id, chunks);
				} else this.closeItem(item.id, chunks);
				return chunks;
			}
			case "response.completed": {
				for (const item of event.response?.output ?? []) if (item.type === "function_call") this.declaredCalls.add(typeof item.call_id === "string" ? item.call_id : "");
				const callBlocks = this.order.filter((block) => block.kind === "tool-call");
				const representedCalls = new Set(callBlocks.map((block) => block.callId));
				const representedItems = new Set(callBlocks.map((block) => block.key));
				const missingCall = [...this.declaredCalls].some((id) => id.length === 0 || !representedCalls.has(id)) || [...this.completedCallItems].some((key) => key.length === 0 || !representedItems.has(key));
				this.terminated = true;
				this.closeAll(chunks);
				const usage = event.response?.usage;
				if (usage !== void 0) chunks.push({
					type: "usage",
					usage: mapResponsesUsage(usage)
				});
				if (missingCall) chunks.push({
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: "completed response contains an unassembled function call",
							code: "MALFORMED_RESPONSE"
						}
					}
				});
				else if (this.order.length === 0) chunks.push({
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: "model returned a completed response with no content",
							code: EMPTY_RESPONSE_CODE
						}
					}
				});
				else chunks.push({
					type: "finish",
					reason: { kind: this.sawToolCall ? "tool-calls" : "stop" }
				});
				return chunks;
			}
			case "response.failed": throw responsesFailure(event.response?.error?.code, event.response?.error?.message, event.response?.error?.headers);
			case "response.incomplete": throw responsesFailure(event.response?.incomplete_details?.reason, event.response?.error?.message ?? `the provider reported an incomplete response (${event.response?.incomplete_details?.reason ?? "unknown reason"})`);
			case "error": throw responsesFailure(event.error?.code ?? event.code, event.error?.message ?? event.message, event.error?.headers);
			default: return chunks;
		}
	}
};
/**
* Consume a Responses SSE byte stream and yield harness StreamChunks.
* @param stream - raw response body.
* @param onActivity - transport-activity callback for the idle watchdog.
* @param transform - optional per-event rewrite applied before translation
*   (Copilot's gateway mints a fresh item id per event; the adapter rewrites
*   them into stable per-item keys).
* @returns the chunk stream; throws when the stream ends before `response.completed`.
*/
async function* streamResponses(stream, onActivity, transform) {
	const translator = new ResponsesStreamTranslator();
	for await (const sseEvent of parseSse(stream, onActivity)) {
		let event;
		try {
			event = JSON.parse(sseEvent.data);
		} catch {
			throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, "MALFORMED_RESPONSE");
		}
		if (transform !== void 0) event = transform(event);
		yield* translator.push(event);
		if (translator.terminated) return;
	}
	throw new LlmError("Responses SSE stream ended before response.completed", "STREAM_CLOSED");
}

//#endregion
//#region src/providers/accounts.ts
/** Catalog sort hint when the provider advertised one (Codex `priority`). */
function catalogPriority(model) {
	const ranked = model;
	return typeof ranked.priority === "number" ? ranked.priority : Number.MAX_SAFE_INTEGER;
}
/**
* Merge per-account catalogs, keeping the first occurrence of each model id.
* Rows that carry a numeric `priority` (Codex discovery) are then ordered by
* it so a model only the second account lists — e.g. `gpt-5.6-sol` — still
* sits with its generation instead of being appended after the default
* account's older ids.
*/
async function unionAccountCatalogs(accounts, listOne, options) {
	const timeoutMs = options?.timeoutMs;
	const caller = options?.signal;
	const catalogs = await Promise.all(accounts.map(async (account) => {
		try {
			if (timeoutMs === void 0) return await listOne(account, caller);
			return await withTimeout((timeoutSignal) => listOne(account, caller === void 0 ? timeoutSignal : AbortSignal.any([timeoutSignal, caller])), timeoutMs) ?? [];
		} catch (error) {
			if (caller?.aborted === true) throw error;
			return [];
		}
	}));
	const seen = /* @__PURE__ */ new Set();
	const models = [];
	for (const catalog of catalogs) for (const model of catalog) {
		if (seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	models.sort((left, right) => catalogPriority(left) - catalogPriority(right));
	return models;
}
var AccountTokenManager = class {
	managers = /* @__PURE__ */ new Map();
	io;
	constructor(options) {
		this.options = options;
		const provider = options.provider;
		this.io = options.io ?? {
			list: () => listAccounts(provider),
			get: (account) => getAccountSession(provider, account),
			save: (account, session, attempted) => saveAccountSession(provider, account, session, void 0, provider === "google-ai-ultra" ? attempted : void 0),
			remove: (account, attempted) => deleteAccountSession(provider, account, void 0, provider === "google-ai-ultra" && attempted ? (current$2) => current$2.accessToken === attempted.accessToken && current$2.refreshToken === attempted.refreshToken : void 0),
			resolve: (account) => resolveAccountKey(provider, account)
		};
	}
	/** The provider's accounts, default first (straight from the store). */
	list() {
		return this.io.list();
	}
	/** The default account's key, or undefined when logged out. */
	async defaultAccount() {
		return (await this.list())[0]?.key;
	}
	/**
	* Resolve a usable session for one account (default when omitted),
	* refreshing proactively or on demand.
	* @param account - the account key; the default account when undefined.
	* @param forceRefresh - refresh regardless of expiry (used after a 401).
	* @returns the persisted session to send.
	* @throws LlmError MISSING_CREDENTIAL when the account is not logged in.
	*/
	async session(account, forceRefresh = false) {
		const requested = account ?? await this.defaultAccount();
		if (requested === void 0) throw this.missingCredential();
		const key = await this.resolveAccount(requested);
		return this.tokensFor(key).session(forceRefresh);
	}
	/** Resolve a legacy alias before it reaches any per-account manager or cache. */
	resolveAccount(account) {
		return this.io.resolve?.(account) ?? Promise.resolve(account);
	}
	/** Read an account's stored session without any refresh side effect. */
	async peek(account) {
		return this.io.get(account === void 0 ? void 0 : await this.resolveAccount(account));
	}
	/** Whether a session is stored for the account (cheap; never refreshes). */
	async hasSession(account) {
		return await this.peek(account) !== void 0;
	}
	/** The TokenManager bound to one account (created lazily, then cached). */
	tokensFor(account) {
		let manager = this.managers.get(account);
		if (manager === void 0) {
			const io = this.io;
			let boundAccount = account;
			manager = new TokenManager({
				displayName: this.options.displayName,
				...this.options.makeOptions(account),
				load: () => io.get(boundAccount),
				save: async (session, attempted) => {
					await io.save(boundAccount, session, attempted);
					const canonical = await this.resolveAccount(boundAccount);
					if (canonical !== boundAccount) {
						this.managers.set(canonical, manager);
						if (this.managers.get(boundAccount) === manager) this.managers.delete(boundAccount);
						boundAccount = canonical;
					}
				},
				remove: (attempted) => io.remove(boundAccount, attempted),
				onRemoved: () => {
					this.options.onAccountRemoved?.(boundAccount);
				}
			});
			this.managers.set(account, manager);
		}
		return manager;
	}
	/** The logged-out error, mirroring TokenManager's own message. */
	missingCredential() {
		return new LlmError(`dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; log in via Settings → Subscriptions in the dsh web app`, "MISSING_CREDENTIAL");
	}
};

//#endregion
//#region src/providers/codex.ts
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_API_URL = "https://chatgpt.com/backend-api/codex/responses";
const CODEX_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";
const CODEX_CALLBACK_PATH = "/auth/callback";
/** Refresh when the access token has less than this much life left. */
const CODEX_PREEMPT_MS = 5 * 6e4;
/**
* Body fields the backend uses to name a reset. A window-exhaustion rejection
* carries `usage_limit_reached` with the seconds left on the window — the case
* that used to classify as a terminal quota and never be retried at all.
*/
const CODEX_RESET_FIELDS = [
	"resets_in_seconds",
	"reset_after_seconds",
	"resets_at",
	"reset_at"
];
/**
* Reads the reset instant of the Codex window that rejected a request.
*
* Body only. The `x-codex-{primary,secondary}-reset-after-seconds` headers are
* rollover snapshots the backend attaches to every response, one per window,
* so they say nothing about which window refused: a burst 429 that would clear
* in seconds still carries a primary rollover hours out, and reading it would
* park the turn for those hours. They reach the operator through
* `rateLimitDiagnostics` instead.
*/
const codexRateLimitReset = (_response, body, now) => resetFromFields(jsonBody(body), CODEX_RESET_FIELDS, now);
/** A Codex limit can arrive inside a 200 SSE stream rather than as HTTP 429. */
function checkCodexStreamLimit(event) {
	const error = event.type === "response.failed" ? event.response?.error : event.type === "error" ? event.error ?? event : void 0;
	if (!error || ![error.code, error.type].some(code => code === "rate_limit_exceeded" || code === "usage_limit_reached" || code === "usage_limit_exceeded")) return event;
	const now = Date.now();
	const reset = resetFromFields(error, CODEX_RESET_FIELDS, now);
	const delay = reset === void 0 ? retryAfterMsFromPayload(error.headers) : waitFromReset(reset, now);
	const message = typeof error.message === "string" && error.message.length ? error.message : "Codex usage limit reached";
	throw new LlmError(message, "RATE_LIMIT", { providerRetryAfterMs: delay });
}
/** Default instruction when the request carries no system prompt. */
const DEFAULT_CODEX_INSTRUCTIONS = "You are Codex, a coding agent based on GPT-5. Help the user with their software engineering tasks.";
/** Refresh-grant rejections that mean the login is gone for good. */
const PERMANENT_REFRESH_CODES = new Set([
	"refresh_token_expired",
	"refresh_token_reused",
	"refresh_token_invalidated",
	"invalid_grant"
]);
const CODEX_EFFORTS = [
	{
		id: ReasoningEffortId("minimal"),
		name: "Minimal"
	},
	{
		id: ReasoningEffortId("low"),
		name: "Low"
	},
	{
		id: ReasoningEffortId("medium"),
		name: "Medium"
	},
	{
		id: ReasoningEffortId("high"),
		name: "High"
	},
	{
		id: ReasoningEffortId("xhigh"),
		name: "Extra High"
	}
];
const CODEX_DEFAULT_EFFORT = ReasoningEffortId("high");
/** Every gpt-5.x codex model accepts image input. */
const CODEX_MODALITIES = ["text", "image"];
/**
* Fast tier (the codex CLI's "fast mode"): the Responses `service_tier` wire
* value for priority processing, mirroring codex-rs
* `ServiceTier::Fast.request_value()`. The legacy catalog spelling is the
* `additional_speed_tiers` entry "fast".
*/
const CODEX_FAST_SERVICE_TIER = "priority";
const CODEX_FAST_SPEED_TIER = "fast";
/** Static codex flow facts for the OAuth flow engine. */
const codexFlow = {
	callbackPath: CODEX_CALLBACK_PATH,
	listen: {
		host: "localhost",
		ports: [1455, 1457]
	},
	buildAuthorizeUrl({ redirectUri, state, pkce }) {
		return `${CODEX_AUTHORIZE_URL}?${new URLSearchParams({
			response_type: "code",
			client_id: CODEX_CLIENT_ID,
			redirect_uri: redirectUri,
			scope: CODEX_SCOPE,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state,
			id_token_add_organizations: "true",
			codex_cli_simplified_flow: "true",
			originator: "codex_cli_rs"
		}).toString()}`;
	}
};
/** Pull `chatgpt_account_id` out of an id token payload. */
function accountIdOf(idToken) {
	const auth = (idToken === void 0 ? void 0 : decodeJwtPayload(idToken))?.["https://api.openai.com/auth"];
	const accountId = typeof auth === "object" && auth !== null ? auth.chatgpt_account_id : void 0;
	if (typeof accountId !== "string" || accountId.length === 0) throw new Error("codex login did not return a chatgpt account id; cannot use the subscription");
	return accountId;
}
/**
* Decode the user-identity claims of a codex id token (pure, cheap — no
* verification, same trust posture as {@link accountIdOf}). Claim paths
* mirror codex-rs `login/src/token_data.rs`: the email is the top-level
* `email` claim, falling back to `https://api.openai.com/profile`.email; the
* plan is `https://api.openai.com/auth`.chatgpt_plan_type.
* @param idToken - a stored or freshly issued id token, when present.
* @returns whichever claims the token carried; empty when undecodable.
*/
function codexProfileClaims(idToken) {
	const payload = idToken === void 0 ? void 0 : decodeJwtPayload(idToken);
	if (payload === void 0) return {};
	const profile = payload["https://api.openai.com/profile"];
	const profileEmail = typeof profile === "object" && profile !== null ? profile.email : void 0;
	const email = payload.email ?? profileEmail;
	const auth = payload["https://api.openai.com/auth"];
	const plan = typeof auth === "object" && auth !== null ? auth.chatgpt_plan_type : void 0;
	return {
		...typeof email === "string" && email.length > 0 ? { emailAddress: email } : {},
		...typeof plan === "string" && plan.length > 0 ? { planType: plan } : {}
	};
}
/** Build a session from a token response; expires_in wins, JWT exp is the fallback. */
function codexSession(tokens, fallback) {
	if (typeof tokens.access_token !== "string" || tokens.access_token.length === 0) throw new Error("codex token endpoint returned no access token");
	const refreshToken = tokens.refresh_token ?? fallback?.refreshToken;
	if (refreshToken === void 0) throw new Error("codex token endpoint returned no refresh token");
	let expiresAt;
	if (typeof tokens.expires_in === "number" && tokens.expires_in > 0) expiresAt = Date.now() + tokens.expires_in * 1e3;
	else {
		const exp = decodeJwtPayload(tokens.access_token)?.exp;
		if (typeof exp === "number" && exp > 0) expiresAt = exp * 1e3;
	}
	if (expiresAt === void 0) throw new Error("codex token endpoint returned no usable expiry");
	const idToken = tokens.id_token ?? fallback?.idToken;
	const claims = {
		...fallback?.emailAddress === void 0 ? {} : { emailAddress: fallback.emailAddress },
		...fallback?.planType === void 0 ? {} : { planType: fallback.planType },
		...codexProfileClaims(tokens.id_token)
	};
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt,
		accountId: tokens.id_token === void 0 && fallback !== void 0 ? fallback.accountId : accountIdOf(tokens.id_token),
		...idToken === void 0 ? {} : { idToken },
		...claims
	};
}
/**
* Exchange an authorization code for a codex session (form-encoded grant).
* @param code - the authorization code from the callback.
* @param verifier - the PKCE verifier minted for the attempt.
* @param redirectUri - the attempt's redirect URI.
* @returns the session to store.
*/
async function exchangeCodexCode(code, verifier, redirectUri) {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: CODEX_CLIENT_ID,
			code_verifier: verifier
		}).toString()
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex");
	return codexSession(await response.json());
}
/**
* Refresh a codex session (JSON grant — unlike the code exchange).
* @param session - the stored session.
* @returns the fresh session to store.
*/
async function refreshCodex(session) {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: CODEX_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: session.refreshToken
		})
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex");
	return codexSession(await response.json(), session);
}
/**
* Whether a codex refresh failure means the login is permanently gone.
* @param error - the thrown refresh error.
* @returns true when re-login is the only fix.
*/
function isCodexPermanentRefreshError(error) {
	return error instanceof OAuthEndpointError && error.oauthCode !== void 0 && PERMANENT_REFRESH_CODES.has(error.oauthCode);
}
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
function parseResetDate(value) {
	if (typeof value !== "string") return void 0;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : void 0;
}
/** Read available banked resets. This endpoint is private and intentionally read-only. */
async function fetchCodexResetCredits(session, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(CODEX_RESET_CREDITS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "Codex Desktop",
			"openai-beta": "codex-1",
			accept: "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex reset credits");
	const payload = await response.json();
	if (!Array.isArray(payload?.credits)) throw new Error("codex reset credits: unexpected response (missing credits array)");
	return payload.credits.flatMap((value) => {
		if (typeof value !== "object" || value === null) return [];
		const credit = value;
		if (credit.status !== "available" || credit.reset_type !== "codex_rate_limits") return [];
		const grantedAt = parseResetDate(credit.granted_at);
		const expiresAt = parseResetDate(credit.expires_at);
		return [{
			...typeof credit.id === "string" ? { id: credit.id } : {},
			...grantedAt === void 0 ? {} : { grantedAt },
			...expiresAt === void 0 ? {} : { expiresAt }
		}];
	});
}
/** Spend one banked reset. The caller must already have confirmed the credit is still available. */
async function consumeCodexResetCredit(session, creditId, requestId, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(CODEX_RESET_CREDITS_URL + "/consume", {
		method: "POST",
		headers: {
			authorization: "Bearer " + session.accessToken,
			"chatgpt-account-id": session.accountId,
			originator: "Codex Desktop",
			"openai-beta": "codex-1",
			"content-type": "application/json",
			accept: "application/json",
			...attributionHeaders()
		},
		body: JSON.stringify({
			redeem_request_id: requestId,
			credit_id: creditId
		}),
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex consume reset");
	if ((await response.json())?.code !== "reset") throw new Error("Reset was not confirmed. Verify the account in Codex before retrying.");
}
/** Seconds of the canonical 5-hour session and 7-day weekly windows. */
const SESSION_WINDOW_SECONDS = 300 * 60;
const WEEKLY_WINDOW_SECONDS = 10080 * 60;
/**
* Relative tolerance of a window-length match (±5%, both ends included).
* The usage window tracker's 5-hour and weekly classification ranges
* use it too, through {@link matchesWindow}.
*/
const WINDOW_LENGTH_TOLERANCE = .05;
/**
* Whether a reported duration approximately matches the expected window
* length: within ±5%, both ends included. Unit-free (seconds here, ms in the
* usage window tracker, which reuses it for classification).
*/
function matchesWindow(value, expected) {
	return value >= expected * (1 - WINDOW_LENGTH_TOLERANCE) && value <= expected * (1 + WINDOW_LENGTH_TOLERANCE);
}
/**
* Classify a wham/usage window by its reported duration. The backend has been
* observed to place the weekly lane in `primary_window` with no secondary
* window, so slot position alone is unreliable; the caller's positional
* fallback applies only when the duration is absent.
*/
function codexWindowKind(window, fallback) {
	const seconds = window.limit_window_seconds;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return fallback;
	if (matchesWindow(seconds, SESSION_WINDOW_SECONDS)) return "session";
	if (matchesWindow(seconds, WEEKLY_WINDOW_SECONDS)) return "weekly";
	return "other";
}
/** Keep a finite decimal balance; drop blanks and non-numeric values. */
function codexCreditBalanceString(value) {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length > 0 && Number.isFinite(Number(trimmed)) ? trimmed : void 0;
}
/**
* Map the purchased-credit object from `wham/usage`. Undefined when the
* backend omitted it, so a missing field is not reported as a zero balance.
*/
function codexCreditBalance(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const credits = value;
	const balance = codexCreditBalanceString(credits.balance);
	const unlimited = credits.unlimited === true;
	const hasCredits = typeof credits.has_credits === "boolean" ? credits.has_credits : unlimited || balance !== void 0 && Number(balance) > 0;
	if (typeof credits.has_credits !== "boolean" && !unlimited && balance === void 0 && credits.overage_limit_reached !== true) return;
	return {
		hasCredits,
		unlimited,
		...balance === void 0 ? {} : { balance },
		...credits.overage_limit_reached === true ? { overageLimitReached: true } : {}
	};
}
/** Map one wham/usage window into a {@link UsageWindow}; undefined when unusable. */
function codexUsageWindow(value, fallbackKind) {
	if (typeof value !== "object" || value === null) return void 0;
	const window = value;
	if (typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent)) return void 0;
	let resetsAt;
	if (typeof window.reset_at === "number" && window.reset_at > 0) resetsAt = window.reset_at * 1e3;
	else if (typeof window.reset_after_seconds === "number" && window.reset_after_seconds > 0) resetsAt = Date.now() + window.reset_after_seconds * 1e3;
	const durationMs$1 = typeof window.limit_window_seconds === "number" ? window.limit_window_seconds * 1e3 : void 0;
	return {
		...durationMs$1 !== void 0 && Number.isFinite(durationMs$1) && durationMs$1 > 0 ? { durationMs: durationMs$1 } : {},
		kind: codexWindowKind(window, fallbackKind),
		usedPercent: window.used_percent,
		...resetsAt === void 0 ? {} : { resetsAt }
	};
}
/**
* Fetch the codex subscription usage from the ChatGPT backend wham/usage
* endpoint (the source of the codex CLI `/status` rate-limit lines). The
* windows are classified by their reported duration (`limit_window_seconds`)
* rather than by slot, since the backend has been observed to report the
* weekly lane as `primary_window` without a secondary window; slot order is
* kept only as a fallback when the duration is absent. The lookup itself
* consumes no rate-limit budget.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation from the RPC transport.
* @returns the mapped usage snapshot.
*/
async function fetchCodexUsage(session, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(CODEX_USAGE_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			"originator": "codex_cli_rs",
			"accept": "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex usage");
	const payload = await response.json();
	const windows = [];
	const primary = codexUsageWindow(payload.rate_limit?.primary_window, "session");
	const secondary = codexUsageWindow(payload.rate_limit?.secondary_window, "weekly");
	if (primary !== void 0) windows.push(primary);
	if (secondary !== void 0) windows.push(secondary);
	const credits = codexCreditBalance(payload.credits);
	return {
		supported: true,
		windows,
		...typeof payload.plan_type === "string" && payload.plan_type.length > 0 ? { plan: payload.plan_type } : {},
		...credits === void 0 ? {} : { credits }
	};
}
const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";
/**
* Client version sent on the /models catalog request. The backend gates the
* visible model list by client version. Verified 2026-09-05: the same account
* omitted GPT-6 Astra at 0.147.0 and listed it at stable CLI 0.153.4. This is
* not an entitlement guarantee; the server remains authoritative.
*/
const CODEX_CLIENT_VERSION = "0.153.4";
/** Validate an explicit catalog compatibility version before using it on the wire. */
function codexClientVersion(value = CODEX_CLIENT_VERSION) {
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(value)) throw new Error("codexClientVersion must be a version such as 0.153.4");
	return value;
}
/**
* Whether a catalog entry advertises the fast tier. Mirrors codex-rs
* `ModelPreset::supports_fast_mode`: a `service_tiers` id matching the fast
* wire value, or the legacy `additional_speed_tiers` "fast" entry.
*/
function supportsFastTier(entry) {
	return (entry.service_tiers ?? []).some((tier) => tier.id === CODEX_FAST_SERVICE_TIER) || (entry.additional_speed_tiers ?? []).includes(CODEX_FAST_SPEED_TIER);
}
/**
* Fetch the live codex model catalog with the session's auth headers.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation (pool-assembly timeout).
* @param clientVersion - catalog compatibility version, not the plugin version.
* @returns discovered models: hidden entries dropped, sorted by priority.
*/
async function fetchCodexModels(session, fetchFn = proxiedFetch, signal, clientVersion = CODEX_CLIENT_VERSION) {
	const version = codexClientVersion(clientVersion);
	const response = await fetchFn(`${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			"originator": "codex_cli_rs",
			"accept": "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "codex models");
	const payload = await response.json();
	if (!Array.isArray(payload.models)) throw new Error("codex models endpoint returned no models array");
	const discovered = [];
	for (const entry of payload.models) {
		if (typeof entry.slug !== "string" || entry.slug.length === 0) continue;
		if (entry.visibility === "hide" || entry.visibility === "none") continue;
		const efforts = (entry.supported_reasoning_levels ?? []).filter((level) => typeof level.effort === "string" && level.effort.length > 0 && level.effort !== "ultra").map((level) => ({
			id: ReasoningEffortId(level.effort),
			name: effortDisplayName(level.effort),
			...level.description === void 0 ? {} : { description: level.description }
		}));
		const defaultEffort = typeof entry.default_reasoning_level === "string" && entry.default_reasoning_level.length > 0 && efforts.some((effort) => effort.id === ReasoningEffortId(entry.default_reasoning_level)) ? ReasoningEffortId(entry.default_reasoning_level) : void 0;
		const model = {
			id: entry.slug,
			name: typeof entry.display_name === "string" && entry.display_name.length > 0 ? entry.display_name : entry.slug,
			...typeof entry.description === "string" && entry.description.length > 0 ? { description: entry.description } : {},
			...typeof entry.context_window === "number" && entry.context_window > 0 ? { contextWindow: entry.context_window } : {},
			...Number.isSafeInteger(entry.max_context_window) && entry.max_context_window > 0 ? { maxContextWindow: entry.max_context_window } : {},
			...typeof entry.priority === "number" ? { priority: entry.priority } : {},
			...efforts.length > 0 ? { reasoning: {
				efforts,
				...defaultEffort === void 0 ? {} : { defaultEffort }
			} } : {},
			...supportsFastTier(entry) ? { fastTier: true } : {}
		};
		discovered.push(model);
	}
	discovered.sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER));
	if (discovered.length === 0) throw new Error(`codex models endpoint returned an empty catalog (client_version ${version})`);
	return discovered;
}
const CODEX_CALL_ID_MAX_LENGTH = 64;
const CODEX_CALL_ID_PREFIX = "call_";
/**
* Bound tool-call ids at the Codex wire boundary without changing the shared
* Responses translation used by Grok. Short ids stay verbatim. Oversized ids
* become deterministic hashes, and every id already present in this request
* is reserved first so a generated id cannot collide with a legitimate short
* one (or another oversized id).
*/
function normalizeCodexCallIds(input) {
	const mapping = /* @__PURE__ */ new Map();
	const used = /* @__PURE__ */ new Set();
	const callId = (item) => (item.type === "function_call" || item.type === "function_call_output") && typeof item.call_id === "string" ? item.call_id : void 0;
	for (const item of input) {
		const id = callId(item);
		if (id !== void 0 && id.length <= CODEX_CALL_ID_MAX_LENGTH) {
			mapping.set(id, id);
			used.add(id);
		}
	}
	for (const item of input) {
		const id = callId(item);
		if (id === void 0 || mapping.has(id)) continue;
		let attempt = 0;
		let normalized;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) hash.update(String(attempt)).update("\0");
			normalized = `${CODEX_CALL_ID_PREFIX}${hash.update(id).digest("hex").slice(0, CODEX_CALL_ID_MAX_LENGTH - 5)}`;
			attempt += 1;
		} while (used.has(normalized));
		mapping.set(id, normalized);
		used.add(normalized);
	}
	return input.map((item) => {
		const id = callId(item);
		if (id === void 0) return item;
		const normalized = mapping.get(id) ?? id;
		return normalized === id ? item : {
			...item,
			call_id: normalized
		};
	});
}
/** Text marking a repaired tool output as an unknown outcome; the model must verify before retrying. */
const CODEX_UNKNOWN_TOOL_OUTCOME = "The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";
/**
* Reconcile one Responses input's tool-call pairing after id normalization:
* every `function_call` gets an output and every `function_call_output`
* matches a call. Missing outputs become error-style outputs whose text marks
* the outcome unknown; orphan outputs are dropped. Duplicate calls of one id
* receive exactly one repair output. The request is local repair only: the
* durable history stays authoritative and unchanged.
* @param input - normalized Responses input items.
* @returns the same array when already balanced, otherwise a repaired array.
*/
function reconcileResponsesToolCalls(input) {
	const calls = /* @__PURE__ */ new Set();
	const outputs = /* @__PURE__ */ new Set();
	for (const item of input) if (item.type === "function_call" && typeof item.call_id === "string") calls.add(item.call_id);
	else if (item.type === "function_call_output" && typeof item.call_id === "string") outputs.add(item.call_id);
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (missing.size === 0 && [...outputs].every((callId) => calls.has(callId))) return input;
	const balanced = [];
	for (const item of input) {
		if (item.type === "function_call_output" && (typeof item.call_id !== "string" || !calls.has(item.call_id))) continue;
		balanced.push(item);
		if (item.type === "function_call" && typeof item.call_id === "string" && missing.delete(item.call_id)) balanced.push({
			type: "function_call_output",
			call_id: item.call_id,
			output: CODEX_UNKNOWN_TOOL_OUTCOME
		});
	}
	return balanced;
}
/**
* The `reasoning.effort` wire value for a selected effort. Codex's "ultra" is
* a client-side selection (max reasoning plus proactive sub-agent delegation)
* that the Codex CLI itself lowers to `max` at the Responses API boundary;
* the backend answers HTTP 400 to a literal `ultra`. Discovery no longer
* lists it, but an effort saved before that change may still arrive here.
*/
function codexWireEffort(effort) {
	return effort === "ultra" ? "max" : effort;
}
/**
* The Responses request body for one generation. A fast-tier request (the
* composer Speed toggle, the codex CLI's fast mode) carries
* `service_tier: priority`; the tier field is omitted entirely otherwise,
* matching the CLI (it never sends an explicit standard tier).
*/
function codexRequestBody(options, resolved, fast) {
	return {
		model: options.model,
		instructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
		input: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
		...options.tools !== void 0 && options.tools.length > 0 ? {
			tools: toResponsesTools(options.tools, { strict: false }),
			tool_choice: "auto",
			parallel_tool_calls: true
		} : {},
		...options.reasoningEffort !== void 0 ? { reasoning: {
			effort: codexWireEffort(String(options.reasoningEffort)),
			summary: "auto"
		} } : {},
		store: false,
		stream: true,
		include: ["reasoning.encrypted_content"],
		...options.sessionId !== void 0 ? { prompt_cache_key: String(options.sessionId) } : {},
		...fast ? { service_tier: CODEX_FAST_SERVICE_TIER } : {}
	};
}
/** Adapt the current harness's first-class tool messages at the Codex boundary. */
function projectCodexMessages(messages) {
	return messages.map((message) => {
		if (String(message.role) !== "tool") return message;
		const current$2 = message;
		const callId = current$2.toolCallId ?? (current$2.source?.kind === "tool" ? String(current$2.source.callId) : void 0);
		if (callId === void 0) throw new LlmError("Codex tool result has no call id", "INVALID_REQUEST");
		return {
			...message.id === void 0 ? {} : { id: message.id },
			role: "user",
			source: {
				kind: "tool",
				callId: ToolCallId(callId)
			},
			content: [{
				type: "tool-result",
				toolCallId: ToolCallId(callId),
				content: [...message.content],
				...current$2.isError === void 0 ? {} : { isError: current$2.isError }
			}]
		};
	});
}
/** Codex wire adapter: one instance serves the `codex` provider route. */
var CodexAdapter = class extends LlmAdapter {
	catalog;
	/** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
	accountCatalogs = /* @__PURE__ */ new Map();
	accountCatalogsInvalidated = false;
	invalidatedAccounts = /* @__PURE__ */ new Set();
	/** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
	catalogOwner;
	constructor(options) {
		super();
		this.options = options;
		codexClientVersion(options.clientVersion);
		this.catalog = new ModelCatalogCache(options.catalogStore, void 0, options.onCatalogChanged);
	}
	/** Discovery fetcher: resolves the session through the refresh-aware path. */
	async fetchCatalog(account, signal) {
		const version = this.options.clientVersion ?? await this.options.resolveClientVersion?.();
		signal?.throwIfAborted();
		return fetchCodexModels(await this.options.tokens.session(account), this.options.fetchFn, signal, version);
	}
	/** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
	clearAccountCatalog(account) {
		if (account === void 0) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else this.invalidatedAccounts.add(account);
		if (account === void 0) {
			for (const cache of this.accountCatalogs.values()) cache.invalidate();
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (account === void 0 || this.catalogOwner === account || this.catalogOwner === void 0) {
			this.catalogOwner = void 0;
			this.catalog.invalidate();
		}
	}
	/** Default and secondary accounts each seed their own persisted catalog. */
	async catalogFor(account) {
		const defaultKey = await this.options.tokens.defaultAccount();
		const key = account ?? defaultKey;
		if (key === void 0 || key === defaultKey) {
			if (this.catalogOwner !== void 0 && this.catalogOwner !== defaultKey) this.catalog.invalidate();
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === void 0) {
			cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), void 0, this.options.onCatalogChanged);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) cache.invalidate();
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}
	/** Picker rows for discovered entries (the wire id doubles as the route id). */
	listed(provider, models) {
		return models.map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			...model.description === void 0 ? {} : { description: model.description },
			inputModalities: CODEX_MODALITIES,
			...model.priority === void 0 ? {} : { priority: model.priority }
		}));
	}
	/**
	* The last catalog one account successfully listed, without any network.
	* Routing asks for this when live discovery times out: an account that
	* listed a model minutes ago is still a better answer than "no models".
	*/
	async lastKnownOwnModels(provider, account) {
		if (!this.options.discovery || !await this.options.tokens.hasSession(account)) return void 0;
		const known = (await this.catalogFor(account)).lastKnown();
		return known === void 0 ? void 0 : this.listed(provider, known);
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "ChatGPT (Codex)"
		};
	}
	providerRetryPolicy(provider) {
		return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `codex: provider "${provider}" retryPolicy`);
	}
	staticModels(provider) {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? CODEX_MODALITIES
		}));
	}
	async listModels(provider) {
		const own = await this.listOwnModels(provider, void 0, void 0, true);
		const pool = this.options.pool?.();
		if (pool === void 0) return own;
		const extra = await pool.modelsForProvider(provider);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}
	/** The provider's own catalog: union of every account, or one account when named. */
	async listOwnModels(provider, account, signal, preferCached = false) {
		if (account === void 0) {
			const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
			if (accounts.length === 0) return [];
			return unionAccountCatalogs(accounts, (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached), {
				timeoutMs: this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
				...signal === void 0 ? {} : { signal }
			});
		}
		if (!await this.options.tokens.hasSession(account)) return [];
		if (!this.options.discovery) return this.staticModels(provider);
		const catalog = await this.catalogFor(account);
		try {
			const discovered = await catalog.get(() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)), preferCached);
			return this.listed(provider, discovered);
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) throw error;
			if (isMissingOrInvalidCredential(error)) return [];
			if (isDiscoveryAuthFailure(error)) {
				const who = (await this.options.tokens.peek(account))?.emailAddress ?? account ?? "default account";
				this.options.onWarn?.(`codex rejected the login of ${who}; hiding its models until it logs in again (${errorChain(error)})`);
				return [];
			}
			const known = catalog.lastKnown();
			if (known !== void 0) {
				this.options.onWarn?.(`codex model discovery failed; using the last discovered catalog (${errorChain(error)})`);
				return this.listed(provider, known);
			}
			this.options.onWarn?.(`codex model discovery failed; using the built-in catalog (${errorChain(error)})`);
			return this.staticModels(provider);
		}
	}
	/**
	* The discovered entry for one model. Resolved through the cache's
	* stale-while-revalidate path so capability metadata stays stable across a
	* long conversation: a discovered-only effort (one missing from the static
	* CODEX_EFFORTS list) selected by the user must not vanish — and fail the
	* call — just because the TTL lapsed mid-turn.
	*/
	async discovered(model, account) {
		if (!this.options.discovery) return void 0;
		return discoverAcrossAccounts(account === void 0 ? (await this.options.tokens.list()).map((entry) => entry.key) : [account], async (account$1) => {
			return (await (await this.catalogFor(account$1)).resolve(() => this.fetchCatalog(account$1)))?.find((entry) => entry.id === model);
		});
	}
	/** Whether the discovered catalog advertises a fast tier for this model. */
	async supportsFastTier(model, account) {
		return (await this.discovered(model, account))?.fastTier === true;
	}
	/** Ids of every discovered model with a fast tier (the Speed toggle's visibility list). */
	async fastCapableModels() {
		if (!this.options.discovery) return [];
		const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
		if (accounts.length === 0) return [];
		const seen = /* @__PURE__ */ new Set();
		const ids = [];
		for (const account of accounts) try {
			const models = await (await this.catalogFor(account)).resolve(() => this.fetchCatalog(account));
			for (const model of models ?? []) {
				if (model.fastTier !== true || seen.has(model.id)) continue;
				seen.add(model.id);
				ids.push(model.id);
			}
		} catch {}
		return ids;
	}
	async resolveModel(provider, model) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(provider, model)) return pool.resolveModel(provider, model);
		return this.resolveOwnModel(provider, model);
	}
	/** Capability resolution of the provider's own models (the pool resolves members here). */
	async resolveOwnModel(provider, model, account) {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), discovered?.reasoning ?? {
			efforts: CODEX_EFFORTS,
			defaultEffort: CODEX_DEFAULT_EFFORT
		}, { extendable: discovered?.reasoning === void 0 });
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...discovered?.description === void 0 ? {} : { description: discovered.description },
			inputModalities: configured?.inputModalities ?? CODEX_MODALITIES,
			context: { contextWindow: await this.contextWindowFor(model, account) },
			defaultMaxTokens: configured?.maxTokens ?? this.options.defaultMaxTokens?.() ?? CODEX_DEFAULT_MAX_TOKENS,
			...reasoning === void 0 ? {} : { reasoning }
		};
	}
	/** Account-specific bounds; absent maximum conservatively keeps the advertised default. */
	async contextLimits(model, account) {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const fallback = discovered?.contextWindow ?? configured?.contextWindow ?? CODEX_CONTEXT_WINDOW;
		return {
			default: fallback,
			max: discovered?.maxContextWindow ?? fallback
		};
	}
	async contextWindowFor(model, account) {
		const limits = await this.contextLimits(model, account);
		const requested = this.options.contextWindowOf?.(model) ?? this.options.defaultContextWindow?.() ?? limits.default;
		return Math.min(requested, limits.max);
	}
	async *stream(options) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(options.provider, options.model)) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}
	/** Pool seam: stream through one specific account instead of the default. */
	streamAccount(options, account) {
		return this.streamCore(options, account);
	}
	async *streamCore(options, account) {
		const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
		try {
			let session = await this.options.tokens.session(account);
			let response = await this.request(options, session, watchdog.signal);
			if (response.status === 401) {
				session = await this.options.tokens.session(account, true);
				response = await this.request(options, session, watchdog.signal);
			}
			if (!response.ok) throw await httpLlmError(response, "codex API", {
				rateLimitReset: codexRateLimitReset,
				...this.options.onWarn === void 0 ? {} : { onWarn: this.options.onWarn }
			});
			if (response.body === null) throw new LlmError("codex API returned no response body", EMPTY_RESPONSE_CODE);
			yield* streamResponses(response.body, () => {
				watchdog.pulse();
			}, checkCodexStreamLimit);
		} catch (error) {
			throw mapFetchFailure("codex API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}
	async request(options, session, signal) {
		const messages = await resolveImages(projectCodexMessages(options.messages), this.options.resolveAttachments?.(), signal);
		const fast = this.options.speedFor !== void 0 && await this.options.speedFor(options.sessionId, options.model);
		const body = codexRequestBody(options, toResponsesInput(messages, options.system), fast);
		return proxiedFetch(CODEX_API_URL, {
			method: "POST",
			headers: {
				"authorization": `Bearer ${session.accessToken}`,
				"chatgpt-account-id": session.accountId,
				"originator": "codex_cli_rs",
				"session-id": deterministicSessionId(options.sessionId),
				"accept": "text/event-stream",
				"content-type": "application/json",
				...attributionHeaders()
			},
			body: JSON.stringify(body),
			signal
		});
	}
};

//#endregion
//#region src/providers/pool-usage.ts
/** Near-full members are tried only after members below this fill level. */
const QUOTA_FULL_PERCENT = 95;
/**
* Exhausted subscription windows stop routing unless Codex reports remaining
* purchased credits. A missing or zero balance is not permission to spend.
*/
const QUOTA_EXHAUSTED_PERCENT = 100;
/** How long a usage snapshot is trusted before a background refresh. */
const USAGE_TTL_MS = 5 * 6e4;
/** Assumed window length when the provider discloses no `resetsAt`. */
const FALLBACK_HORIZON_MS = {
	session: 300 * 6e4,
	weekly: 10080 * 6e4,
	other: 720 * 60 * 6e4
};
/**
* Per-ACCOUNT usage snapshots with in-flight dedupe and
* stale-while-revalidate refresh. Providers without a usage endpoint
* (copilot) resolve no fetcher and score a constant zero urgency — which
* naturally ranks them behind every measured member. Fetchers are resolved
* lazily per (provider, account) so accounts added after startup join
* tracking on their first score.
*/
var PoolUsageTracker = class {
	entries = /* @__PURE__ */ new Map();
	inflight = /* @__PURE__ */ new Map();
	constructor(fetcherFor, ttlMs = USAGE_TTL_MS) {
		this.fetcherFor = fetcherFor;
		this.ttlMs = ttlMs;
	}
	/**
	* The quota view of one member. A cold cache awaits the first fetch; a
	* stale non-exhausted snapshot answers immediately while refreshing in the
	* background. Exhausted snapshots, and Codex accounts already known to be
	* spending credits, await their expired-cache refresh so a reset or a
	* depleted balance can change routing on this call. A live failure cooldown
	* never triggers another fetch.
	*
	* Failures discard stale urgency but preserve known exhaustion and a known
	* credit-funded fallback. An outage must not turn a blocked subscription
	* into permission to spend credits, and must not hide a balance that was
	* already confirmed. Only a successful usage lookup (or explicit
	* invalidation) clears either state.
	* @param member - the pool member to score (account resolved).
	* @returns availability plus the urgency score.
	*/
	async quotaFor(member, normalized = false) {
		const key = `${member.provider}/${member.account}`;
		const fetcher = this.fetcherFor(member.provider, member.account);
		if (fetcher === void 0) return {
			available: true,
			urgency: 0,
			fetchedAt: 0
		};
		const entry = this.entries.get(key);
		if (entry !== void 0) {
			const now = Date.now();
			const fresh = now - entry.at < (entry.cooldownMs ?? this.ttlMs);
			if (entry.snapshot !== void 0) {
				const quota = this.score(member, entry, normalized);
				// Recheck once when a blocked Codex window rolls over inside the TTL.
				// Only a successful refresh can restore included quota.
				const resetDue = member.provider === "codex" && quota.resetAt > entry.at && quota.resetAt <= now;
				if (fresh && !resetDue) return quota;
				if (!quota.exhausted && !quota.creditFunded && entry.at !== Number.NEGATIVE_INFINITY) {
					this.refresh(key, fetcher).catch(() => void 0);
					return quota;
				}
			} else if (fresh) return this.failedQuota(member, entry.error, entry.lastSnapshot);
		}
		try {
			const snapshot = await this.refresh(key, fetcher);
			return this.score(member, {
				snapshot,
				at: Date.now()
			}, normalized);
		} catch (error) {
			return this.failedQuota(member, error, entry?.snapshot ?? entry?.lastSnapshot);
		}
	}
	/** Keep a known blocked or credit-funded state through usage-endpoint failures. */
	failedQuota(member, error, snapshot) {
		const degraded = degradedQuota(error);
		if (member.provider === "codex" && snapshot?.plan) degraded.plan = snapshot.plan;
		const previous = snapshot === void 0 ? void 0 : this.score(member, {
			snapshot,
			at: 0
		});
		if (previous?.exhausted) return {
			...degraded,
			available: false,
			exhausted: true
		};
		if (previous?.creditFunded) return {
			...degraded,
			available: false,
			urgency: 0,
			creditFunded: true
		};
		return degraded;
	}
	/**
	* Same cache as {@link quotaFor}, for direct display (the Settings page):
	* the raw snapshot, or the original fetch error, instead of a routing
	* score.
	* @param provider - the account's provider.
	* @param account - the account key.
	* @param force - bypass a fresh cached SNAPSHOT for an honest re-check (the
	*   manual Refresh button). A live failure cooldown is never bypassed —
	*   retrying through it is exactly what turns a 429 into a permanent
	*   lockout, so even a forced call still answers from the negative cache.
	* @returns `{ supported: false }` when the provider has no usage fetcher.
	*/
	async snapshotFor(provider, account, force = false) {
		const fetcher = this.fetcherFor(provider, account);
		if (fetcher === void 0) return { supported: false };
		const key = `${provider}/${account}`;
		const entry = this.entries.get(key);
		if (entry !== void 0 && Date.now() - entry.at < (entry.cooldownMs ?? this.ttlMs)) if (entry.snapshot !== void 0) {
			if (!force) return entry.snapshot;
		} else if (entry.lastSnapshot !== void 0) return entry.lastSnapshot;
		else throw entry.error;
		try {
			return await this.refresh(key, fetcher);
		} catch (error) {
			const failed = this.entries.get(key);
			if (failed?.snapshot === void 0 && failed?.lastSnapshot !== void 0) return failed.lastSnapshot;
			throw error;
		}
	}
	/** Decorate a copy for UI consumers; raw snapshots and routing stay unchanged. */
	async displaySnapshotFor(provider, account, force = false) {
		const snapshot = await this.snapshotFor(provider, account, force);
		const entry = this.entries.get(`${provider}/${account}`);
		if (!entry) return snapshot;
		const fetchedAt = entry.snapshot !== void 0 ? entry.fetchedAt ?? entry.at : entry.lastSnapshotAt;
		return {
			...snapshot,
			...fetchedAt === void 0 || !Number.isFinite(fetchedAt) ? {} : {
				fetchedAt,
				staleAt: fetchedAt + this.ttlMs
			},
			stale: entry.snapshot === void 0 || Date.now() - entry.at >= this.ttlMs,
			refreshFailed: entry.snapshot === void 0,
			...entry.snapshot === void 0 ? { retryAt: entry.at + entry.cooldownMs } : {}
		};
	}
	/** Recheck after an inference quota failure without erasing another model lane's exhaustion. */
	expire(provider, account) {
		const key = `${provider}/${account}`;
		const entry = this.entries.get(key);
		if (entry?.snapshot !== void 0) this.entries.set(key, {
			...entry,
			at: Number.NEGATIVE_INFINITY
		});
	}
	/** Drop cached snapshots: one account, or a whole provider when `account` is omitted. */
	invalidate(provider, account) {
		if (account !== void 0) {
			this.entries.delete(`${provider}/${account}`);
			return;
		}
		for (const key of [...this.entries.keys()]) if (key.startsWith(`${provider}/`)) this.entries.delete(key);
	}
	/**
	* Run (or join) the single in-flight fetch for one account key, caching
	* either outcome. A missing/invalid credential is deliberately NOT
	* negative-cached: it costs no network round trip (the session lookup
	* fails before the request goes out) and re-checking live means the
	* member rejoins routing the instant its login is fixed, rather than
	* waiting out a stale cooldown.
	*/
	refresh(key, fetcher) {
		let pending = this.inflight.get(key);
		if (pending === void 0) {
			const prior = this.entries.get(key);
			const lastSnapshot = prior?.snapshot ?? prior?.lastSnapshot;
			const lastSnapshotAt = prior?.snapshot !== void 0 ? prior.fetchedAt ?? prior.at : prior?.lastSnapshotAt;
			pending = fetcher().then((snapshot) => {
				const fetchedAt = Date.now();
				this.entries.set(key, {
					snapshot,
					at: fetchedAt,
					fetchedAt
				});
				return snapshot;
			}, (error) => {
				if (!isMissingOrInvalidCredential(error)) this.entries.set(key, {
					error,
					at: Date.now(),
					cooldownMs: cooldownFor(error, this.ttlMs),
					...lastSnapshot === void 0 ? {} : { lastSnapshot },
					...lastSnapshotAt === void 0 ? {} : { lastSnapshotAt }
				});
				throw error;
			}).finally(() => {
				this.inflight.delete(key);
			});
			this.inflight.set(key, pending);
		}
		return pending;
	}
	/** Score one member against a snapshot's windows. */
	score(member, entry, normalized = false) {
		const windows = (entry.snapshot.windows ?? []).filter((window) => windowApplies(window, member.model, member.provider));
		let available = true;
		let urgency = 0;
		for (const window of windows) {
			if (window.usedPercent >= QUOTA_FULL_PERCENT) available = false;
			urgency = Math.max(urgency, normalized ? normalizedWindowUrgency(window, Date.now()) : windowUrgency(window));
		}
		const windowExhausted = windows.some((window) => window.usedPercent >= QUOTA_EXHAUSTED_PERCENT);
		const creditFunded = windowExhausted && codexCreditsFunded(entry.snapshot, member.provider);
		const exhausted = windowExhausted && !creditFunded;
		return {
			available: available && !creditFunded,
			urgency: creditFunded ? 0 : urgency,
			fetchedAt: entry.at,
			...member.provider === "codex" && entry.snapshot.plan ? { plan: entry.snapshot.plan } : {},
			...windowExhausted ? { resetAt: Math.max(0, ...windows.filter(w => w.usedPercent >= QUOTA_EXHAUSTED_PERCENT && Number.isFinite(w.resetsAt)).map(w => w.resetsAt)) } : {},
			...exhausted ? { exhausted: true } : {},
			...creditFunded ? { creditFunded: true } : {}
		};
	}
};
/**
* Whether a Codex account may keep serving after its included windows are
* exhausted. Only an unlimited flag or a positive reported balance counts;
* a missing snapshot, a zero balance, or an overage block does not.
*/
function codexCreditsFunded(snapshot, provider) {
	if (provider !== "codex") return false;
	const credits = snapshot.credits;
	if (credits === void 0 || credits.overageLimitReached === true) return false;
	if (credits.unlimited) return true;
	if (credits.balance !== void 0) {
		const balance = Number(credits.balance);
		return Number.isFinite(balance) && balance > 0;
	}
	return credits.hasCredits;
}
/**
* The routing view of a fetch failure. Logged out: the member cannot serve
* at all. Any other failure (network, endpoint rate limit) must not block
* routing — the member stays available with a zero score, degrading the
* strategy to plain priority order for it.
*/
function degradedQuota(error) {
	return isMissingOrInvalidCredential(error) ? {
		available: false,
		urgency: 0,
		fetchedAt: 0
	} : {
		available: true,
		urgency: 0,
		fetchedAt: 0
	};
}
/** How long to hold a failure in the negative cache: the endpoint's own `retry-after`, or the default TTL. */
function cooldownFor(error, defaultTtlMs) {
	return error instanceof OAuthEndpointError && error.retryAfterMs !== void 0 ? error.retryAfterMs : defaultTtlMs;
}
/**
* Whether a window constrains this model: unscoped windows always do; a
* model-scoped window (Claude's Opus/Sonnet lanes) applies when its scope
* names the model family. Exported for the usage window tracker, which
* places request counts by the same rule routing scores quota by.
*/
function windowApplies(window, model, provider) {
	if (window.scope === void 0) return true;
	if (provider === "antigravity" && antigravityQuotaApplies(window.scope, model)) return true;
	return model.toLowerCase().includes(window.scope.toLowerCase());
}
/** Dimensionless urgency for the opt-in strategy. Missing timing adds no reset bonus. */
function normalizedWindowUrgency(window, now) {
	const remaining = Math.max(0, Math.min(1, 1 - window.usedPercent / 100));
	const { durationMs: durationMs$1, resetsAt } = window;
	if (durationMs$1 === void 0 || !Number.isFinite(durationMs$1) || durationMs$1 <= 0 || resetsAt === void 0 || !Number.isFinite(resetsAt)) return remaining;
	return remaining / Math.min(1, Math.max(.001, (resetsAt - now) / durationMs$1));
}
/** The required burn rate of one window (fraction per ms). */
function windowUrgency(window, now = Date.now()) {
	return Math.max(0, 1 - window.usedPercent / 100) / (window.resetsAt !== void 0 ? Math.max(window.resetsAt - now, 1) : FALLBACK_HORIZON_MS[window.kind]);
}

//#endregion
//#region src/usage/window-tracker.ts
/** The disjoint buckets every model sum has; exported so the store sums and validates the same set. */
const REQUIRED_BUCKETS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens"
];
/** The cache-write duration subsets of `cacheWriteTokens`, Claude only. */
const SPLIT_BUCKETS = ["cacheWrite5mTokens", "cacheWrite1hTokens"];
/** Whether `provider` is one of the tracked subscription routes. */
function isTrackedProvider(provider) {
	return USAGE_TRACKED_PROVIDERS.includes(provider);
}
/** Classify a window length (inclusive ranges); anything else is unclassified. */
function classifyLength(lengthMs) {
	if (matchesWindow(lengthMs, WINDOW_LENGTH_MS.fiveHour)) return "5h";
	if (matchesWindow(lengthMs, WINDOW_LENGTH_MS.weekly)) return "weekly";
	if (lengthMs >= WINDOW_LENGTH_MS.monthlyMin && lengthMs <= WINDOW_LENGTH_MS.monthlyMax) return "monthly";
	return "unclassified";
}
/** Classify one reported window: `session` and `weekly` by name, `other` by its disclosed length. */
function classifyWindow(window) {
	if (window.kind !== "other") return REPORTED_KIND[window.kind];
	const length = validLength(window.durationMs);
	return length === void 0 ? "unclassified" : classifyLength(length);
}
function validLength(value) {
	return value !== void 0 && Number.isFinite(value) && value > 0 ? value : void 0;
}
/** Every bucket a non-negative safe integer; exported so the store can validate a usage chunk once. */
function validCounts(counts) {
	return [...REQUIRED_BUCKETS.map((bucket) => counts[bucket]), ...SPLIT_BUCKETS.flatMap((bucket) => counts[bucket] === void 0 ? [] : [counts[bucket]])].every((value) => Number.isSafeInteger(value) && value >= 0);
}
/** All buckets zero: such a chunk adds nothing and creates no entry. */
function emptyCounts(counts) {
	return REQUIRED_BUCKETS.every((bucket) => counts[bucket] === 0) && SPLIT_BUCKETS.every((bucket) => (counts[bucket] ?? 0) === 0);
}
function zeroCounts() {
	return Object.fromEntries(REQUIRED_BUCKETS.map((bucket) => [bucket, 0]));
}
/** Whether adding `counts` to `models[model]` would pass `MAX_SAFE_INTEGER` in any bucket; exported for the before-tracking fold. */
function overflows(models, model, counts) {
	const sum = models[model];
	if (sum === void 0) return false;
	return [...REQUIRED_BUCKETS, ...SPLIT_BUCKETS].some((bucket) => !Number.isSafeInteger((sum[bucket] ?? 0) + (counts[bucket] ?? 0)));
}
/** Add `counts` into `models[model]` in place; exported for the before-tracking fold. */
function addModel(models, model, counts) {
	const sum = models[model] ?? zeroCounts();
	for (const bucket of REQUIRED_BUCKETS) sum[bucket] += counts[bucket];
	for (const bucket of SPLIT_BUCKETS) {
		const value = counts[bucket];
		if (value !== void 0) sum[bucket] = (sum[bucket] ?? 0) + value;
	}
	models[model] = sum;
}
/** Add every model sum of `from` (those `applies` accepts) into `models`, in place. */
function addModels(models, from, applies = () => true) {
	for (const [model, counts] of Object.entries(from)) if (applies(model)) addModel(models, model, counts);
}
/** Add one request's `counts` for `model`, finished at `at`, to `sum`. */
function addTo(sum, model, counts, at, day) {
	addModel(sum.models, model, counts);
	if (day !== void 0) addModel((sum.days ??= {})[day] ??= {}, model, counts);
	sum.lastAddedAt = at;
}
var WindowTracker = class {
	now = Number.NEGATIVE_INFINITY;
	accounts = /* @__PURE__ */ new Map();
	entryById = /* @__PURE__ */ new Map();
	clearedAt;
	trackingStartedAt;
	options;
	/**
	* Callbacks raised during an operation, run once it has finished. Running
	* them mid-transition would let a throwing or re-entrant callback leave a
	* series closed with no successor.
	*/
	notifications = [];
	depth = 0;
	constructor(options) {
		this.options = options;
		this.trackingStartedAt = options.trackingStartedAt;
		this.clearedAt = { ...options.clearedAt };
		if (options.state !== void 0) {
			const state = structuredClone(options.state);
			if (state.now !== void 0) this.now = state.now;
			for (const entry of state.entries) this.entryById.set(entry.id, entry);
			for (const account of state.accounts) this.accounts.set(accountKey$1(account.provider, account.account), account);
		}
	}
	/**
	* Record one completed usage fetch, observed at `observedAt` (the fetch
	* completion time). Opens, updates, chains or ends entries; never
	* throws for an untracked provider or an unsupported snapshot.
	*/
	observe(provider, account, snapshot, observedAt) {
		if (!this.admits(provider, observedAt)) return;
		const windows = snapshot.windows ?? [];
		if (!snapshot.supported || windows.length === 0) return;
		this.operation(() => {
			const at = this.advanceTo(observedAt);
			const state = this.accountState(provider, account);
			const observed = this.matchSeries(state, windows).map(({ window, series }) => ({
				window,
				series: this.upsertSeries(state, window, series, at)
			}));
			const reported = new Set(observed.map(({ series }) => series));
			for (const series of state.series) if (reported.has(series)) delete series.absent;
			else series.absent = true;
			for (const series of reported) this.advanceSeries(state, series);
			if (!state.snapshotSeen) {
				state.snapshotSeen = true;
				this.splitPending(state);
			}
			for (const { window, series } of observed) {
				this.applyReset(state, series, window, at);
				this.recordQuotaPercent(series, window, at);
			}
		});
	}
	/**
	* Add one finished request's counts for `model`, finished at `finishedAt`,
	* to every window of the account it applies to.
	* @returns the ids of the entries that received the counts; held counts
	*   and ignored requests return none.
	*/
	add(provider, account, model, finishedAt, counts) {
		if (!this.admits(provider, finishedAt) || emptyCounts(counts)) return [];
		if (!validCounts(counts)) {
			this.warn(`usage counts rejected for ${provider}/${model}: every bucket must be a non-negative safe integer`);
			return [];
		}
		return this.operation(() => {
			const at = this.advanceTo(finishedAt);
			const state = this.accountState(provider, account);
			const date = new Date(finishedAt);
			const day = Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : void 0;
			return state.snapshotSeen ? this.addToSeries(state, model, counts, at, day) : this.addToPending(state, model, counts, at, day);
		});
	}
	/**
	* A credit redeemed through the plugin at `at` (confirmed success only):
	* the account's open 5-hour and weekly entries end early, exactly, and new
	* entries open from `at`. An absent series
	* is skipped because it creates no new entry; its open entry keeps
	* counting, and the moved reset is applied by the snapshot rules
	* once the window is reported again.
	*/
	redeem(provider, account, at) {
		if (!this.admits(provider, at)) return;
		this.operation(() => {
			const instant = this.advanceTo(at);
			const state = this.accounts.get(accountKey$1(provider, account));
			if (state === void 0) return;
			for (const series of state.series) {
				const open = this.openEntry(series);
				if (open === void 0 || series.absent === true || !REDEMPTION_RESET_KINDS.includes(series.kind)) continue;
				this.endEarly(open, instant, "redemption");
				this.openReal(state, series, {
					startsAt: instant,
					startSource: "redemption"
				}, instant);
			}
		});
	}
	/**
	* Apply every transition due by `now`: resets reached (even with
	* no request), first resets R1 reached, and stale chained entries closed
	* at start + length. Called by every mutating method first; the store also calls
	* it from a timer so windows close on time without traffic.
	* @returns the instant applied (never earlier than one already applied).
	*/
	advance(now) {
		return this.operation(() => this.advanceTo(now));
	}
	/**
	* Forget one provider's memory after a clear at `clearedAt`; later Window
	* 0 are `cleared`. Notifications already queued for it are
	* still delivered; the store's `clearedAt` cut-off drops them.
	*/
	clear(provider, clearedAt) {
		if (!isTrackedProvider(provider)) return;
		this.clearedAt[provider] = Math.max(this.clearedAt[provider] ?? Number.NEGATIVE_INFINITY, clearedAt);
		for (const [key, state] of this.accounts) if (state.provider === provider) this.accounts.delete(key);
		for (const [id, entry] of this.entryById) if (entry.provider === provider) this.entryById.delete(id);
	}
	/** Copies of the entries in memory (open and not yet drained), oldest `countedFrom` first. */
	entries(provider, account) {
		return [...this.entryById.values()].filter((entry) => (provider === void 0 || entry.provider === provider) && (account === void 0 || entry.account === account)).sort((a, b) => a.countedFrom - b.countedFrom).map((entry) => structuredClone(entry));
	}
	/** The windows the account's latest snapshot reported, with what it said; stored entries of others stay in `entries`. */
	observedWindows(provider, account) {
		return (this.accounts.get(accountKey$1(provider, account))?.series ?? []).filter((series) => series.absent !== true).map((series) => ({
			kind: series.kind,
			...scopeField(series.scope),
			resetReported: series.resetReported,
			...series.lengthMs === void 0 ? {} : { lengthMs: series.lengthMs }
		}));
	}
	/** Counts held between a stale chained entry and the next snapshot. */
	heldSums(provider, account) {
		return (this.accounts.get(accountKey$1(provider, account))?.series ?? []).flatMap((series) => series.held === void 0 ? [] : [{
			kind: series.kind,
			...scopeField(series.scope),
			...structuredClone(series.held)
		}]);
	}
	/** Remove the closed and ended-early entries from memory and return them, for the store to append. */
	drainClosed() {
		const closed = [...this.entryById.values()].filter((entry) => entry.status !== "open");
		for (const entry of closed) this.entryById.delete(entry.id);
		const drained = new Set(closed.map((entry) => entry.id));
		for (const state of this.accounts.values()) for (const series of state.series) if (series.kind !== "unclassified") series.entryIds = series.entryIds.filter((id) => !drained.has(id));
		return closed;
	}
	/**
	* A JSON-serialisable deep copy of the whole tracker memory. The store persists
	* the open entries from this (not by merging ids), because a pending
	* Window 0 copied into per-kind Window 0 entries is discarded without an
	* event.
	*/
	state() {
		return structuredClone({
			v: 1,
			...Number.isFinite(this.now) ? { now: this.now } : {},
			accounts: [...this.accounts.values()],
			entries: [...this.entryById.values()]
		});
	}
	/** Run one public operation; queued callbacks run after the outermost one finishes. */
	operation(work) {
		this.depth++;
		try {
			return work();
		} finally {
			this.depth--;
			if (this.depth === 0) for (let next = this.notifications.shift(); next !== void 0; next = this.notifications.shift()) try {
				next();
			} catch (error) {
				this.warn(`usage window callback failed: ${errorMessage(error)}`);
			}
		}
	}
	warn(message) {
		this.options.onWarn?.(message);
	}
	/**
	* Move the clock to `now` (never backwards) and apply what became due. A
	* non-finite instant is ignored: `+Infinity` would close every window at
	* once, and the clock could never come back from it.
	*/
	advanceTo(now) {
		if (!Number.isFinite(now)) return this.now;
		this.now = Math.max(this.now, now);
		for (const state of this.accounts.values()) for (const series of state.series) this.advanceSeries(state, series);
		return this.now;
	}
	/** Tracked provider, finite instant, and not before tracking start or the provider's clear. */
	admits(provider, at) {
		return isTrackedProvider(provider) && Number.isFinite(at) && at >= this.cutoff(provider);
	}
	accountState(provider, account) {
		const key = accountKey$1(provider, account);
		let state = this.accounts.get(key);
		if (state === void 0) {
			state = {
				provider,
				account,
				snapshotSeen: false,
				series: []
			};
			this.accounts.set(key, state);
		}
		return state;
	}
	/** Before the account's first snapshot its kinds are unknown: the request goes to the pending Window 0. */
	addToPending(state, model, counts, at, day) {
		const existing = this.lookup(state.pending);
		if (existing !== void 0 && this.rejectsOverflow(state, model, counts, [existing])) return [];
		const pending = existing ?? this.createWindow0(state, "pending", void 0, at);
		state.pending = pending.id;
		addTo(pending, model, counts, at, day);
		return [pending.id];
	}
	/** After the first snapshot: into the {@link target} of every series the model applies to. */
	addToSeries(state, model, counts, at, day) {
		const applicable = state.series.filter((series) => windowApplies(series, model, state.provider));
		const existing = applicable.flatMap((series) => this.existingTarget(series)?.sum ?? []);
		if (this.rejectsOverflow(state, model, counts, existing)) return [];
		const ids = [];
		for (const series of applicable) {
			const target = this.target(state, series, at);
			if (target === void 0) {
				series.turnedAway = true;
				continue;
			}
			addTo(target.sum, model, counts, at, day);
			if (target.id !== void 0) ids.push(target.id);
		}
		return ids;
	}
	/** Whether adding `counts` would pass `MAX_SAFE_INTEGER` in any of `sums`; warns when it would. */
	rejectsOverflow(state, model, counts, sums) {
		if (!sums.some((sum) => overflows(sum.models, model, counts))) return false;
		this.warn(`usage counts rejected for ${state.provider}/${model}: a window sum would pass MAX_SAFE_INTEGER`);
		return true;
	}
	/**
	* Where a request for `series` goes: what the series already has
	* ({@link existingTarget}), else a new held sum (anchored) or a
	* new Window 0 (created lazily before anchoring).
	*
	* An absent series creates nothing new (decision T2-4), so with no
	* existing target the request is turned away. What it already has keeps
	* counting, so each entry covers exactly the requests it received.
	* A renamed scope that still matches by `windowApplies` counts
	* into the old target too until it ends or the user clears.
	*/
	target(state, series, at) {
		const existing = this.existingTarget(series);
		if (existing !== void 0 || series.absent === true) return existing;
		if (series.anchored) {
			series.held = {
				countedFrom: at,
				lastAddedAt: at,
				models: {}
			};
			return { sum: series.held };
		}
		const window0 = this.createWindow0(state, series.kind, series.scope, at);
		this.attachWindow0(series, window0);
		return {
			sum: window0,
			id: window0.id
		};
	}
	/** The series' open real entry; else, once anchored, its held sum; before anchoring, its Window 0. */
	existingTarget(series) {
		const open = this.openEntry(series);
		if (open !== void 0) return {
			sum: open,
			id: open.id
		};
		if (series.anchored) return series.held === void 0 ? void 0 : { sum: series.held };
		const window0 = this.lookup(series.window0);
		return window0 === void 0 ? void 0 : {
			sum: window0,
			id: window0.id
		};
	}
	/**
	* Pair each window of a snapshot with the account's existing series.
	*
	* A series is identified by the provider's kind and scope ({@link seriesKey}).
	* Keying by order or by disclosed class instead would re-key a series when
	* a provider reorders windows or starts or stops disclosing `durationMs`
	* (Grok's legacy billing never does), and the abandoned series would keep
	* counting: one request in two windows, which no per-request record could
	* undo. Several windows with one key in a snapshot (two unscoped
	* `other` windows, from Claude's unknown `limits[]` kinds or Codex's odd
	* lengths) are paired with that key's series as a whole, best pair first
	* ({@link pairScore}), so a newly reported window cannot take an existing
	* window's series and read as its early reset. Windows left over get
	* new series.
	* @returns the windows with their series; `undefined` where a new series is needed.
	*/
	matchSeries(state, windows) {
		const pairs = windows.flatMap((window, index) => state.series.filter((series) => series.key === seriesKey(window)).map((series) => ({
			index,
			series,
			score: pairScore(series, window)
		}))).sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1]);
		const matched = /* @__PURE__ */ new Map();
		const taken = /* @__PURE__ */ new Set();
		for (const { index, series } of pairs) {
			if (matched.has(index) || taken.has(series)) continue;
			matched.set(index, series);
			taken.add(series);
		}
		return windows.map((window, index) => ({
			window,
			series: matched.get(index)
		}));
	}
	/** Create the series of one reported window if needed, and record what this snapshot says about it. */
	upsertSeries(state, window, existing, at) {
		let series = existing;
		if (series === void 0) {
			series = {
				key: seriesKey(window),
				kind: "unclassified",
				resetReported: false,
				anchored: false,
				entryIds: [],
				...scopeField(window.scope),
				...state.snapshotSeen ? { countFloor: at } : {}
			};
			state.series.push(series);
		}
		const reset = futureReset(window, at);
		const disclosed = validLength(window.durationMs);
		this.reclassify(state, series, classifyWindow(window));
		if (disclosed !== void 0) series.lengthMs = disclosed;
		else if (series.kind === "unclassified" && reset !== void 0 && series.lastReset !== void 0 && series.lastReset <= at && reset - series.lastReset > RESET_MATCH_TOLERANCE_MS && adjacentResets(series.lastReset, reset, at)) this.reclassify(state, series, classifyLength(reset - series.lastReset));
		series.resetReported = reset !== void 0;
		if (disclosed === void 0) {
			const nominal = NOMINAL_LENGTH_MS[series.kind];
			if (nominal !== void 0) series.lengthMs ??= nominal;
		}
		if (reset !== void 0) series.lastReset = reset;
		return series;
	}
	/**
	* Classify an unclassified series once (`unclassified` itself is a
	* no-op); its in-memory entries take the kind, ids unchanged, and
	* `onReclassify` names every entry so the store can update the ones already
	* saved. A classified series never changes kind again: a later different
	* disclosed length is read as jitter of the provider's report, not as a
	* different window.
	*/
	reclassify(state, series, kind) {
		if (kind === "unclassified" || series.kind !== "unclassified") return;
		series.kind = kind;
		for (const id of series.entryIds) {
			const entry = this.entryById.get(id);
			if (entry !== void 0) entry.kind = kind;
		}
		const change = {
			provider: state.provider,
			account: state.account,
			kind,
			ids: [...series.entryIds]
		};
		series.entryIds = series.entryIds.filter((id) => this.entryById.has(id));
		const notify = this.options.onReclassify;
		if (notify !== void 0 && change.ids.length > 0) this.notifications.push(() => {
			notify(change);
		});
	}
	/** copy the pending Window 0 into a Window 0 per reported series, per model by `windowApplies`, then discard it. */
	splitPending(state) {
		const pending = this.lookup(state.pending);
		delete state.pending;
		if (pending === void 0) return;
		this.entryById.delete(pending.id);
		for (const series of state.series) {
			const models = {};
			addModels(models, pending.models, (model) => windowApplies(series, model, state.provider));
			if (Object.keys(models).length === 0) continue;
			const window0 = this.createWindow0(state, series.kind, series.scope, pending.countedFrom);
			window0.models = models;
			for (const [day, sums] of Object.entries(pending.days ?? {})) {
				const applicable = Object.fromEntries(Object.entries(sums).filter(([model]) => windowApplies(series, model, state.provider)));
				if (Object.keys(applicable).length > 0) (window0.days ??= {})[day] = structuredClone(applicable);
			}
			if (pending.lastAddedAt !== void 0) window0.lastAddedAt = pending.lastAddedAt;
			this.attachWindow0(series, window0);
		}
	}
	/** One reported window's reset applied to its series; a window with no future reset changes nothing here. */
	applyReset(state, series, window, at) {
		const reset = futureReset(window, at);
		if (reset === void 0) return;
		const start = startFor(state.provider, series.kind, window, reset);
		const open = this.openEntry(series);
		if (open?.resetsAt !== void 0) this.compareReset(state, series, open, open.resetsAt, reset, start, at);
		else if (open !== void 0) learnReset(open, reset, start);
		else if (series.anchored) this.reopen(state, series, start ?? observedStart(at), reset, at);
		else if (start === void 0) series.pendingR1 = reset;
		else this.anchor(state, series, start, reset, at);
	}
	/** Record the snapshot's observed quota utilization % (0–100) onto the series' active entry. */
	recordQuotaPercent(series, window, at) {
		const pct = clampPercent(window.usedPercent);
		if (pct === void 0) return;
		const target = this.openEntry(series) ?? (!series.anchored ? this.lookup(series.window0) : void 0);
		if (target === void 0) return;
		if (target.quotaObservedAt === void 0 || at >= target.quotaObservedAt) {
			target.quotaUsedPercent = pct;
			target.quotaObservedAt = at;
		}
		target.quotaPeakPercent = target.quotaPeakPercent === void 0 ? pct : Math.max(target.quotaPeakPercent, pct);
	}
	/** An open entry with a known reset sees `reset`: jitter of the same window, or an early reset. */
	compareReset(state, series, open, knownReset, reset, start, at) {
		const [low, high] = open.resetRange ?? [knownReset, knownReset];
		if (reset >= high - RESET_MATCH_TOLERANCE_MS && reset <= low + RESET_MATCH_TOLERANCE_MS) {
			open.resetsAt = reset;
			open.resetRange = [Math.min(low, reset), Math.max(high, reset)];
			return;
		}
		this.endEarly(open, at, "detected");
		this.openReal(state, series, start ?? observedStart(at), at, reset);
	}
	/**
	* the first reset reported after the series' last entry ended
	* opens the next window, which takes the held counts. It counts from the
	* first held request; else from the opening observation if a request was
	* turned away meanwhile (it must not claim that request); else from the
	* window's start, but not before the previous entry's end.
	*/
	reopen(state, series, start, reset, at) {
		const held = series.held;
		delete series.held;
		const countedFrom = held?.countedFrom ?? (series.turnedAway === true ? at : Math.max(start.startsAt, series.lastEnd ?? Number.NEGATIVE_INFINITY));
		const entry = this.openReal(state, series, start, countedFrom, reset);
		if (held !== void 0) {
			addModels(entry.models, held.models);
			if (held.days !== void 0) entry.days = structuredClone(held.days);
			entry.lastAddedAt = held.lastAddedAt;
			const notify = this.options.onHeldPromote;
			if (notify !== void 0) {
				const promotion = {
					provider: state.provider,
					account: state.account,
					seriesKey: series.key,
					entryId: entry.id
				};
				this.notifications.push(() => {
					notify(promotion);
				});
			}
		}
	}
	/**
	* The first real entry of a series with a derivable start. It counts from the anchoring observation when a Window 0
	* closes there, or when a request was turned away before it (it must not
	* claim that request); otherwise from max(start, tracking start or clear,
	* the series' first observation).
	*/
	anchor(state, series, start, reset, at) {
		const countedFrom = this.closeWindow0(series, at) || series.turnedAway === true ? at : Math.max(start.startsAt, this.cutoff(state.provider), series.countFloor ?? Number.NEGATIVE_INFINITY);
		this.openReal(state, series, start, countedFrom, reset);
	}
	/** Apply the transitions due by `this.now` to one series, oldest first, until none is due. */
	advanceSeries(state, series) {
		while (this.chainAtReset(state, series) || this.closeStale(series) || this.reachR1(state, series));
	}
	/** an open entry whose reset is reached closes there, and the next window opens from it. */
	chainAtReset(state, series) {
		const open = this.openEntry(series);
		if (open?.resetsAt === void 0 || open.resetsAt > this.now) return false;
		const reset = open.resetsAt;
		this.close(open, "closed");
		if (series.absent === true) this.endSeries(series, reset);
		else this.openReal(state, series, {
			startsAt: reset,
			startSource: "previous-reset"
		}, reset);
		return true;
	}
	/**
	* a chained entry whose reset was never reported closes at its
	* start + length, kept even when empty, with no chaining across missed
	* windows. A series with no disclosed or nominal length (monthly or
	* unclassified without `durationMs`) never does: it stays open, still
	* counting, until the next observed reset closes it.
	*/
	closeStale(series) {
		const open = this.openEntry(series);
		if (open === void 0 || open.resetsAt !== void 0 || open.startsAt === void 0 || series.lengthMs === void 0) return false;
		const end = open.startsAt + series.lengthMs;
		if (end > this.now) return false;
		open.endedAt = end;
		this.close(open, "closed");
		this.endSeries(series, end);
		return true;
	}
	/**
	* a start-less series anchors exactly at its first observed reset R1
	* once R1 is reached. An absent series opens nothing, so if R1
	* passes while it is absent, it waits until the window is reported again.
	* - If its Window 0 kept counting past R1 meanwhile, the split at
	*   R1 is no longer exact, and Window 0 closes only at an exact R1 (plan
	*   §3.3): R1 is dropped and the next reported reset anchors instead.
	* - If a request was turned away (no Window 0), the entry still starts at
	*   R1 but counts from its own opening, like {@link anchor}, so it never
	*   claims that request.
	*/
	reachR1(state, series) {
		const r1 = series.pendingR1;
		if (series.anchored || series.absent === true || r1 === void 0 || r1 > this.now) return false;
		delete series.pendingR1;
		if ((this.lookup(series.window0)?.lastAddedAt ?? Number.NEGATIVE_INFINITY) >= r1) return true;
		this.closeWindow0(series, r1);
		this.openReal(state, series, {
			startsAt: r1,
			startSource: "previous-reset"
		}, series.turnedAway === true ? this.now : r1);
		return true;
	}
	/** The series has no open entry from `end` until a reported reset reopens it . */
	endSeries(series, end) {
		delete series.open;
		series.lastEnd = end;
	}
	/** A new open Window 0 counted from `at`; the caller attaches it. */
	createWindow0(state, kind, scope, at) {
		return this.create(state, {
			kind,
			window0: this.clearedAt[state.provider] === void 0 ? "tracking-start" : "cleared",
			...scopeField(scope),
			startSource: "first-usage",
			countedFrom: at
		});
	}
	attachWindow0(series, window0) {
		series.window0 = window0.id;
		series.entryIds.push(window0.id);
	}
	/** Close the series' Window 0 at `at`, if it has one; the caller opens the first real entry. */
	closeWindow0(series, at) {
		const window0 = this.lookup(series.window0);
		delete series.window0;
		if (window0 === void 0) return false;
		window0.endedAt = at;
		this.close(window0, "closed");
		return true;
	}
	openReal(state, series, start, countedFrom, reset) {
		const entry = this.create(state, {
			kind: series.kind,
			...scopeField(series.scope),
			...start,
			...reset === void 0 ? {} : {
				resetsAt: reset,
				resetRange: [reset, reset]
			},
			countedFrom
		});
		series.anchored = true;
		series.open = entry.id;
		series.entryIds.push(entry.id);
		delete series.lastEnd;
		delete series.turnedAway;
		return entry;
	}
	create(state, fields) {
		const base = [
			state.provider,
			state.account,
			fields.kind,
			fields.scope ?? "",
			fields.startsAt ?? ENTRY_ID.window0Start,
			fields.countedFrom
		].map((part) => encodeURIComponent(String(part))).join(ENTRY_ID.separator);
		let id = base;
		for (let n = ENTRY_ID.firstDuplicate; this.entryById.has(id); n++) id = `${base}${ENTRY_ID.duplicateMark}${n}`;
		const entry = {
			v: 1,
			id,
			provider: state.provider,
			account: state.account,
			status: "open",
			models: {},
			...fields
		};
		this.entryById.set(id, entry);
		return entry;
	}
	lookup(id) {
		return id === void 0 ? void 0 : this.entryById.get(id);
	}
	openEntry(series) {
		const entry = this.lookup(series.open);
		return entry?.status === "open" ? entry : void 0;
	}
	endEarly(entry, at, reason) {
		entry.endedAt = at;
		entry.endReason = reason;
		this.close(entry, "ended-early");
	}
	/** Mark `entry` closed and queue `onClose` with a copy: the entry may change again before the callback runs. */
	close(entry, status) {
		entry.status = status;
		const notify = this.options.onClose;
		if (notify === void 0) return;
		const closed = structuredClone(entry);
		this.notifications.push(() => {
			notify(closed);
		});
	}
	cutoff(provider) {
		return Math.max(this.trackingStartedAt, this.clearedAt[provider] ?? Number.NEGATIVE_INFINITY);
	}
};
/** Joins key parts; a character no provider id, account key, kind or scope contains. */
const KEY_SEPARATOR = "\0";
/** Entry id format (see `WindowTracker.create`). */
const ENTRY_ID = {
	separator: "/",
	window0Start: "w0",
	duplicateMark: "#",
	firstDuplicate: 2
};
function accountKey$1(provider, account) {
	return [provider, account].join(KEY_SEPARATOR);
}
/** The identity of one reported window: the provider's kind and scope (see `WindowTracker.matchSeries`). */
function seriesKey(window) {
	return [window.kind, window.scope ?? ""].join(KEY_SEPARATOR);
}
/** `{ scope }` when there is one, so an unscoped object has no `scope` key (exactOptionalPropertyTypes, JSON). */
function scopeField(scope) {
	return scope === void 0 ? {} : { scope };
}
/**
* How well a window continues a series of its key, lower first: a differing
* disclosed length first (both sides disclose and disagree, so it is most
* likely another window), then the distance between resets (a reset moves
* only on an early reset). A window or series without a reset is
* furthest. The order of the snapshot never matters.
*/
function pairScore(series, window) {
	const length = validLength(window.durationMs);
	const mismatch = length !== void 0 && series.lengthMs !== void 0 && length !== series.lengthMs ? 1 : 0;
	const reset = window.resetsAt;
	return [mismatch, reset === void 0 || series.lastReset === void 0 ? Number.POSITIVE_INFINITY : Math.abs(reset - series.lastReset)];
}
/**
* Whether the reset R2, first reported at `at`, ends the window that began
* at the previous reset R1, so R2 − R1 is one window's length.
*
* The decided condition is "a snapshot fetched after R1 and before R2
* reported R2". Alone, that does not exclude a gap: a daily quota fetched
* on day 0 (R1 = day 1) and next on day 7 (R2 = day 8) meets it. Seeing R2
* in the first half of [R1, R2) does: if unobserved resets fell between
* R1 and R2, the windows would be at most half of R2 − R1 long (equal
* lengths, as every classified kind has), and the window ending at R2
* could not contain `at`. A later first sighting waits for the next pair.
*/
function adjacentResets(r1, r2, at) {
	return at >= r1 && at < r2 && (at - r1) * 2 < r2 - r1;
}
/** The fallback start: the instant the window was observed to begin. */
function observedStart(at) {
	return {
		startsAt: at,
		startSource: "observed"
	};
}
/** The window's reset when reported and still ahead of the observation; a passed reset anchors nothing. */
function futureReset(window, at) {
	const reset = window.resetsAt;
	return reset !== void 0 && Number.isFinite(reset) && reset > at ? reset : void 0;
}
/**
* An open entry with no reset yet (chained, R1-anchored or redeemed)
* learns it. A rule-4 start (`previous-reset`) is replaced only by a
* provider-disclosed one (rules 1–2): a nominal start is a guess, and an
* exact redemption instant is better than either.
*/
function learnReset(open, reset, start) {
	open.resetsAt = reset;
	open.resetRange = [reset, reset];
	if (start !== void 0 && open.startSource === "previous-reset" && start.startSource !== "nominal") Object.assign(open, start);
}
/** Clamp a finite provider percentage to [0, 100]; ignore NaN/Infinity. */
function clampPercent(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return void 0;
	return Math.min(100, Math.max(0, value));
}
/** Use the disclosed or nominal start; otherwise the series waits for an observed reset. */
function startFor(provider, kind, window, reset) {
	const disclosed = DISCLOSED_START_SOURCE[provider];
	const length = validLength(window.durationMs);
	if (disclosed !== void 0 && length !== void 0) return {
		startsAt: reset - length,
		startSource: disclosed
	};
	const nominal = NOMINAL_LENGTH_MS[kind];
	return nominal === void 0 ? void 0 : {
		startsAt: reset - nominal,
		startSource: "nominal"
	};
}

//#endregion
//#region src/usage/usage-schema.ts
const ENTRY_KINDS = [
	"5h",
	"weekly",
	"monthly",
	"unclassified",
	"pending"
];
const WINDOW_KINDS = [
	"5h",
	"weekly",
	"monthly",
	"unclassified"
];
const START_SOURCES = [
	"disclosed",
	"length",
	"nominal",
	"previous-reset",
	"redemption",
	"first-usage",
	"observed"
];
const STATUSES = [
	"open",
	"closed",
	"ended-early"
];
const WINDOW0_REASONS = ["tracking-start", "cleared"];
const END_REASONS = ["detected", "redemption"];
function isObject$1(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isInstant(value) {
	return typeof value === "number" && Number.isFinite(value);
}
function isCount(value) {
	return Number.isSafeInteger(value) && value >= 0;
}
function isPercent(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}
function oneOf(value, allowed) {
	return typeof value === "string" && allowed.includes(value);
}
/** Copy `key` from `from` when present and `valid`; `false` when present but invalid. */
function copyOptional(to, from, key, valid) {
	if (from[key] === void 0) return true;
	if (!valid(from[key])) return false;
	to[key] = from[key];
	return true;
}
function isResetRange(value) {
	return Array.isArray(value) && value.length === 2 && isInstant(value[0]) && isInstant(value[1]);
}
/**
* Per-model sums with exactly the allowlisted buckets: the five disjoint ones,
* plus the two cache-write durations for Claude only.
* @returns `undefined` when any bucket is missing or not a non-negative safe integer.
*/
function sanitizeModels(provider, value) {
	return sanitizeBuckets(value, provider === CACHE_WRITE_SPLIT_PROVIDER);
}
/** {@link sanitizeModels} with the split buckets kept only when `split`. */
function sanitizeBuckets(value, split) {
	if (!isObject$1(value)) return void 0;
	const models = {};
	for (const [model, sums] of Object.entries(value)) {
		if (!isObject$1(sums) || !REQUIRED_BUCKETS.every((bucket) => isCount(sums[bucket]))) return void 0;
		const counts = Object.fromEntries(REQUIRED_BUCKETS.map((bucket) => [bucket, sums[bucket]]));
		if (split) for (const bucket of SPLIT_BUCKETS) {
			const count = sums[bucket];
			if (count === void 0) continue;
			if (!isCount(count)) return void 0;
			counts[bucket] = count;
		}
		Object.defineProperty(models, model, {
			value: counts,
			enumerable: true,
			configurable: true,
			writable: true
		});
	}
	return models;
}
/** Keep only validated UTC dates and token counters; do not invent dates for old totals. */
function sanitizeDays(provider, value) {
	return sanitizeDaysWith(value, provider === CACHE_WRITE_SPLIT_PROVIDER);
}
function sanitizeDaysWith(value, split) {
	if (!isObject$1(value)) return void 0;
	const days = {};
	for (const [day, models] of Object.entries(value)) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return void 0;
		const time = new Date(day);
		if (!Number.isFinite(time.getTime()) || time.toISOString().slice(0, 10) !== day) return void 0;
		const sums = sanitizeBuckets(models, split);
		if (sums === void 0) return void 0;
		days[day] = sums;
	}
	return days;
}
/**
* A copy of `value` holding only {@link WindowUsageEntry} keys, or
* `undefined` when it is not a valid entry of `provider`.
*/
function sanitizeEntry(provider, value) {
	if (!isObject$1(value) || value.v !== 1 || value.provider !== provider) return void 0;
	if (typeof value.id !== "string" || typeof value.account !== "string" || !oneOf(value.kind, ENTRY_KINDS) || !oneOf(value.startSource, START_SOURCES) || !oneOf(value.status, STATUSES) || !isInstant(value.countedFrom)) return void 0;
	const models = sanitizeModels(provider, value.models);
	if (models === void 0) return void 0;
	const days = value.days === void 0 ? void 0 : sanitizeDays(provider, value.days);
	if (value.days !== void 0 && days === void 0) return void 0;
	const entry = {
		v: 1,
		id: value.id,
		provider,
		account: value.account,
		kind: value.kind,
		startSource: value.startSource,
		status: value.status,
		countedFrom: value.countedFrom,
		models,
		...days === void 0 ? {} : { days }
	};
	if (![
		["window0", (field) => oneOf(field, WINDOW0_REASONS)],
		["scope", (field) => typeof field === "string"],
		["startsAt", isInstant],
		["resetsAt", isInstant],
		["resetRange", isResetRange],
		["endedAt", isInstant],
		["endReason", (field) => oneOf(field, END_REASONS)],
		["lastAddedAt", isInstant],
		["quotaUsedPercent", isPercent],
		["quotaPeakPercent", isPercent],
		["quotaObservedAt", isInstant]
	].every(([key, valid]) => copyOptional(entry, value, key, valid))) return void 0;
	if (Array.isArray(entry.resetRange)) entry.resetRange = [...entry.resetRange];
	return entry;
}
/** The held sum of a series: aggregate instants and sums only. */
function sanitizeHeld(provider, value) {
	if (!isObject$1(value) || !isInstant(value.countedFrom) || !isInstant(value.lastAddedAt)) return void 0;
	const models = sanitizeModels(provider, value.models);
	const days = value.days === void 0 ? void 0 : sanitizeDays(provider, value.days);
	if (models === void 0 || value.days !== void 0 && days === void 0) return void 0;
	return {
		countedFrom: value.countedFrom,
		lastAddedAt: value.lastAddedAt,
		models,
		...days === void 0 ? {} : { days }
	};
}
/** A copy of one series holding only {@link SeriesState} keys, or `undefined` when invalid. */
function sanitizeSeries(provider, value) {
	if (!isObject$1(value) || typeof value.key !== "string" || !oneOf(value.kind, WINDOW_KINDS) || typeof value.resetReported !== "boolean" || typeof value.anchored !== "boolean" || !Array.isArray(value.entryIds) || !value.entryIds.every((id) => typeof id === "string")) return void 0;
	const series = {
		key: value.key,
		kind: value.kind,
		resetReported: value.resetReported,
		anchored: value.anchored,
		entryIds: [...value.entryIds]
	};
	if (![
		["scope", (field) => typeof field === "string"],
		["lengthMs", (field) => isInstant(field) && field > 0],
		["lastReset", isInstant],
		["pendingR1", isInstant],
		["countFloor", isInstant],
		["window0", (field) => typeof field === "string"],
		["open", (field) => typeof field === "string"],
		["lastEnd", isInstant],
		["absent", (field) => field === true],
		["turnedAway", (field) => field === true]
	].every(([key, valid]) => copyOptional(series, value, key, valid))) return void 0;
	if (value.held !== void 0) {
		const held = sanitizeHeld(provider, value.held);
		if (held === void 0) return void 0;
		series.held = held;
	}
	return series;
}
/** A copy of one account's tracker state holding only {@link AccountState} keys, or `undefined` when invalid. */
function sanitizeAccount(provider, value) {
	if (!isObject$1(value) || value.provider !== provider || typeof value.account !== "string" || typeof value.snapshotSeen !== "boolean" || !Array.isArray(value.series)) return void 0;
	if (value.pending !== void 0 && typeof value.pending !== "string") return void 0;
	const series = value.series.map((item) => sanitizeSeries(provider, item));
	if (series.some((item) => item === void 0)) return void 0;
	return {
		provider,
		account: value.account,
		snapshotSeen: value.snapshotSeen,
		...typeof value.pending === "string" ? { pending: value.pending } : {},
		series
	};
}
/**
* The sums of every day, per model.
*/
function modelsOfDays(days) {
	let models = {};
	for (const day of Object.keys(days).sort()) models = combineModels(models, days[day]);
	return pruneModels(models);
}
/** Parse `pre-tracking.json`; `undefined` when it is not a valid total. */
function parsePreTracking(value) {
	if (!isObject$1(value) || !isInstant(value.trackingStartedAt)) return void 0;
	if (value.v === 1) {
		const models = sanitizeBuckets(value.models, false);
		return models === void 0 ? void 0 : {
			v: 1,
			trackingStartedAt: value.trackingStartedAt,
			days: {},
			models
		};
	}
	if (value.v !== 2) return void 0;
	const days = sanitizeDaysWith(value.days, false);
	return days === void 0 ? void 0 : {
		v: 2,
		trackingStartedAt: value.trackingStartedAt,
		days,
		models: modelsOfDays(days)
	};
}
/** Parse `meta.json`; `undefined` when it is not a valid meta file. */
function parseMeta(value) {
	if (!isObject$1(value) || value.v !== 1 || !isInstant(value.trackingStartedAt) || !isObject$1(value.clearedAt)) return void 0;
	const clearedAt = {};
	for (const [provider, at] of Object.entries(value.clearedAt)) {
		if (!isInstant(at)) return void 0;
		if (!isTrackedProvider(provider)) return void 0;
		clearedAt[provider] = at;
	}
	return {
		v: 1,
		trackingStartedAt: value.trackingStartedAt,
		clearedAt
	};
}
/**
* Parse `<provider>/open.json`. Invalid entries and accounts are dropped one
* by one, with their count, so one damaged record does not cost the others.
* @returns `undefined` when the file as a whole is not an open file.
*/
function parseOpenFile(provider, value) {
	if (!isObject$1(value) || value.v !== 1 || !Array.isArray(value.entries)) return void 0;
	const rawAccounts = Array.isArray(value.accounts) ? value.accounts : [];
	const entries = value.entries.map((item) => sanitizeEntry(provider, item));
	const accounts = rawAccounts.map((item) => sanitizeAccount(provider, item));
	const valid = (item) => item !== void 0;
	return {
		file: {
			v: 1,
			...isInstant(value.clearedAt) ? { clearedAt: value.clearedAt } : {},
			entries: entries.filter(valid),
			accounts: accounts.filter(valid)
		},
		dropped: entries.length + accounts.length - entries.filter(valid).length - accounts.filter(valid).length
	};
}
/** The closed-file year of an entry: the UTC year of `startsAt`, else of `countedFrom`. */
function closedYear(entry) {
	return new Date(entry.startsAt ?? entry.countedFrom).getUTCFullYear();
}
/** `a + sign × b`, bucket by bucket and model by model, as a new object. */
function combineModels(a, b, sign = 1) {
	const result = structuredClone(a);
	for (const [model, counts] of Object.entries(b)) {
		const sum = result[model] ?? zeroLike(counts);
		for (const bucket of REQUIRED_BUCKETS) sum[bucket] += sign * counts[bucket];
		for (const bucket of SPLIT_BUCKETS) if (counts[bucket] !== void 0) sum[bucket] = (sum[bucket] ?? 0) + sign * counts[bucket];
		result[model] = sum;
	}
	return result;
}
function zeroLike(counts) {
	const zero = Object.fromEntries(REQUIRED_BUCKETS.map((bucket) => [bucket, 0]));
	for (const bucket of SPLIT_BUCKETS) if (counts[bucket] !== void 0) zero[bucket] = 0;
	return zero;
}
/** Every bucket of every model zero (or no model at all). */
function zeroModels(models) {
	return Object.values(models).every((counts) => REQUIRED_BUCKETS.every((bucket) => counts[bucket] === 0) && SPLIT_BUCKETS.every((bucket) => (counts[bucket] ?? 0) === 0));
}
/** Drop models whose sums are all zero, so a subtracted share leaves no empty rows. */
function pruneModels(models) {
	return Object.fromEntries(Object.entries(models).filter(([, counts]) => !zeroModels({ counts })));
}
/** Daywise addition/subtraction, preserving unallocated legacy window counts separately. */
function combineDays(a, b, sign = 1) {
	const days = {};
	for (const day of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
		const sums = pruneModels(combineModels(a?.[day] ?? {}, b?.[day] ?? {}, sign));
		if (!zeroModels(sums)) days[day] = sums;
	}
	return days;
}

//#endregion
//#region src/providers/catalog-store.ts
/**
* Absolute path of the catalog store file.
* @returns `dshHomePath('plugins', 'subscriptions', 'models.json')`.
*/
function modelsFilePath() {
	return dshHomePath("plugins", "subscriptions", "models.json");
}
/** The per-account section of the file, or undefined when absent or malformed. */
function accountSection(store, provider) {
	const accounts = store.accounts;
	if (typeof accounts !== "object" || accounts === null || Array.isArray(accounts)) return void 0;
	const section = accounts[provider];
	if (typeof section !== "object" || section === null || Array.isArray(section)) return void 0;
	return section;
}
/** Validate one persisted reasoning block, or undefined when malformed. */
function sanitizeReasoning(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	if (!Array.isArray(raw.efforts) || raw.efforts.length === 0) return void 0;
	const seen = /* @__PURE__ */ new Set();
	const efforts = [];
	for (const entry of raw.efforts) {
		if (typeof entry !== "object" || entry === null) return void 0;
		const effort = entry;
		if (typeof effort.id !== "string" || effort.id.length === 0 || typeof effort.name !== "string" || effort.name.length === 0 || effort.description !== void 0 && typeof effort.description !== "string" || seen.has(effort.id)) return void 0;
		seen.add(effort.id);
		efforts.push({
			id: ReasoningEffortId(effort.id),
			name: effort.name,
			...effort.description === void 0 ? {} : { description: effort.description }
		});
	}
	if (raw.defaultEffort !== void 0 && (typeof raw.defaultEffort !== "string" || !seen.has(raw.defaultEffort))) return void 0;
	return {
		efforts,
		...raw.defaultEffort === void 0 ? {} : { defaultEffort: ReasoningEffortId(raw.defaultEffort) }
	};
}
/** Validate one persisted model, or undefined when malformed. */
function sanitizeModel(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	if (typeof raw.id !== "string" || raw.id.length === 0 || typeof raw.name !== "string" || raw.name.length === 0 || raw.description !== void 0 && typeof raw.description !== "string" || raw.contextWindow !== void 0 && (typeof raw.contextWindow !== "number" || !Number.isInteger(raw.contextWindow) || raw.contextWindow <= 0) || raw.maxContextWindow !== void 0 && (typeof raw.maxContextWindow !== "number" || !Number.isSafeInteger(raw.maxContextWindow) || raw.maxContextWindow <= 0) || raw.contextWindowOptions !== void 0 && (!Array.isArray(raw.contextWindowOptions) || raw.contextWindowOptions.length === 0 || raw.contextWindowOptions.some((option) => typeof option !== "number" || !Number.isSafeInteger(option) || option <= 0)) || raw.maxOutputTokens !== void 0 && (typeof raw.maxOutputTokens !== "number" || !Number.isSafeInteger(raw.maxOutputTokens) || raw.maxOutputTokens <= 0) || raw.priority !== void 0 && (typeof raw.priority !== "number" || !Number.isFinite(raw.priority))) return void 0;
	const reasoning = raw.reasoning === void 0 ? void 0 : sanitizeReasoning(raw.reasoning);
	if (raw.reasoning !== void 0 && reasoning === void 0) return void 0;
	const thinkingType = raw.thinkingType;
	if (thinkingType !== void 0 && thinkingType !== "enabled" && thinkingType !== "adaptive") return void 0;
	const fastTier = raw.fastTier;
	if (fastTier !== void 0 && typeof fastTier !== "boolean") return void 0;
	const copilotWire = raw.copilotWire;
	if (copilotWire !== void 0 && copilotWire !== "chat-completions" && copilotWire !== "responses") return;
	const copilotResponses = raw.copilotResponses;
	if (copilotResponses !== void 0 && typeof copilotResponses !== "boolean") return void 0;
	let antigravity;
	if (raw.antigravity !== void 0) {
		const profile = raw.antigravity;
		if (!profile || typeof profile.visible !== 'boolean' || Array.isArray(profile)) return;
		const { visible, thinkingLevel, thinkingBudget } = profile;
		if (thinkingLevel !== void 0 && !['LOW', 'MEDIUM', 'HIGH'].includes(thinkingLevel)) return;
		if (thinkingBudget !== void 0 && (!Number.isSafeInteger(thinkingBudget) || thinkingBudget < -1)) return;
		antigravity = { visible, ...thinkingLevel === void 0 ? {} : { thinkingLevel }, ...thinkingBudget === void 0 ? {} : { thinkingBudget } };
	}
	const inputModalities = raw.inputModalities;
	if (inputModalities !== void 0 && (!Array.isArray(inputModalities) || inputModalities.length === 0 || inputModalities.some((modality) => modality !== "text" && modality !== "image"))) return void 0;
	return {
		id: raw.id,
		name: raw.name,
		...raw.description === void 0 ? {} : { description: raw.description },
		...raw.contextWindow === void 0 ? {} : { contextWindow: raw.contextWindow },
		...antigravity === void 0 ? {} : { antigravity },
		...raw.maxContextWindow === void 0 ? {} : { maxContextWindow: raw.maxContextWindow },
		...raw.contextWindowOptions === void 0 ? {} : { contextWindowOptions: [...raw.contextWindowOptions] },
		...raw.maxOutputTokens === void 0 ? {} : { maxOutputTokens: raw.maxOutputTokens },
		...raw.priority === void 0 ? {} : { priority: raw.priority },
		...reasoning === void 0 ? {} : { reasoning },
		...thinkingType === void 0 ? {} : { thinkingType },
		...fastTier === void 0 ? {} : { fastTier },
		...copilotWire === void 0 ? {} : { copilotWire },
		...copilotResponses === void 0 ? {} : { copilotResponses },
		...inputModalities === void 0 ? {} : { inputModalities: [...inputModalities] }
	};
}
/**
* Validate one persisted snapshot. Strict: any malformed field drops the
* whole snapshot rather than repairing it — the next successful discovery
* rewrites the entry anyway.
* @param value - the raw per-provider file entry.
* @returns the validated snapshot, or undefined when unusable.
*/
function sanitizeSnapshot(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return void 0;
	if (!Array.isArray(raw.models) || raw.models.length === 0) return void 0;
	const seen = /* @__PURE__ */ new Set();
	const models = [];
	for (const entry of raw.models) {
		const model = sanitizeModel(entry);
		if (model === void 0 || seen.has(model.id)) return void 0;
		seen.add(model.id);
		models.push(model);
	}
	return {
		at: raw.at,
		models
	};
}
/** Read the whole file; missing or unparsable reads as an empty cache. */
async function readCatalogFile(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return {};
	}
	try {
		const parsed = parseJsonText(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		return parsed;
	} catch {
		return {};
	}
}
/**
* Windows refuses to replace a file another handle holds open without
* `FILE_SHARE_DELETE` (an indexer, antivirus scan, or a second dsh profile
* reading the cache), surfacing as a transient `EPERM`/`EBUSY`/`EACCES` on
* `rename` (issue #129). Retry briefly before giving the write up.
*/
const RENAME_RETRY_CODES = new Set([
	"EPERM",
	"EBUSY",
	"EACCES"
]);
const RENAME_RETRIES = 5;
const RENAME_RETRY_DELAY_MS = 20;
/**
* `rename` with a short bounded retry on share-mode conflicts. Exported for
* the usage store, which writes its files the same way through an
* injectable file system, hence `renameFn`.
*/
async function renameWithRetry(from, to, renameFn = rename) {
	for (let attempt = 0;; attempt++) try {
		await renameFn(from, to);
		return;
	} catch (error) {
		const code = error.code;
		if (attempt >= RENAME_RETRIES || code === void 0 || !RENAME_RETRY_CODES.has(code)) throw error;
		await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS * (attempt + 1)));
	}
}
/** Persist the whole file atomically (tmp file + rename). */
async function writeCatalogFile(store, path) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(store, null, 2));
		await renameWithRetry(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}
/** Serialize snapshot updates so parallel account discoveries cannot erase siblings. */
const catalogWrites = /* @__PURE__ */ new Map();
function updateCatalogFile(path, update) {
	const pending = (catalogWrites.get(path) ?? Promise.resolve()).catch(() => void 0).then(async () => {
		const store = await readCatalogFile(path);
		if (update(store)) await writeCatalogFile(store, path);
	});
	catalogWrites.set(path, pending);
	pending.finally(() => {
		if (catalogWrites.get(path) === pending) catalogWrites.delete(path);
	}).catch(() => void 0);
	return pending;
}
/**
* Build the durable half of one provider's catalog cache over the shared
* models.json file. Snapshot mutations are serialized across providers/accounts.
* @param provider - the provider route keying the file entry.
* @param path - store file path; defaults to {@link modelsFilePath}.
* @returns the persistence hooks for {@link ModelCatalogCache}.
*/
function catalogStore(provider, path = modelsFilePath()) {
	return {
		async load() {
			return sanitizeSnapshot((await readCatalogFile(path))[provider]);
		},
		async save(snapshot) {
			await updateCatalogFile(path, (store) => {
				store[provider] = snapshot;
				return true;
			});
		},
		async clear() {
			await updateCatalogFile(path, (store) => {
				if (store[provider] === void 0) return false;
				delete store[provider];
				return true;
			});
		}
	};
}
/**
* The durable half of one NON-default account's catalog cache. The provider
* entry belongs to the default account; every other account keeps its own
* snapshot under `accounts[provider][account]`, so a working secondary login
* survives restarts and network failures even when the default login is dead.
* @param provider - the provider route.
* @param account - the canonical account key.
* @param path - store file path; defaults to {@link modelsFilePath}.
* @returns the persistence hooks for {@link ModelCatalogCache}.
*/
function accountCatalogStore(provider, account, path = modelsFilePath()) {
	return {
		async load() {
			const section = accountSection(await readCatalogFile(path), provider);
			return section !== void 0 && Object.hasOwn(section, account) ? sanitizeSnapshot(section[account]) : void 0;
		},
		async save(snapshot) {
			await updateCatalogFile(path, (store) => {
				const accounts = typeof store.accounts === "object" && store.accounts !== null && !Array.isArray(store.accounts) ? store.accounts : {};
				const section = {
					...accountSection(store, provider) ?? {},
					[account]: snapshot
				};
				store.accounts = {
					...accounts,
					[provider]: section
				};
				return true;
			});
		},
		async clear() {
			await updateCatalogFile(path, (store) => {
				const section = accountSection(store, provider);
				if (section === void 0 || !Object.hasOwn(section, account)) return false;
				const rest = { ...section };
				delete rest[account];
				store.accounts = {
					...store.accounts,
					[provider]: rest
				};
				return true;
			});
		}
	};
}

//#endregion
//#region src/usage/usage-files.ts
/** The real file system (node:fs/promises). */
const nodeUsageFileSystem = {
	readFile: (path) => readFile(path, "utf8"),
	writeFile: (path, data, options) => writeFile(path, data, {
		mode: 384,
		...options?.exclusive === true ? { flag: "wx" } : {}
	}),
	appendFile: (path, data) => appendFile(path, data, { mode: 384 }),
	rename: (from, to) => rename(from, to),
	rm: (path, options) => rm(path, {
		force: true,
		recursive: options?.recursive === true
	}),
	mkdir: async (path) => {
		await mkdir(path, { recursive: true });
	},
	readdir: async (path) => {
		try {
			return await readdir(path);
		} catch (error) {
			if (errorCode(error) === "ENOENT") return [];
			throw error;
		}
	},
	stat: (path) => stat(path)
};
/** The string `code` of an error (a Node file-system error, a DSH `HarnessError`), if any. */
function errorCode(error) {
	return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : void 0;
}
/** A file's text, or `undefined` when it does not exist. */
async function readOptional(fs, path) {
	try {
		return await fs.readFile(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return void 0;
		throw error;
	}
}
/**
* Replace `path` with `data` atomically: a temp file in the same directory,
* then a rename, so a reader or a crash never sees a partial file. The temp
* file is removed when the write fails.
*/
async function writeAtomic(fs, path, data) {
	await fs.mkdir(dirname(path));
	const tmp = `${path}${USAGE_FILES.tempMark}${process.pid}-${randomUUID()}`;
	try {
		await fs.writeFile(tmp, data);
		await renameWithRetry(tmp, path, (from, to) => fs.rename(from, to));
	} catch (error) {
		await fs.rm(tmp).catch(() => void 0);
		throw error;
	}
}
/**
* An exclusive-create lock file with a staleness limit. It serialises the read-merge-write of
* one file between DSH processes sharing one home; within one process the
* store already runs its saves one at a time.
*/
var UsageLock = class {
	constructor(fs, path, now, timing) {
		this.fs = fs;
		this.path = path;
		this.now = now;
		this.timing = timing;
	}
	/**
	* Take the lock, waiting up to `waitMs` for a held one (polling), and
	* taking over one that is stale. A taken-over live lock is the accepted
	* worst case (see `USAGE_LOCK_STALE_MS`).
	* @returns the release function, or `undefined` when the lock stayed held.
	*/
	async acquire(waitMs = 0) {
		for (let waited = 0;; waited += this.timing.pollMs) {
			const token = randomUUID();
			if (await this.tryCreate(token)) return () => this.release(token);
			const held = await this.read();
			if (Math.abs(await this.age(held)) > this.timing.staleMs && await this.unchanged(held)) {
				await this.fs.rm(this.path);
				if (await this.tryCreate(token)) return () => this.release(token);
			}
			if (waited >= waitMs) return void 0;
			await sleep$1(this.timing.pollMs);
		}
	}
	async tryCreate(token) {
		const record$1 = {
			pid: process.pid,
			at: this.now(),
			token
		};
		await this.fs.mkdir(dirname(this.path));
		try {
			await this.fs.writeFile(this.path, JSON.stringify(record$1), { exclusive: true });
			return true;
		} catch (error) {
			if (errorCode(error) === "EEXIST") return false;
			throw error;
		}
	}
	/**
	* Whether the lock file still holds `judged`, the record found stale.
	* Two waiters can judge one dead lock stale together; this check stops
	* the second from removing the fresh lock the first has just created. It
	* narrows that race to the instant between this read and the `rm`, and
	* does not close it: a file system with no compare-and-delete can't.
	* The rest is the takeover worst case of `USAGE_LOCK_STALE_MS`.
	*/
	async unchanged(judged) {
		return (await this.read())?.token === judged?.token;
	}
	/** The held lock's age; a lock written only partly (a crash) is dated by its file time. A vanished lock is age 0: re-try. */
	async age(record$1) {
		if (record$1 !== void 0) return this.now() - record$1.at;
		try {
			return this.now() - (await this.fs.stat(this.path)).mtimeMs;
		} catch (error) {
			if (errorCode(error) === "ENOENT") return 0;
			throw error;
		}
	}
	async read() {
		try {
			const text = await readOptional(this.fs, this.path);
			const value = text === void 0 ? void 0 : parseJsonText(text);
			return isLockRecord(value) ? value : void 0;
		} catch {
			return;
		}
	}
	/** Remove the lock only if it is still ours: a process that took it over as stale keeps its own. */
	async release(token) {
		if ((await this.read())?.token === token) await this.fs.rm(this.path);
	}
};
/**
* The lock `<dir>/<name>.lock`. Every writer of one provider's files (the
* window store, the pre-tracking writer, a clear's purge) takes the same
* lock, so a clear and a write never interleave.
*/
function usageLock(fs, dir, name$1, now, staleMs) {
	return new UsageLock(fs, join(dir, `${name$1}${USAGE_FILES.lockSuffix}`), now, {
		staleMs,
		pollMs: USAGE_LOCK_POLL_MS
	});
}
/** How long a waiting caller waits for a held lock: long enough for a lock held from the start to turn stale. */
function usageLockWaitMs(staleMs) {
	return staleMs + USAGE_LOCK_POLL_MS;
}
/**
* `<dir>/meta.json`, or `undefined` when it does not exist.
* @throws when it exists but is not a valid meta file.
*/
async function readUsageMeta(fs, dir) {
	const text = await readOptional(fs, join(dir, USAGE_FILES.meta));
	if (text === void 0) return void 0;
	const meta = parseMeta(parseJsonText(text));
	if (meta === void 0) throw new Error(`${USAGE_FILES.meta} is not a valid usage meta file`);
	return meta;
}
function isLockRecord(value) {
	if (value === null || typeof value !== "object") return false;
	const record$1 = value;
	return typeof record$1.pid === "number" && typeof record$1.at === "number" && Number.isFinite(record$1.at) && typeof record$1.token === "string";
}
/**
* Resolve after `ms`. The timer keeps the process alive: the lock waits
* are bounded, and at shutdown an unref'd wait would let Node exit
* mid-wait with the pending sums neither written nor reported.
* @returns the wait, and `cancel`, which resolves it at once and clears the timer.
*/
function sleep$1(ms) {
	let timer;
	let done = () => void 0;
	const wait$1 = new Promise((resolve) => {
		done = resolve;
		timer = setTimeout(resolve, ms);
	});
	return Object.assign(wait$1, { cancel: () => {
		clearTimeout(timer);
		done();
	} });
}

//#endregion
//#region src/providers/replay.ts
const REPLAY_KIND$1 = "subscriptions-account-replay";
/**
* Bind opaque provider replay to the concrete account/model behind a public route alias.
*
* This is the one path the pool member, independent-entry and direct-fallback
* routes all reach, so it is also where a finished request is reported to
* `onRequestEnd`. The report runs in `finally`, so it
* covers a stream that ends normally, throws, or is closed early: the pool
* closes a member with `return()` after a failed-before-output attempt that
* may already have yielded usage, and DSH counts such attempts too. Only the
* last usage chunk counts, and a stream without one reports nothing.
*/
async function* streamAccountWithReplay(adapter, options, account, model = options.model, onRequestEnd) {
	const key = createHash("sha256").update(JSON.stringify([
		options.provider,
		account,
		model
	])).digest("hex");
	const messages = options.messages.map((message) => {
		if (message.role !== "assistant" || message.source?.replayState === void 0) return message;
		const source = message.source;
		if (source.replayState === null || typeof source.replayState !== "object" || !("response" in source.replayState)) return message;
		const replay = source.replayState;
		const response = replay.response;
		if (response !== null && typeof response === "object" && "kind" in response && response.kind === REPLAY_KIND$1) {
			if ("version" in response && response.version === 1 && "key" in response && response.key === key && "state" in response) return {
				...message,
				source: {
					...source,
					provider: options.provider,
					model,
					replayState: {
						...replay,
						response: response.state
					}
				}
			};
			const { replayState: _discarded$1,...withoutReplay$1 } = source;
			return {
				...message,
				source: withoutReplay$1
			};
		}
		if (source.provider === options.provider && source.model === model) return message;
		const { replayState: _discarded,...withoutReplay } = source;
		return {
			...message,
			source: withoutReplay
		};
	});
	let usage;
	try {
		for await (const chunk of adapter.streamAccount({
			...options,
			model,
			messages
		}, account)) {
			if (chunk.type === "usage") usage = chunk;
			if (chunk.type === "finish" && chunk.replayState !== void 0) yield {
				...chunk,
				replayState: {
					...chunk.replayState,
					response: {
						kind: REPLAY_KIND$1,
						version: 1,
						key,
						state: chunk.replayState.response
					}
				}
			};
			else yield chunk;
		}
	} finally {
		if (usage !== void 0 && onRequestEnd !== void 0) try {
			onRequestEnd({
				provider: options.provider,
				account,
				model,
				chunk: usage,
				finishedAt: Date.now()
			});
		} catch {}
	}
}

//#endregion
//#region src/providers/account-preferences.ts
/** Reserved namespace, recognized even when malformed or no longer enabled. */
const ACCOUNT_MODEL_PREFIX = "~account:";
const POOL_MODEL_PREFIX = "~pool:";
function accountModelId(account, model) {
	return `${ACCOUNT_MODEL_PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(model)}`;
}
function poolModelId(model) {
	return `${POOL_MODEL_PREFIX}${encodeURIComponent(model)}`;
}
function parseAccountModelId(id) {
	if (!id.startsWith(ACCOUNT_MODEL_PREFIX)) return void 0;
	const parts = id.slice(9).split(":");
	try {
		if (parts.length !== 2) throw new Error();
		const account = decodeURIComponent(parts[0]);
		const model = decodeURIComponent(parts[1]);
		if (!account || !model || accountModelId(account, model) !== id) throw new Error();
		return {
			account,
			model
		};
	} catch {
		throw new LlmError("Invalid independent account model id", "NO_ADAPTER");
	}
}
function parsePoolModelId(id) {
	if (!id.startsWith(POOL_MODEL_PREFIX)) return void 0;
	const raw = id.slice(POOL_MODEL_PREFIX.length);
	try {
		if (!raw || raw.includes(":")) throw new Error();
		const model = decodeURIComponent(raw);
		if (!model || model.startsWith(ACCOUNT_MODEL_PREFIX) || model.startsWith(POOL_MODEL_PREFIX) || poolModelId(model) !== id) throw new Error();
		return model;
	} catch {
		throw new LlmError("Invalid pool model id", "NO_ADAPTER");
	}
}
function tryParsePoolModelId(id) {
	try {
		return parsePoolModelId(id);
	} catch {
		return void 0;
	}
}
function accountAllowsPool(preferences, model) {
	return preferences?.poolEnabled !== false && (preferences?.poolModels?.includes(model) ?? true);
}
function accountAllowsIndependent(preferences, accountCount) {
	return preferences?.independentEntry ?? accountCount > 1;
}
/** Keeps the registered route separate from raw adapters and pool member seams. */
var AccountPreferencesAdapter = class extends LlmAdapter {
	constructor(options) {
		super();
		this.options = options;
	}
	providerInfo(provider) {
		const info = this.options.adapter.providerInfo(provider);
		const name = this.options.settings.get(this.options.provider).displayName ?? info.name;
		return {
			...info,
			name: this.options.poolEnabled ? `账号池 · ${name}` : name
		};
	}
	providerRetryPolicy(provider) {
		return this.options.adapter.providerRetryPolicy(provider);
	}
	preference(account) {
		const accounts = this.options.settings.get(this.options.provider).accounts;
		return accounts && Object.hasOwn(accounts, account) ? accounts[account] : void 0;
	}
	async models(account, signal) {
		const models = await withAbortSignal(() => withTimeout((signal$1) => this.options.adapter.listOwnModels(this.options.provider, account, signal$1, true), this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS), signal);
		if (models !== void 0) return models;
		return await withAbortSignal(async () => this.options.adapter.lastKnownOwnModels?.(this.options.provider, account), signal) ?? [];
	}
	async requireAccount(account, model, independent, signal) {
		const accounts = await withAbortSignal(this.options.accounts, signal);
		const preferences = this.preference(account);
		if (!accounts.some((entry) => entry.key === account) || (independent ? preferences?.independentEntry === false : !accountAllowsPool(preferences, model))) throw new LlmError(`Account route unavailable: ${this.options.provider}/${account}/${model}`, "NO_ADAPTER");
		if (!(await this.models(account, signal)).some((entry) => entry.id === model) || (independent ? this.preference(account)?.independentEntry === false : !accountAllowsPool(this.preference(account), model))) throw new LlmError(`Account route unavailable: ${this.options.provider}/${account}/${model}`, "NO_ADAPTER");
	}
	async fallback(model, signal) {
		for (const { key } of await withAbortSignal(this.options.accounts, signal)) try {
			await this.requireAccount(key, model, false, signal);
			return key;
		} catch {
			signal?.throwIfAborted();
		}
		throw new LlmError(`No eligible account for ${this.options.provider}/${model}`, "NO_ADAPTER");
	}
	/** Pool-only facade: explicit families/tiers must obey the same policy as auto pools. */
	poolMember() {
		const raw = this.options.adapter;
		const keyFor = async (account, model, signal) => {
			if (model.startsWith(ACCOUNT_MODEL_PREFIX) || model.startsWith(POOL_MODEL_PREFIX)) throw new LlmError("Independent entries cannot be pool members", "NO_ADAPTER");
			const key = account ?? (await withAbortSignal(this.options.accounts, signal))[0]?.key;
			if (!key) throw new LlmError("No account available", "NO_ADAPTER");
			await this.requireAccount(key, model, false, signal);
			return key;
		};
		return new Proxy(raw, { get: (target, property) => {
			if (property === "streamAccount") return async function* (options, account) {
				let key;
				try {
					key = await keyFor(account, options.model, options.signal);
				} catch (cause) {
					options.signal?.throwIfAborted();
					throw new LlmError("Pool member unavailable under account preferences", "TRANSPORT", { cause });
				}
				yield* raw.streamAccount(options, key);
			};
			if (property === "resolveOwnModel") return async (provider, model, account) => raw.resolveOwnModel(provider, model, await keyFor(account, model));
			const value = Reflect.get(target, property);
			return typeof value === "function" ? value.bind(target) : value;
		} });
	}
	async listModels(provider) {
		const result = /* @__PURE__ */ new Map();
		const catalogs = await Promise.all((await this.options.accounts()).map(async (account) => ({
			...account,
			models: await this.models(account.key).catch(() => [])
		})));
		for (const { key, label, models } of catalogs) {
			const preferences = this.preference(key);
			for (const model of models) {
				if (model.id.startsWith(ACCOUNT_MODEL_PREFIX) || model.id.startsWith(POOL_MODEL_PREFIX)) continue;
				const visible = this.options.settings.visible(this.options.provider, model.id);
				if (visible && accountAllowsPool(preferences, model.id) && !result.has(model.id)) result.set(model.id, model);
				if (accountAllowsIndependent(preferences, catalogs.length) && visible) {
					const id = accountModelId(key, model.id);
					result.set(id, {
						...model,
						id,
						name: `${preferences?.alias || label} · ${this.options.settings.modelName(this.options.provider, model.id, model.name)}`
					});
				}
			}
		}
		const pool = this.options.pool();
		for (const model of await pool?.modelsForProvider(this.options.provider) ?? []) {
			if (model.id.startsWith(ACCOUNT_MODEL_PREFIX) || model.id.startsWith(POOL_MODEL_PREFIX) || !this.options.settings.visible(this.options.provider, model.id)) continue;
			try {
				await pool.resolveModel(provider, model.id);
				result.set(model.id, model);
			} catch {}
		}
		const priority = (model) => model.priority ?? Number.MAX_SAFE_INTEGER;
		return [...result.values()].map((model) => ({
			...model,
			name: this.options.settings.modelName(this.options.provider, model.id, model.name)
		})).sort((left, right) => priority(left) - priority(right));
	}
	async resolveModel(provider, id, signal) {
		return (await this.prepareCall(provider, id, signal)).model;
	}
	async prepareCall(provider, id, signal) {
		signal?.throwIfAborted();
		const poolTarget = parsePoolModelId(id);
		const pool = this.options.pool();
		if (poolTarget !== void 0) {
			const poolTitle = this.options.poolLabel ?? "账号池";
			if (pool !== void 0 && await withAbortSignal(() => pool.owns(this.options.provider, poolTarget), signal)) {
				const prepared = await pool.prepareCall(provider, poolTarget, signal);
				return {
					model: {
						...prepared.model,
						id,
						name: `${poolTitle} · ${this.options.settings.modelName(this.options.provider, poolTarget, prepared.model.name)}`
					},
					stream: (options) => prepared.stream({
						...options,
						model: poolTarget
					})
				};
			}
			throw new LlmError(`Pool route unavailable: ${this.options.provider}/${poolTarget}`, "NO_ADAPTER");
		}
		const independent = parseAccountModelId(id);
		if (!independent && pool && await withAbortSignal(() => pool.owns(this.options.provider, id), signal)) {
			const prepared = await pool.prepareCall(provider, id, signal);
			return {
				...prepared,
				model: this.present(id, prepared.model)
			};
		}
		const account = independent?.account ?? await this.fallback(id, signal);
		const model = independent?.model ?? id;
		if (independent) await this.requireAccount(account, model, true, signal);
		const info = await withAbortSignal(() => this.options.adapter.resolveOwnModel(provider, model, account), signal);
		const label = independent ? (await withAbortSignal(this.options.accounts, signal)).find((entry) => entry.key === account)?.label ?? account : void 0;
		const owner = this;
		const named = this.present(model, info);
		return {
			model: independent ? {
				...named,
				id,
				name: `${this.preference(account)?.alias || label} · ${named.name}`
			} : named,
			async *stream(options) {
				await owner.requireAccount(account, model, independent !== void 0, options.signal);
				options.signal?.throwIfAborted();
				yield* streamAccountWithReplay(owner.options.adapter, options, account, model, owner.options.onRequestEnd);
			}
		};
	}
	/** Presentation only: routing still uses the original model id. */
	present(id, info) {
		return {
			...info,
			name: this.options.settings.modelName(this.options.provider, id, info.name)
		};
	}
	async *stream(options) {
		const poolTarget = parsePoolModelId(options.model);
		const pool = this.options.pool();
		if (poolTarget !== void 0) {
			if (pool && await withAbortSignal(() => pool.owns(this.options.provider, poolTarget), options.signal)) {
				yield* pool.stream({
					...options,
					model: poolTarget
				});
				return;
			}
			throw new LlmError(`Pool route unavailable: ${this.options.provider}/${poolTarget}`, "NO_ADAPTER");
		}
		const independent = parseAccountModelId(options.model);
		if (independent) {
			await this.requireAccount(independent.account, independent.model, true, options.signal);
			options.signal?.throwIfAborted();
			yield* streamAccountWithReplay(this.options.adapter, options, independent.account, independent.model, this.options.onRequestEnd);
			return;
		}
		if (pool && await withAbortSignal(() => pool.owns(this.options.provider, options.model), options.signal)) {
			yield* pool.stream(options);
			return;
		}
		const account = await this.fallback(options.model, options.signal);
		options.signal?.throwIfAborted();
		yield* streamAccountWithReplay(this.options.adapter, options, account, options.model, this.options.onRequestEnd);
	}
};

//#endregion
//#region src/usage/request-counts.ts
/** Copy only the token buckets reported by DSH. No message or request data is retained. */
function usageCounts(usage) {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens ?? 0,
		cacheWriteTokens: usage.cacheWriteTokens ?? 0,
		reasoningTokens: usage.reasoningTokens ?? 0
	};
}
function requestCounts(chunk) {
	return usageCounts(chunk.usage);
}
/** Keep the actual model id, not the account-prefixed or pool-prefixed picker alias. */
function servedModel(model) {
	try {
		return parseAccountModelId(model)?.model ?? tryParsePoolModelId(model) ?? model;
	} catch {
		return model;
	}
}

//#endregion
//#region src/usage/window-store.ts
var WindowStore = class {
	dir;
	ready;
	fs;
	now;
	warn;
	saveDelayMs;
	lockStaleMs;
	live;
	meta;
	/** Events that arrived before the files were loaded, applied in order once they are. */
	early = [];
	/** Providers with changes not yet saved. */
	dirty = /* @__PURE__ */ new Set();
	/** Per provider and entry id: the model sums this process has committed for the entry (its last saved view). */
	baselines = /* @__PURE__ */ new Map();
	/** Last committed local view of held sums, by account and series. */
	heldBaselines = /* @__PURE__ */ new Map();
	/** Unsaved held-sum promotions: heldKey(account, seriesKey) -> entryId that received the held counts. */
	heldPromotions = /* @__PURE__ */ new Map();
	/** Ids found both open and closed on disk at load (a crash between the two writes); removed from `open.json` at the next save. */
	staleOpen = /* @__PURE__ */ new Map();
	/** Set once loading finished, whether or not tracking is enabled. */
	loaded = false;
	/** Entries drained from the tracker after closing, until their closed line is committed. */
	closing = /* @__PURE__ */ new Map();
	/** Entry ids whose series was classified after they were saved, with the new kind. */
	reclassified = /* @__PURE__ */ new Map();
	saveTimer;
	advanceTimer;
	queue = Promise.resolve();
	disposing;
	constructor(options = {}) {
		this.dir = options.dir ?? dshHomePath(...USAGE_DIR_SEGMENTS);
		this.fs = options.fs ?? nodeUsageFileSystem;
		this.now = options.now ?? Date.now;
		this.warn = options.onWarn ?? (() => void 0);
		this.saveDelayMs = options.saveDelayMs ?? USAGE_SAVE_DELAY_MS;
		this.lockStaleMs = options.lockStaleMs ?? USAGE_LOCK_STALE_MS;
		const startedAt = this.now();
		this.ready = this.load(startedAt).catch((error) => {
			this.live = void 0;
			this.warn(`usage tracking disabled: ${errorMessage(error)}`);
		}).finally(() => {
			this.loaded = true;
			for (const run of this.early.splice(0)) run();
		});
		const interval = options.advanceIntervalMs ?? USAGE_ADVANCE_INTERVAL_MS;
		this.advanceTimer = setInterval(() => {
			this.advance();
		}, interval);
		this.advanceTimer.unref?.();
	}
	/** When per-account tracking started; undefined before {@link ready} or when tracking is disabled. */
	get trackingStartedAt() {
		return this.live === void 0 ? void 0 : this.meta?.trackingStartedAt;
	}
	/** The live in-memory tracker; undefined before {@link ready} or when tracking is disabled. */
	get tracker() {
		return this.live;
	}
	/**
	* This process's in-memory view of a provider's entries, for the reader
	* includes the tracker's open entries, with their unsaved counts, and the
	* closed ones not yet written to their year file. Copies; never I/O.
	*/
	entries(provider) {
		const closing = [...this.closing.get(provider)?.values() ?? []].map((entry) => structuredClone(entry));
		return [...this.live?.entries(provider) ?? [], ...closing];
	}
	/**
	* This process's counts not yet saved, per entry id: its in-memory sums
	* minus what it last committed. A reader adds them to the stored
	* copy of an id another process may also write, because the in-memory
	* entry is never refreshed with that process's commits.
	*/
	unsavedDeltas(provider) {
		const baseline = this.baselineOf(provider);
		return new Map(this.entries(provider).map((entry) => [entry.id, aggregateDelta(entry, baseline.get(entry.id)).models]));
	}
	/** Daily portion of unsavedDeltas; old window totals may have no date allocation. */
	unsavedDayDeltas(provider) {
		const baseline = this.baselineOf(provider);
		return new Map(this.entries(provider).map((entry) => [entry.id, aggregateDelta(entry, baseline.get(entry.id)).days ?? {}]));
	}
	/** The provider's clear cut-off as this process knows it; undefined when never cleared or tracking is off. */
	clearedAt(provider) {
		return this.live === void 0 ? void 0 : this.meta?.clearedAt[provider];
	}
	/** The snapshot hook: one completed usage fetch. */
	observe(provider, account, snapshot, observedAt) {
		if (!isTrackedProvider(provider)) return;
		this.event((tracker) => {
			if (this.changes(provider, () => {
				tracker.observe(provider, account, snapshot, observedAt);
			})) this.markDirty(provider);
		});
	}
	/** The request-end hook: synchronous, no I/O, never throws. */
	recordRequest(end) {
		try {
			const provider = end.provider;
			if (!isTrackedProvider(provider)) return;
			const counts = requestCounts(end.chunk);
			const model = servedModel(end.model);
			this.event((tracker) => {
				tracker.add(provider, end.account, model, end.finishedAt, counts);
				if (!emptyCounts(counts) && validCounts(counts)) this.markDirty(provider);
			});
		} catch (error) {
			this.warn(`usage tracking failed for a request: ${errorMessage(error)}`);
		}
	}
	/** The redemption hook: a credit redeemed through the plugin at `at`. */
	redeem(provider, account, at) {
		if (!isTrackedProvider(provider)) return;
		this.event((tracker) => {
			if (this.changes(provider, () => {
				tracker.redeem(provider, account, at);
			})) this.markDirty(provider);
		});
	}
	/** Save every provider with unsaved changes now, ignoring the delay; never rejects. */
	flush() {
		return this.enqueue(() => this.saveDirty(0));
	}
	/** Resolves when no save is running or queued. */
	async settled() {
		await this.ready;
		for (let queue = this.queue;; queue = this.queue) {
			await queue;
			if (queue === this.queue) return;
		}
	}
	/**
	* Clear one provider's stored usage: the `clearedAt` cut-off
	* is written first, then this process forgets the provider, then its
	* files are purged under its lock. Earlier failed purges of any provider
	* are retried too.
	* @throws when the cut-off cannot be written or the provider's purge fails;
	*   a written cut-off still holds for readers, and the purge is retried.
	*/
	clearProvider(provider) {
		if (!isTrackedProvider(provider)) return Promise.resolve();
		let failure$1;
		return this.enqueue(async () => {
			try {
				await this.clear(provider);
			} catch (error) {
				failure$1 = error;
			}
		}).then(() => {
			if (failure$1 !== void 0) throw failure$1;
		});
	}
	/**
	* Stop the timers and save what is pending without waiting for the delay
	* (within a bounded wait). A held lock is waited for up to the staleness limit; if
	* the sums still cannot be written, or a running save hangs that long,
	* they are dropped with a warning. Later events are ignored.
	*/
	dispose() {
		this.disposing ??= this.shutdown();
		return this.disposing;
	}
	async shutdown() {
		clearInterval(this.advanceTimer);
		this.cancelSaveTimer();
		await this.ready;
		if (this.live === void 0) return;
		let failed = [];
		const finished = await finishesWithin(this.enqueue(async () => {
			failed = await this.saveDirty(this.lockWaitMs());
		}), USAGE_SHUTDOWN_LOCK_WAITS * this.lockWaitMs());
		this.live = void 0;
		if (!finished) this.warn("usage save at shutdown timed out; unsaved usage counts were dropped");
		else if (failed.length > 0) this.warn(`usage counts for ${failed.join(", ")} could not be saved at shutdown and were dropped`);
	}
	/**
	* Run `apply` against the tracker now, or once loaded. An event is judged
	* when it arrives: one that arrived before dispose is applied even when
	* the load finishes after dispose was called (shutdown awaits `ready`,
	* which runs the queue before its final save); one that
	* arrives after dispose is ignored.
	*/
	event(apply$1) {
		if (this.disposing !== void 0) return;
		const run = () => {
			const tracker = this.live;
			if (tracker === void 0) return;
			try {
				apply$1(tracker);
			} catch (error) {
				this.warn(`usage window tracking failed: ${errorMessage(error)}`);
			}
		};
		if (!this.loaded) this.early.push(run);
		else run();
	}
	/** Timer-driven advance: windows whose reset passed with no traffic close. */
	advance() {
		this.event((tracker) => {
			for (const provider of this.changedProviders(() => {
				tracker.advance(this.now());
			})) this.markDirty(provider);
		});
	}
	/** Whether `work` changed what would be saved for `provider` (any provider when undefined). */
	changes(provider, work) {
		const changed = this.changedProviders(work);
		return provider === void 0 ? changed.length > 0 : changed.includes(provider);
	}
	/** The providers whose saved state `work` changed (the tracker's clock is not saved, so it does not count). */
	changedProviders(work) {
		const before = this.fingerprints();
		work();
		const after = this.fingerprints();
		return USAGE_TRACKED_PROVIDERS.filter((provider) => before.get(provider) !== after.get(provider));
	}
	fingerprints() {
		const state = this.live?.state();
		return new Map(USAGE_TRACKED_PROVIDERS.map((provider) => [provider, JSON.stringify([state?.accounts.filter((account) => account.provider === provider), state?.entries.filter((entry) => entry.provider === provider)])]));
	}
	/** the delay counts from the first unsaved change, so later changes do not re-arm it. */
	markDirty(provider) {
		this.dirty.add(provider);
		this.armSave();
	}
	armSave() {
		if (this.saveTimer !== void 0 || this.disposing !== void 0) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = void 0;
			this.flush();
		}, this.saveDelayMs);
		this.saveTimer.unref?.();
	}
	cancelSaveTimer() {
		clearTimeout(this.saveTimer);
		this.saveTimer = void 0;
	}
	/** Run `work` after every queued save or clear; its errors become warnings. */
	enqueue(work) {
		this.queue = this.queue.then(() => this.ready).then(work).then(() => void 0, (error) => {
			this.warn(`usage store failed: ${errorMessage(error)}`);
		});
		return this.queue;
	}
	/**
	* Save every dirty provider; one whose lock was held or whose write failed
	* stays dirty and is re-tried after the save delay.
	* @param lockWaitMs - how long to wait for a held lock (shutdown only).
	* @returns the providers that could not be saved.
	*/
	async saveDirty(lockWaitMs) {
		const tracker = this.live;
		if (tracker === void 0) return [];
		for (const provider of this.changedProviders(() => {
			tracker.advance(this.now());
		})) this.dirty.add(provider);
		this.collectClosed();
		const failed = [];
		for (const provider of [...this.dirty]) {
			this.dirty.delete(provider);
			if (await this.saveProvider(provider, lockWaitMs) !== "saved") {
				failed.push(provider);
				this.markDirty(provider);
			}
		}
		return failed;
	}
	baselineOf(provider) {
		return getOrCreate(this.baselines, provider, () => /* @__PURE__ */ new Map());
	}
	/** Move the tracker's closed entries into {@link closing}, so they are saved even if the tracker forgets them. */
	collectClosed() {
		for (const entry of this.live?.drainClosed() ?? []) this.closingOf(entry.provider).set(entry.id, entry);
	}
	closingOf(provider) {
		return getOrCreate(this.closing, provider, () => /* @__PURE__ */ new Map());
	}
	/** How long a waiting caller waits for a held lock: long enough for a lock held from the start to turn stale. */
	lockWaitMs() {
		return usageLockWaitMs(this.lockStaleMs);
	}
	lock(name$1) {
		return usageLock(this.fs, this.dir, name$1, this.now, this.lockStaleMs);
	}
	providerDir(provider) {
		return join(this.dir, provider);
	}
	openPath(provider) {
		return join(this.providerDir(provider), USAGE_FILES.open);
	}
	closedPath(provider, year) {
		return join(this.providerDir(provider), `${USAGE_FILES.closedPrefix}${year}${USAGE_FILES.closedSuffix}`);
	}
	async closedPaths(provider) {
		return (await this.fs.readdir(this.providerDir(provider))).filter((name$1) => name$1.startsWith(USAGE_FILES.closedPrefix) && name$1.endsWith(USAGE_FILES.closedSuffix)).map((name$1) => join(this.providerDir(provider), name$1));
	}
	async saveProvider(provider, lockWaitMs) {
		let release;
		try {
			release = await this.lock(provider).acquire(lockWaitMs);
			if (release === void 0) return "held";
			this.collectClosed();
			await this.adoptNewerClear(provider);
			await this.writeProvider(provider);
			return "saved";
		} catch (error) {
			this.warn(`usage save failed for ${provider}; the counts are kept and retried: ${errorMessage(error)}`);
			return "failed";
		} finally {
			await release?.().catch((error) => {
				this.warn(`usage lock release failed for ${provider}: ${errorMessage(error)}`);
			});
		}
	}
	/**
	* another process cleared `provider` since this one last looked.
	* Deltas of entries counted before the clear are dropped. Entries
	* counted from it on are committed, closed at this instant because this
	* process stops following them, and the provider is forgotten, so later
	* requests go to a Window 0 `cleared`.
	*/
	async adoptNewerClear(provider) {
		const clearedAt = (await this.readMeta())?.clearedAt[provider];
		const tracker = this.live;
		if (clearedAt === void 0 || tracker === void 0 || this.meta === void 0 || clearedAt <= (this.meta.clearedAt[provider] ?? Number.NEGATIVE_INFINITY)) return;
		this.meta.clearedAt[provider] = clearedAt;
		const at = this.now();
		const closing = this.closingOf(provider);
		for (const entry of [...tracker.entries(provider), ...closing.values()]) if (entry.countedFrom < clearedAt) closing.delete(entry.id);
		else if (entry.status === "open") closing.set(entry.id, closeAtDiscovery(entry, at));
		this.reclassified.delete(provider);
		this.heldBaselines.delete(provider);
		this.heldPromotions.delete(provider);
		tracker.clear(provider, clearedAt);
	}
	/** The read-merge-write of one provider, under its lock. */
	async writeProvider(provider) {
		const tracker = this.live;
		if (tracker === void 0) return;
		const state = tracker.state();
		const inMemory = state.entries.filter((entry) => entry.provider === provider);
		const closing = [...this.closingOf(provider).values()];
		const accounts = state.accounts.filter((account) => account.provider === provider);
		const cutoff = this.meta?.clearedAt[provider] ?? Number.NEGATIVE_INFINITY;
		const file = await this.readOpen(provider);
		const stored = new Map(file.entries.map((entry) => [entry.id, entry]));
		const mine = new Set([...inMemory, ...closing].map((entry) => entry.id));
		const baseline = this.baselineOf(provider);
		const stale = this.staleOpen.get(provider) ?? /* @__PURE__ */ new Set();
		const current$2 = stateUnderClear(file, cutoff);
		const otherAccounts = current$2.filter((account) => !accounts.some((own) => own.account === account.account));
		const held = mergeHeldAccounts(accounts, current$2, this.heldBaselines.get(provider), this.heldPromotions.get(provider), stored);
		const closedElsewhere = inMemory.length === 0 ? /* @__PURE__ */ new Set() : await this.closedIds(provider, inMemory);
		const vanished = new Set(inMemory.filter((entry) => !stored.has(entry.id) && baseline.has(entry.id)).map((entry) => entry.id));
		const open = /* @__PURE__ */ new Map();
		const closed = [];
		for (const entry of inMemory) {
			if (entry.countedFrom < cutoff) continue;
			const delta = mergeAggregates(aggregateDelta(entry, baseline.get(entry.id)), held.transfers.get(entry.id));
			if (closedElsewhere.has(entry.id)) closed.push({
				entry,
				delta,
				intoExisting: true
			});
			else if (vanished.has(entry.id)) open.set(entry.id, withSums(entry, entry, held.transfers.get(entry.id) ?? { models: {} }));
			else open.set(entry.id, withSums(entry, stored.get(entry.id), delta));
		}
		for (const entry of closing) if (entry.countedFrom >= cutoff) {
			const delta = mergeAggregates(aggregateDelta(entry, baseline.get(entry.id)), held.transfers.get(entry.id));
			closed.push({
				entry,
				delta
			});
		}
		for (const entry of file.entries) {
			if (mine.has(entry.id) || stale.has(entry.id) || entry.countedFrom < cutoff) continue;
			const share = baseline.get(entry.id);
			if (share !== void 0) {
				const left = aggregateDelta(entry, share);
				if (!zeroModels(left.models)) open.set(entry.id, {
					...entry,
					...left,
					models: pruneModels(left.models)
				});
			} else open.set(entry.id, withSums(entry, entry, held.transfers.get(entry.id) ?? { models: {} }));
		}
		const reclassified = this.reclassified.get(provider) ?? /* @__PURE__ */ new Map();
		await this.writeClosed(provider, closed, stored, reclassified);
		const next = {
			v: 1,
			...Number.isFinite(cutoff) ? { clearedAt: cutoff } : {},
			entries: [...open.values()].map((entry) => this.allowed(entry)).filter(isEntry),
			accounts: [...otherAccounts, ...held.accounts].map((account) => this.allowedAccount(provider, account)).filter(isAccount)
		};
		const text = `${JSON.stringify(next, null, 2)}\n`;
		if (text !== file.text) {
			await this.keepDroppedAside(provider, file);
			if (next.entries.length === 0 && next.accounts.length === 0) await this.fs.rm(this.openPath(provider));
			else await writeAtomic(this.fs, this.openPath(provider), text);
		}
		this.baselines.set(provider, new Map(inMemory.filter((entry) => entry.countedFrom >= cutoff).map((entry) => [entry.id, pickAggregate(entry)])));
		this.heldBaselines.set(provider, heldState(accounts));
		this.heldPromotions.delete(provider);
		for (const entry of closing) this.closingOf(provider).delete(entry.id);
		this.staleOpen.delete(provider);
		reclassified.clear();
	}
	/**
	* The closed lines are on disk, even if the `open.json` rewrite after them
	* fails: record that now, so a retry does not add the same delta to them
	* again. A closed entry leaves {@link closing}, and its open copy, still in
	* `open.json` until the rewrite succeeds, is stale (the closed copy wins,
	* so readers use the closed copy). An entry still open here but closed by another process
	* gets its baseline moved to what was just added.
	*/
	closedCommitted(provider, closed) {
		const baseline = this.baselineOf(provider);
		const stale = getOrCreate(this.staleOpen, provider, () => /* @__PURE__ */ new Set());
		for (const { entry, intoExisting } of closed) {
			if (intoExisting === true) {
				baseline.set(entry.id, pickAggregate(entry));
				continue;
			}
			this.closingOf(provider).delete(entry.id);
			baseline.delete(entry.id);
			stale.add(entry.id);
		}
	}
	/**
	* Write closed entries to their year files, before `open.json`,
	* and apply pending reclassifications to saved lines. A new id is
	* appended; an id already in its file gets the delta added to that line,
	* which is then the final copy (an append that crashed before the open
	* rewrite, or another process's close of a shared entry).
	*/
	async writeClosed(provider, closed, stored, reclassified) {
		const byPath = /* @__PURE__ */ new Map();
		for (const write of closed) {
			const path = this.closedPath(provider, closedYear(write.entry));
			byPath.set(path, [...byPath.get(path) ?? [], write]);
		}
		if (reclassified.size > 0) {
			for (const path of await this.closedPaths(provider)) if (!byPath.has(path)) byPath.set(path, []);
		}
		for (const [path, writes] of byPath) {
			const text = await readOptional(this.fs, path) ?? "";
			const lines = parseClosed(provider, text);
			const index = new Map(lines.flatMap((line, at) => line.entry === void 0 ? [] : [[line.entry.id, at]]));
			let rewrite = false;
			const appended = [];
			for (const line of lines) {
				const kind = line.entry === void 0 ? void 0 : reclassified.get(line.entry.id);
				if (line.entry === void 0 || kind === void 0 || line.entry.kind === kind) continue;
				line.entry = {
					...line.entry,
					kind
				};
				line.text = JSON.stringify(line.entry);
				rewrite = true;
			}
			for (const { entry, delta, intoExisting } of writes) {
				const at = index.get(entry.id);
				if (intoExisting === true) {
					const line = at === void 0 ? void 0 : lines[at].entry;
					if (line === void 0 || at === void 0) continue;
					const merged = withSums(line, line, delta);
					const final$1 = this.allowed({
						...merged,
						...mergeQuotaFields(merged, entry)
					});
					if (final$1 === void 0) continue;
					lines[at] = {
						text: JSON.stringify(final$1),
						entry: final$1
					};
					rewrite = true;
					continue;
				}
				const base = (at === void 0 ? void 0 : lines[at].entry) ?? stored.get(entry.id);
				const final = this.allowed(withSums({
					...entry,
					kind: reclassified.get(entry.id) ?? entry.kind
				}, base, delta));
				if (final === void 0) continue;
				if (at === void 0) {
					appended.push(JSON.stringify(final));
					index.set(entry.id, lines.length);
					lines.push({
						text: JSON.stringify(final),
						entry: final
					});
				} else {
					lines[at] = {
						text: JSON.stringify(final),
						entry: final
					};
					rewrite = true;
				}
			}
			if (rewrite) await writeAtomic(this.fs, path, lines.map((line) => `${line.text}\n`).join(""));
			else if (appended.length > 0) {
				await this.fs.mkdir(this.providerDir(provider));
				const separator = text === "" || text.endsWith("\n") ? "" : "\n";
				await this.fs.appendFile(path, `${separator}${appended.map((line) => `${line}\n`).join("")}`);
			}
			this.closedCommitted(provider, writes);
		}
	}
	/** Ids of the valid lines in the provider's closed files: all of them, or the year files of `entries`. */
	async closedIds(provider, entries) {
		const ids = /* @__PURE__ */ new Set();
		const paths = entries === void 0 ? await this.closedPaths(provider) : [...new Set(entries.map((entry) => this.closedPath(provider, closedYear(entry))))];
		for (const path of paths) for (const line of await this.readClosed(provider, path)) if (line.entry !== void 0) ids.add(line.entry.id);
		return ids;
	}
	/** The allowlisted copy of an entry; an entry that fails validation is not written. */
	allowed(entry) {
		const clean = sanitizeEntry(entry.provider, entry);
		if (clean === void 0) this.warn(`usage entry ${entry.id} failed validation and was not saved`);
		return clean;
	}
	/** The allowlisted copy of an account state; an invalid account state is not written to `open.json`. */
	allowedAccount(provider, account) {
		const clean = sanitizeAccount(provider, account);
		if (clean === void 0) this.warn(`usage account state ${provider}/${account.account} failed validation and was not saved`);
		return clean;
	}
	readMeta() {
		return readUsageMeta(this.fs, this.dir);
	}
	/**
	* Read `open.json` with its exact text (so an unchanged save writes
	* nothing). A file that is not JSON or not an open file is moved aside
	* with a warning and read as empty, so one damaged file stops neither
	* counting nor saving.
	*/
	async readOpen(provider) {
		const path = this.openPath(provider);
		const text = await readOptional(this.fs, path);
		if (text === void 0) return {
			v: 1,
			entries: [],
			accounts: []
		};
		let parsed;
		try {
			parsed = parseOpenFile(provider, parseJsonText(text));
		} catch {
			parsed = void 0;
		}
		if (parsed === void 0) {
			const aside = `${path}${USAGE_FILES.corruptMark}${this.now()}`;
			try {
				await this.fs.rename(path, aside);
			} catch (error) {
				if (errorCode(error) !== "ENOENT") throw error;
			}
			this.warn(`usage file ${path} was unreadable and was moved to ${aside}`);
			return {
				v: 1,
				entries: [],
				accounts: []
			};
		}
		if (parsed.dropped > 0) this.warn(`usage file ${path}: ${parsed.dropped} invalid record(s) ignored`);
		return {
			...parsed.file,
			text,
			dropped: parsed.dropped
		};
	}
	/**
	* Before a save rewrites an `open.json` that had invalid records, keep its
	* original text aside: usage is kept until the user clears it, and
	* the rewrite would remove them for good. A clear removes the copy with
	* the rest; after the rewrite there is nothing left to copy, so
	* this happens once per damage.
	*/
	async keepDroppedAside(provider, file) {
		if ((file.dropped ?? 0) === 0 || file.text === void 0) return;
		const aside = `${this.openPath(provider)}${USAGE_FILES.corruptMark}${this.now()}`;
		await writeAtomic(this.fs, aside, file.text);
		this.warn(`usage file ${this.openPath(provider)}: the original with its invalid record(s) was copied to ${aside}`);
	}
	/** The lines of one closed file; a line that is not a valid entry is kept verbatim and skipped by readers. */
	async readClosed(provider, path) {
		return parseClosed(provider, await readOptional(this.fs, path) ?? "");
	}
	/** Load meta, purge what earlier clears left, and restore each provider's open entries and window state. */
	async load(startedAt) {
		const meta = await this.loadMeta(startedAt);
		const state = {
			v: 1,
			accounts: [],
			entries: []
		};
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (meta.clearedAt[provider] !== void 0) await this.purge(provider, meta.clearedAt[provider]).catch((error) => {
				this.warn(`usage history for ${provider} could not be fully removed after its clear; retried later: ${errorMessage(error)}`);
			});
			const restored = await this.restore(provider, startedAt, meta.clearedAt[provider] ?? Number.NEGATIVE_INFINITY);
			state.accounts.push(...restored.accounts);
			state.entries.push(...restored.entries);
		}
		this.live = new WindowTracker({
			trackingStartedAt: meta.trackingStartedAt,
			clearedAt: { ...meta.clearedAt },
			state,
			onWarn: this.warn,
			onClose: (entry) => {
				this.markDirty(entry.provider);
				this.flush();
			},
			onReclassify: (change) => {
				const map = this.reclassified.get(change.provider) ?? /* @__PURE__ */ new Map();
				for (const id of change.ids) map.set(id, change.kind);
				this.reclassified.set(change.provider, map);
				this.markDirty(change.provider);
			},
			onHeldPromote: (promotion) => {
				getOrCreate(this.heldPromotions, promotion.provider, () => /* @__PURE__ */ new Map()).set(heldKey(promotion.account, promotion.seriesKey), promotion.entryId);
			}
		});
		this.meta = meta;
		this.live.advance(this.now());
		for (const provider of USAGE_TRACKED_PROVIDERS) if ((this.staleOpen.get(provider)?.size ?? 0) > 0 || (this.closing.get(provider)?.size ?? 0) > 0) this.markDirty(provider);
	}
	/**
	* `meta.json`: read it, or create it on the first start. It is
	* written under the meta lock, so two processes starting at once agree on
	* one `trackingStartedAt`. An invalid file disables tracking (thrown) and
	* is never overwritten.
	*/
	async loadMeta(startedAt) {
		const release = await this.acquireMetaLock();
		try {
			const existing = await this.readMeta();
			if (existing !== void 0) return existing;
			const created = {
				v: 1,
				trackingStartedAt: startedAt,
				clearedAt: {}
			};
			await writeAtomic(this.fs, join(this.dir, USAGE_FILES.meta), `${JSON.stringify(created, null, 2)}\n`);
			return created;
		} finally {
			await release();
		}
	}
	/**
	* The meta lock, or a throw when it stays held past the wait: `meta.json`
	* written by two processes at once could disagree on `trackingStartedAt`
	* or lose a `clearedAt`, so neither the first start nor a clear goes on
	* without it.
	*/
	async acquireMetaLock() {
		const release = await this.lock(USAGE_FILES.metaLock).acquire(this.lockWaitMs());
		if (release === void 0) throw new Error(`the usage ${USAGE_FILES.meta} lock is held`);
		return release;
	}
	/**
	* One provider's open entries and window state from `open.json`.
	* - An entry already in a closed file (a crash between the append and the
	*   open rewrite) is taken from there: the stale open copy is not
	*   restored, and the series that referred to it continues without it.
	* - An open entry no restored series refers to was another process's
	*   (both write one file, and the last writer's window state wins). No
	*   process may follow it after a restart, so it is closed at `at`, like
	*   an entry this process stops following after a clear, and
	*   moved to its closed file at the next save. A process still running
	*   that holds it adds its later counts to that closed line.
	* - What a failed purge left of a clear at `cutoff` (entries counted
	*   before it, window state written before it) is not restored;
	*   the purge is retried at the next clear or startup.
	*/
	async restore(provider, at, cutoff) {
		const file = await this.readOpen(provider);
		const closedIds = await this.closedIds(provider);
		const stale = new Set(file.entries.filter((entry) => closedIds.has(entry.id)).map((entry) => entry.id));
		if (stale.size > 0) this.staleOpen.set(provider, stale);
		const entries = new Map(file.entries.filter((entry) => entry.status === "open" && !stale.has(entry.id) && entry.countedFrom >= cutoff).map((entry) => [entry.id, entry]));
		const accounts = stateUnderClear(file, cutoff);
		const referred = /* @__PURE__ */ new Set();
		for (const account of accounts) {
			if (account.pending !== void 0 && !refer(account.pending)) delete account.pending;
			for (const series of account.series) {
				if (series.open !== void 0 && !refer(series.open)) delete series.open;
				if (series.window0 !== void 0 && !refer(series.window0)) delete series.window0;
			}
		}
		const restored = [...entries.values()].filter((entry) => referred.has(entry.id));
		const orphans = [...entries.values()].filter((entry) => !referred.has(entry.id));
		for (const entry of orphans) this.closingOf(provider).set(entry.id, closeAtDiscovery(entry, at));
		this.baselines.set(provider, new Map([...restored, ...orphans].map((entry) => [entry.id, pickAggregate(entry)])));
		this.heldBaselines.set(provider, heldState(accounts));
		return {
			accounts,
			entries: restored
		};
		function refer(id) {
			if (!entries.has(id)) return false;
			referred.add(id);
			return true;
		}
	}
	/** Clear in this process: cut-off first, then forget, then purge (this provider's failure is thrown). */
	async clear(provider) {
		const at = this.now();
		const release = await this.acquireMetaLock();
		try {
			const meta = await this.readMeta() ?? this.meta;
			if (meta === void 0) throw new Error("usage tracking is not active");
			const prev = meta.clearedAt[provider];
			meta.clearedAt[provider] = prev === void 0 ? at : Math.max(prev + 1, at);
			await writeAtomic(this.fs, join(this.dir, USAGE_FILES.meta), `${JSON.stringify(meta, null, 2)}\n`);
			this.meta = {
				...meta,
				clearedAt: { ...meta.clearedAt }
			};
		} finally {
			await release();
		}
		const clearedAt = this.meta.clearedAt[provider] ?? at;
		this.forget(provider, clearedAt);
		for (const other of USAGE_TRACKED_PROVIDERS) {
			const cut = this.meta.clearedAt[other];
			if (other === provider || cut === void 0) continue;
			await this.purge(other, cut).catch((error) => {
				this.warn(`usage history for ${other} could not be fully removed after its clear; retried later: ${errorMessage(error)}`);
			});
		}
		await this.purge(provider, clearedAt);
	}
	/** Drop this process's memory of `provider` (entries, deltas, pending closes). */
	forget(provider, clearedAt) {
		const tracker = this.live;
		this.baselines.delete(provider);
		this.heldBaselines.delete(provider);
		this.heldPromotions.delete(provider);
		this.staleOpen.delete(provider);
		this.closing.delete(provider);
		this.reclassified.delete(provider);
		this.dirty.delete(provider);
		tracker?.clear(provider, clearedAt);
	}
	/**
	* Remove everything of `provider` counted before `clearedAt`, under its
	* lock: `pre-tracking.json` (never recomputed after a clear, C4), entries
	* of `open.json` and the closed files counted before it (a file left empty
	* is deleted), the window state in `open.json`, and the directory once
	* empty. Idempotent, so it is safe to re-run at every startup.
	*/
	async purge(provider, clearedAt) {
		const release = await this.lock(provider).acquire(this.lockWaitMs());
		if (release === void 0) throw new Error(`the ${provider} usage lock is held`);
		try {
			await this.fs.rm(join(this.providerDir(provider), USAGE_FILES.preTracking));
			const file = await this.readOpen(provider);
			const kept = file.entries.filter((entry) => entry.countedFrom >= clearedAt);
			const accounts = stateUnderClear(file, clearedAt);
			if (kept.length === 0 && accounts.length === 0) await this.fs.rm(this.openPath(provider));
			else if (kept.length < file.entries.length || accounts.length < file.accounts.length || (file.dropped ?? 0) > 0) {
				const next = {
					v: 1,
					clearedAt,
					entries: kept,
					accounts
				};
				await writeAtomic(this.fs, this.openPath(provider), `${JSON.stringify(next, null, 2)}\n`);
			}
			for (const path of await this.closedPaths(provider)) {
				const lines = await this.readClosed(provider, path);
				const survivors = lines.filter((line) => line.entry !== void 0 && line.entry.countedFrom >= clearedAt);
				if (survivors.length === lines.length) continue;
				if (survivors.length === 0) await this.fs.rm(path);
				else await writeAtomic(this.fs, path, survivors.map((line) => `${line.text}\n`).join(""));
			}
			for (const name$1 of await this.fs.readdir(this.providerDir(provider))) {
				const mark = name$1.indexOf(USAGE_FILES.corruptMark);
				if (mark >= 0 && Number(name$1.slice(mark + USAGE_FILES.corruptMark.length)) < clearedAt) await this.fs.rm(join(this.providerDir(provider), name$1));
			}
			if ((await this.fs.readdir(this.providerDir(provider))).length === 0) await this.removeEmptyDir(provider);
		} finally {
			await release();
		}
	}
	async removeEmptyDir(provider) {
		try {
			await this.fs.rm(this.providerDir(provider), { recursive: true });
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw error;
		}
	}
};
/**
* The non-blank lines of a closed file, each with its line number: parsed and
* allowlisted when it is a valid entry, kept verbatim with no
* `entry` otherwise.
*/
function parseClosed(provider, text) {
	return text.split("\n").flatMap((line, index) => {
		if (line.trim() === "") return [];
		try {
			const entry = sanitizeEntry(provider, parseJsonText(line));
			return [entry === void 0 ? {
				text: line,
				line: index + 1
			} : {
				text: line,
				entry,
				line: index + 1
			}];
		} catch {
			return [{
				text: line,
				line: index + 1
			}];
		}
	});
}
/**
* The window state of `file` if it was written under the clear `cutoff`
* excludes snapshots taken before that clear, which anchor windows to
* snapshots taken before it, which must not re-open after it.
*/
function stateUnderClear(file, cutoff) {
	return (file.clearedAt ?? Number.NEGATIVE_INFINITY) === cutoff ? file.accounts : [];
}
/** Reconcile latest & peak observed quota utilization across two copies of one entry. */
function mergeQuotaFields(a, b) {
	const peaks = [
		a.quotaPeakPercent,
		a.quotaUsedPercent,
		b?.quotaPeakPercent,
		b?.quotaUsedPercent
	].filter((v) => v !== void 0);
	const quotaPeakPercent = peaks.length === 0 ? void 0 : Math.max(...peaks);
	let quotaUsedPercent;
	let quotaObservedAt;
	const aObs = a.quotaObservedAt;
	const bObs = b?.quotaObservedAt;
	if (a.quotaUsedPercent !== void 0 && b?.quotaUsedPercent !== void 0) if (aObs !== void 0 && bObs !== void 0) if (bObs > aObs) {
		quotaUsedPercent = b.quotaUsedPercent;
		quotaObservedAt = bObs;
	} else {
		quotaUsedPercent = a.quotaUsedPercent;
		quotaObservedAt = aObs;
	}
	else if (bObs !== void 0) {
		quotaUsedPercent = b.quotaUsedPercent;
		quotaObservedAt = bObs;
	} else {
		quotaUsedPercent = a.quotaUsedPercent;
		quotaObservedAt = aObs;
	}
	else if (a.quotaUsedPercent !== void 0) {
		quotaUsedPercent = a.quotaUsedPercent;
		quotaObservedAt = aObs;
	} else if (b?.quotaUsedPercent !== void 0) {
		quotaUsedPercent = b.quotaUsedPercent;
		quotaObservedAt = bObs;
	}
	return {
		...quotaUsedPercent === void 0 ? {} : { quotaUsedPercent },
		...quotaPeakPercent === void 0 ? {} : { quotaPeakPercent },
		...quotaObservedAt === void 0 ? {} : { quotaObservedAt }
	};
}
/** `entry` (this process's view) with the stored copy's sums plus `delta`, reconciled quota %, and the later `lastAddedAt`. */
function withSums(entry, stored, delta) {
	const lastAddedAt = Math.max(entry.lastAddedAt ?? Number.NEGATIVE_INFINITY, stored?.lastAddedAt ?? Number.NEGATIVE_INFINITY);
	const { days: _localDays, quotaUsedPercent: _lu, quotaPeakPercent: _lp, quotaObservedAt: _lo,...base } = entry;
	const days = combineDays(stored?.days, delta.days);
	const quota = mergeQuotaFields(entry, stored);
	return {
		...base,
		models: combineModels(stored?.models ?? {}, delta.models),
		...Object.keys(days).length === 0 ? {} : { days },
		...Number.isFinite(lastAddedAt) ? { lastAddedAt } : {},
		...quota
	};
}
function pickAggregate(entry) {
	return {
		models: entry.models,
		...entry.days === void 0 ? {} : { days: entry.days }
	};
}
function aggregateDelta(entry, baseline) {
	return {
		models: combineModels(entry.models, baseline?.models ?? {}, -1),
		days: combineDays(entry.days, baseline?.days, -1)
	};
}
function heldKey(account, series) {
	return JSON.stringify([account, series]);
}
function heldState(accounts) {
	return new Map(accounts.flatMap((account) => account.series.flatMap((series) => series.held === void 0 ? [] : [[heldKey(account.account, series.key), structuredClone(series.held)]])));
}
function mergeAggregates(a, b) {
	if (b === void 0) return a;
	return {
		models: combineModels(a.models, b.models),
		days: combineDays(a.days, b.days)
	};
}
function clampNonNegativeModels(models) {
	const clamped = {};
	for (const [model, counts] of Object.entries(models)) {
		const next = Object.fromEntries(REQUIRED_BUCKETS.map((bucket) => [bucket, Math.max(0, counts[bucket])]));
		for (const bucket of SPLIT_BUCKETS) if (counts[bucket] !== void 0) next[bucket] = Math.max(0, counts[bucket]);
		if (!zeroModels({ next })) clamped[model] = next;
	}
	return clamped;
}
function clampNonNegativeDays(days) {
	if (days === void 0) return void 0;
	const clamped = {};
	for (const [day, models] of Object.entries(days)) {
		const sums = clampNonNegativeModels(models);
		if (!zeroModels(sums)) clamped[day] = sums;
	}
	return Object.keys(clamped).length === 0 ? void 0 : clamped;
}
/**
* A held sum is shared on disk, but each process holds its own snapshot of
* it. Merge just the unsaved model/day deltas. If a peer has already moved
* this held period into an open successor, route stale-process deltas to
* that successor and keep the disk series. Otherwise, when this process
* promoted its held sum into a tracked entry id, route the disk held
* adjustment to that exact entry (even if it already closed before flush),
* never into an unrelated newer open window.
*/
function mergeHeldAccounts(own, stored, baseline, promotions, entries) {
	const current$2 = new Map(stored.map((account) => [account.account, new Map(account.series.map((series) => [series.key, series]))]));
	const transfers = /* @__PURE__ */ new Map();
	const transfer = (id, sums) => transfers.set(id, mergeAggregates(transfers.get(id) ?? { models: {} }, sums));
	return {
		accounts: own.map((account) => ({
			...account,
			series: account.series.map((series) => {
				const key = heldKey(account.account, series.key);
				const disk = current$2.get(account.account)?.get(series.key);
				const other = disk?.held;
				const previous = baseline?.get(key);
				const local = series.held;
				const promotedId = promotions?.get(key);
				const diskOpen = disk?.open === void 0 ? void 0 : entries.get(disk.open);
				if (local !== void 0 && diskOpen !== void 0 && diskOpen.countedFrom >= (series.lastEnd ?? local.countedFrom)) {
					transfer(diskOpen.id, aggregateDelta(local, previous));
					return disk ?? series;
				}
				if (local === void 0 && promotedId !== void 0 && (other !== void 0 || previous !== void 0)) {
					transfer(promotedId, aggregateDelta(other ?? { models: {} }, previous));
					return series;
				}
				const delta = aggregateDelta(local ?? { models: {} }, previous);
				const models = clampNonNegativeModels(combineModels(other?.models ?? {}, delta.models));
				const days = clampNonNegativeDays(combineDays(other?.days, delta.days));
				const output = { ...series };
				if (local === void 0 && other === void 0 || zeroModels(models)) delete output.held;
				else output.held = {
					countedFrom: Math.min(local?.countedFrom ?? Infinity, other?.countedFrom ?? Infinity),
					lastAddedAt: Math.max(local?.lastAddedAt ?? -Infinity, other?.lastAddedAt ?? -Infinity),
					models,
					...days === void 0 ? {} : { days }
				};
				return output;
			})
		})),
		transfers
	};
}
/** an entry this process stops following at `at`; a Window 0 closes, a real entry ends early as detected. */
function closeAtDiscovery(entry, at) {
	return entry.window0 === void 0 ? {
		...entry,
		status: "ended-early",
		endedAt: at,
		endReason: "detected"
	} : {
		...entry,
		status: "closed",
		endedAt: at
	};
}
function getOrCreate(map, key, create) {
	let value = map.get(key);
	if (value === void 0) {
		value = create();
		map.set(key, value);
	}
	return value;
}
function isEntry(entry) {
	return entry !== void 0;
}
function isAccount(account) {
	return account !== void 0;
}
/** Whether `work` settles within `ms`; the bound's timer is cleared as soon as it does. */
async function finishesWithin(work, ms) {
	const bound = sleep$1(ms);
	try {
		return await Promise.race([work.then(() => true, () => true), bound.then(() => false)]);
	} finally {
		bound.cancel();
	}
}

//#endregion
//#region src/usage/window-view.ts
/** Marker ids, in display order. There is no "estimated" marker and no rolling period. */
const VIEW_MARKERS = [
	"window0-tracking-start",
	"window0-cleared",
	"window0-pending",
	"since-first-observed",
	"since-tracking",
	"since-cleared",
	"ended-early",
	"ended-early-later-usage",
	"reset-not-reported",
	"boundaries-unknown"
];
/** Every view kind, in selector order; a pending Window 0 is listed last ("Not observed yet"). */
const VIEW_KINDS = [
	"5h",
	"weekly",
	"monthly",
	"pending"
];
const WINDOW0_MARKER = {
	"tracking-start": "window0-tracking-start",
	cleared: "window0-cleared",
	pending: "window0-pending"
};
function optionKey(option) {
	return `${option.kind}\u0000${option.scope ?? ""}`;
}
function sameOption(entry, option) {
	return entry.kind === option.kind && entry.scope === option.scope;
}
function isWindow0(entry) {
	return entry.window0 !== void 0 || entry.kind === "pending";
}
/**
* This account's entries a reader may show: none counted before the clear
*, and one copy per id, the closed copy winning over a stale open one
* left by a crash between the two writes (STORE-DEDUP).
*/
function visibleEntries(input) {
	const byId = /* @__PURE__ */ new Map();
	for (const entry of input.entries) {
		if (entry.account !== input.account || entry.provider !== input.provider) continue;
		if (input.clearedAt !== void 0 && entry.countedFrom < input.clearedAt) continue;
		const kept = byId.get(entry.id);
		if (kept === void 0 || kept.status === "open" && entry.status !== "open") byId.set(entry.id, entry);
	}
	return [...byId.values()].filter((entry) => entry.kind !== "unclassified");
}
function kindOptions(entries, observed) {
	const options = /* @__PURE__ */ new Map();
	for (const { kind, scope } of [...entries, ...observed]) {
		if (kind === "unclassified") continue;
		const option = scope === void 0 ? { kind } : {
			kind,
			scope
		};
		options.set(optionKey(option), option);
	}
	return [...options.values()].sort((a, b) => VIEW_KINDS.indexOf(a.kind) - VIEW_KINDS.indexOf(b.kind) || Number(a.scope !== void 0) - Number(b.scope !== void 0) || (a.scope ?? "").localeCompare(b.scope ?? ""));
}
function groupOf(entry) {
	return {
		entries: [entry],
		window0: isWindow0(entry),
		countedFrom: entry.countedFrom,
		...entry.startsAt === void 0 ? {} : { startsAt: entry.startsAt },
		...entry.resetsAt === void 0 ? {} : { resetsAt: entry.resetsAt },
		...entry.endedAt === void 0 ? {} : { endedAt: entry.endedAt },
		...resetRangeOf(entry),
		status: entry.status
	};
}
function resetRangeOf(entry) {
	if (entry.resetRange !== void 0) return { range: [...entry.resetRange] };
	return entry.resetsAt === void 0 ? {} : { range: [entry.resetsAt, entry.resetsAt] };
}
function minDefined(a, b) {
	return a === void 0 ? b : b === void 0 ? a : Math.min(a, b);
}
function maxDefined(a, b) {
	return a === void 0 ? b : b === void 0 ? a : Math.max(a, b);
}
/** C2 merge on read: earliest start and `countedFrom`, latest reset and end, open wins. */
function merge(a, b) {
	const startsAt = minDefined(a.startsAt, b.startsAt);
	const resetsAt = maxDefined(a.resetsAt, b.resetsAt);
	const endedAt = maxDefined(a.endedAt, b.endedAt);
	const range = a.range === void 0 || b.range === void 0 ? a.range ?? b.range : [Math.min(a.range[0], b.range[0]), Math.max(a.range[1], b.range[1])];
	const status = a.status === "open" || b.status === "open" ? "open" : a.status === "ended-early" || b.status === "ended-early" ? "ended-early" : "closed";
	const window0 = a.window0 && b.window0;
	return {
		entries: [...a.entries, ...b.entries],
		window0,
		countedFrom: Math.min(a.countedFrom, b.countedFrom),
		...startsAt === void 0 ? {} : { startsAt },
		...resetsAt === void 0 ? {} : { resetsAt },
		...endedAt === void 0 || window0 && status === "open" ? {} : { endedAt },
		...range === void 0 ? {} : { range },
		status
	};
}
/** Real windows merge when their reset ranges are within the tolerance, inclusive; one with no reset never merges. */
const REAL_MERGE = {
	interval: (group) => group.range,
	touches: (gap) => gap <= RESET_MATCH_TOLERANCE_MS
};
/** Window 0 entries merge when `[countedFrom, endedAt)` overlap; an open one has no end. */
const WINDOW0_MERGE = {
	interval: (group) => [group.countedFrom, group.status === "open" ? Number.POSITIVE_INFINITY : group.endedAt ?? Number.POSITIVE_INFINITY],
	touches: (gap) => gap < 0
};
/**
* Merge overlapping intervals transitively in one sweep over the groups
* sorted by interval start: O(n log n), so years of stored windows stay
* cheap to present on every read.
*/
function mergeAll(groups, rule) {
	const result = [];
	const sweep = groups.filter((group) => rule.interval(group) !== void 0).sort((a, b) => rule.interval(a)[0] - rule.interval(b)[0]);
	let current$2;
	let currentEnd = Number.NEGATIVE_INFINITY;
	for (const group of sweep) {
		const [start, end] = rule.interval(group);
		if (current$2 !== void 0 && rule.touches(start - currentEnd)) {
			current$2 = merge(current$2, group);
			currentEnd = Math.max(currentEnd, end);
			continue;
		}
		if (current$2 !== void 0) result.push(current$2);
		current$2 = group;
		currentEnd = end;
	}
	if (current$2 !== void 0) result.push(current$2);
	return [...result, ...groups.filter((group) => rule.interval(group) === void 0)];
}
function endOf(group) {
	return group.endedAt ?? group.resetsAt;
}
/**
* Windows that start counting at the same instant are presented as one
*. A window is
* addressed by an instant, so two windows sharing `countedFrom` could
* not both be reached and Previous would loop. The groups are sorted by
* `countedFrom`, so equal starts are adjacent.
*/
function mergeSameStart(sorted) {
	const result = [];
	for (const group of sorted) {
		const last = result.at(-1);
		if (last !== void 0 && last.countedFrom === group.countedFrom) result[result.length - 1] = merge(last, group);
		else result.push(group);
	}
	return result;
}
/** The windows of one kind and scope, oldest first. */
function windowsOf(entries, option) {
	const groups = entries.filter((entry) => sameOption(entry, option)).map(groupOf);
	return mergeSameStart([...mergeAll(groups.filter((group) => group.window0), WINDOW0_MERGE), ...mergeAll(groups.filter((group) => !group.window0), REAL_MERGE)].sort((a, b) => a.countedFrom - b.countedFrom || (endOf(a) ?? Number.POSITIVE_INFINITY) - (endOf(b) ?? Number.POSITIVE_INFINITY)));
}
/** `[countedFrom, end)`; a zero-length window still answers for its own instant, so it stays reachable. */
function contains(group, at) {
	const end = endOf(group) ?? Number.POSITIVE_INFINITY;
	return group.countedFrom <= at && (at < end || at === group.countedFrom && end === group.countedFrom);
}
function markersOf(group, index, groups, input, observed) {
	const markers = /* @__PURE__ */ new Set();
	const [first] = group.entries;
	if (group.window0) markers.add(WINDOW0_MARKER[first.window0 === "cleared" ? "cleared" : first.kind === "pending" ? "pending" : "tracking-start"]);
	else {
		if (groups.findIndex((candidate) => !candidate.window0) === index && groups.some((candidate) => candidate.window0)) markers.add("since-first-observed");
		const startedEarlier = group.startsAt !== void 0 && group.startsAt < group.countedFrom;
		if (startedEarlier && group.countedFrom === input.trackingStartedAt) markers.add("since-tracking");
		if (startedEarlier && group.countedFrom === input.clearedAt) markers.add("since-cleared");
		if (group.resetsAt === void 0) markers.add("boundaries-unknown");
	}
	if (group.status === "ended-early") {
		markers.add("ended-early");
		if (group.entries.some((entry) => entry.endReason === "detected")) markers.add("ended-early-later-usage");
	}
	if (index === groups.length - 1 && observed?.resetReported === false) markers.add("reset-not-reported");
	return VIEW_MARKERS.filter((marker) => markers.has(marker));
}
function mergedQuota(entries) {
	let peak;
	let latestPct;
	let latestObs = Number.NEGATIVE_INFINITY;
	for (const entry of entries) {
		if (entry.quotaPeakPercent !== void 0) peak = peak === void 0 ? entry.quotaPeakPercent : Math.max(peak, entry.quotaPeakPercent);
		if (entry.quotaUsedPercent !== void 0) {
			peak = peak === void 0 ? entry.quotaUsedPercent : Math.max(peak, entry.quotaUsedPercent);
			const obs = entry.quotaObservedAt ?? entry.lastAddedAt ?? entry.countedFrom;
			if (latestPct === void 0 || obs >= latestObs) {
				latestPct = entry.quotaUsedPercent;
				latestObs = obs;
			}
		}
	}
	return {
		...latestPct === void 0 ? {} : { quotaUsedPercent: latestPct },
		...peak === void 0 ? {} : { quotaPeakPercent: peak }
	};
}
function presentWindow(group, index, groups, option, input) {
	const current$2 = index === groups.length - 1;
	const end = endOf(group);
	const models = group.entries.reduce((sum, entry) => combineModels(sum, entry.models), {});
	const quota = mergedQuota(group.entries);
	return {
		...option,
		window0: group.window0,
		...group.window0 || group.startsAt === void 0 ? {} : { startsAt: group.startsAt },
		countedFrom: group.countedFrom,
		...end === void 0 ? {} : { end },
		...group.resetsAt === void 0 ? {} : { resetsAt: group.resetsAt },
		status: group.status,
		current: current$2,
		oldest: index === 0,
		...quota,
		markers: markersOf(group, index, groups, input, input.observed.find((window) => sameOption(window, option))),
		models,
		days: group.entries.reduce((sum, entry) => combineDays(sum, entry.days), {}),
		entryIds: group.entries.map((entry) => entry.id)
	};
}
function providerTotal(input) {
	const status = input.preTracking;
	if (status.state !== "stored") return { state: status.state };
	return {
		state: "stored",
		models: status.total.models
	};
}
function emptyState(input) {
	if (input.clearedAt !== void 0) return "cleared";
	if (input.observed.length > 0 && input.observed.every((window) => window.kind === "unclassified")) return "not-observed";
	return "no-usage";
}
/**
* Build the view of one account for one query: the kinds it can
* show, the selected window with markers and token totals, and the navigation
* facts. Without a query it is the default view: the current window of the
* first kind that has one.
*/
function buildUsageView(input, query = {}) {
	const entries = visibleEntries(input);
	const kinds = kindOptions(entries, input.observed);
	const byOption = new Map(kinds.map((option) => [optionKey(option), windowsOf(entries, option)]));
	const pendingTransition = query.kind === "pending" && query.scope === void 0 && !kinds.some((option) => option.kind === "pending");
	const newlyReported = pendingTransition ? kinds.find((option) => input.observed.some((window) => sameOption(window, option))) : void 0;
	const selected = query.kind !== void 0 && !pendingTransition ? {
		kind: query.kind,
		...query.scope === void 0 ? {} : { scope: query.scope }
	} : newlyReported ?? kinds.find((option) => (byOption.get(optionKey(option))?.length ?? 0) > 0) ?? kinds[0];
	const groups = selected === void 0 ? [] : byOption.get(optionKey(selected)) ?? [];
	const index = query.at === void 0 || pendingTransition ? groups.length - 1 : groups.findLastIndex((group$1) => contains(group$1, query.at));
	const group = index < 0 ? void 0 : groups[index];
	const empty = [...byOption.values()].some((windows) => windows.length > 0) ? void 0 : emptyState(input);
	return {
		provider: input.provider,
		account: input.account,
		kinds,
		...selected === void 0 ? {} : { selected },
		...group === void 0 ? {} : { window: presentWindow(group, index, groups, selected, input) },
		...group === void 0 || index === 0 ? {} : { previousAt: groups[index - 1].countedFrom },
		...group === void 0 || index === groups.length - 1 ? {} : { nextAt: groups[index + 1].countedFrom },
		...empty === void 0 ? {} : { empty },
		...input.clearedAt === void 0 ? {} : { clearedAt: input.clearedAt },
		trackingStartedAt: input.trackingStartedAt,
		providerTotal: providerTotal(input)
	};
}
/**
* Every merged window (current and historical) for every reported or stored
* (kind, scope) of one account. Reuses {@link windowsOf} and {@link presentWindow}
* so each returned cycle has exact deduped totals, markers, and quota %.
*/
function allWindowsOf(input) {
	const entries = visibleEntries(input);
	const kinds = kindOptions(entries, input.observed);
	const result = [];
	for (const option of kinds) {
		const groups = windowsOf(entries, option);
		for (let i = 0; i < groups.length; i++) result.push(presentWindow(groups[i], i, groups, option, input));
	}
	return result;
}

//#endregion
//#region src/usage/service.ts
/** Compute clear-confirmation summary from already-loaded entries without spread stack limits. */
function summarizeStored(all, total, clearedAt) {
	const cutoff = clearedAt ?? Number.NEGATIVE_INFINITY;
	const accounts = /* @__PURE__ */ new Set();
	let from = Number.POSITIVE_INFINITY;
	let to = Number.NEGATIVE_INFINITY;
	let count = 0;
	for (const entry of all) {
		if (entry.countedFrom < cutoff) continue;
		count++;
		accounts.add(entry.account);
		if (entry.countedFrom < from) from = entry.countedFrom;
		const end = entry.endedAt ?? entry.resetsAt ?? entry.lastAddedAt ?? entry.countedFrom;
		if (end > to) to = end;
	}
	return {
		accounts: accounts.size,
		...count === 0 ? {} : {
			from,
			to
		},
		earlierHistory: total.state === "stored" && Object.keys(total.total.models).length > 0
	};
}
/** Usage tracking is off in this process, or the service was disposed. */
var UsageUnavailable = class extends Error {
	code = "USAGE_UNAVAILABLE";
};
/** Stands in for an error with no plain code. */
const NO_ERROR_CODE = "no error code";
const SERVICE_ERRORS = {
	disposed: "the usage service was disposed",
	inactive: "usage tracking is not active",
	openInvalid: (path) => `${path}: not a valid open-entries file; its entries were skipped`,
	openDropped: (path, count) => `${path}: ${count} invalid record(s) skipped`,
	closedLine: (path, line) => `${path} line ${line}: not a valid entry; skipped`,
	preTrackingInvalid: (path) => `${path}: not a valid total; earlier history shows as not computed`,
	unreadable: (path, error) => `${path}: could not be read (${errorCode(error) ?? NO_ERROR_CODE})`,
	clearIncomplete: (label, error) => `${label}: usage history could not be fully cleared (${errorCode(error) ?? NO_ERROR_CODE}); the cut-off holds and the removal is retried`,
	clearNotRecorded: (provider) => `the clear of ${provider} was not recorded`
};
function isClosedFile(name$1) {
	return name$1.startsWith(USAGE_FILES.closedPrefix) && name$1.endsWith(USAGE_FILES.closedSuffix);
}
function parseOpen(provider, path, text) {
	let parsed;
	try {
		parsed = parseOpenFile(provider, parseJsonText(text));
	} catch {
		parsed = void 0;
	}
	if (parsed === void 0) return {
		entries: [],
		errors: [SERVICE_ERRORS.openInvalid(path)]
	};
	return {
		entries: parsed.file.entries,
		errors: parsed.dropped > 0 ? [SERVICE_ERRORS.openDropped(path, parsed.dropped)] : []
	};
}
function parseClosedFile(provider, path, text) {
	const lines = parseClosed(provider, text);
	return {
		entries: lines.flatMap((line) => line.entry === void 0 ? [] : [line.entry]),
		errors: lines.flatMap((line) => line.entry === void 0 ? [SERVICE_ERRORS.closedLine(path, line.line ?? 0)] : [])
	};
}
var UsageService = class {
	store;
	preTracking;
	fs;
	caches = /* @__PURE__ */ new Map();
	/** Bumped by every clear, so a read that overlapped one starts again and never caches or shows pre-clear data. */
	generations = /* @__PURE__ */ new Map();
	disposed = false;
	constructor(options) {
		this.store = options.store;
		this.preTracking = options.preTracking;
		this.fs = options.fs ?? nodeUsageFileSystem;
	}
	/**
	* Load one provider's full snapshot in a single disk pass so callers that
	* need accounts, view, summary, or dashboard aggregation read consistent
	* state without repeating `load(provider)`.
	* @throws UsageUnavailable when tracking is off or the service was disposed.
	*/
	async snapshot(provider) {
		const { entries, errors, total, clearedAt } = await this.load(provider);
		const trackingStartedAt = this.store.trackingStartedAt;
		if (trackingStartedAt === void 0) throw new UsageUnavailable(SERVICE_ERRORS.inactive);
		const cutoff = clearedAt ?? Number.NEGATIVE_INFINITY;
		const accountSet = /* @__PURE__ */ new Set();
		for (const entry of entries) if (entry.countedFrom >= cutoff) accountSet.add(entry.account);
		const accounts = [...accountSet].sort();
		const stored = summarizeStored(entries, total, clearedAt);
		return {
			provider,
			entries,
			errors,
			total,
			...clearedAt === void 0 ? {} : { clearedAt },
			trackingStartedAt,
			accounts,
			stored,
			observed: (account) => this.store.tracker?.observedWindows(provider, account) ?? []
		};
	}
	/**
	* One account's view for one query, with the damaged data that was
	* skipped.
	* @throws UsageUnavailable when tracking is off or the service was disposed.
	*/
	async read(query) {
		const { provider, account,...viewQuery } = query;
		const snap = await this.snapshot(provider);
		return {
			view: buildUsageView({
				provider,
				account,
				entries: snap.entries,
				observed: snap.observed(account),
				trackingStartedAt: snap.trackingStartedAt,
				...snap.clearedAt === void 0 ? {} : { clearedAt: snap.clearedAt },
				preTracking: snap.total
			}, viewQuery),
			errors: snap.errors
		};
	}
	/**
	* Accounts that have stored, visible history (any account, including one
	* removed from settings), in key order.
	* @throws UsageUnavailable when tracking is off or the service was disposed.
	*/
	async accounts(provider) {
		return [...new Set((await this.visible(provider)).map((entry) => entry.account))].sort();
	}
	/**
	* What the provider has stored, for the clear confirmation.
	* @throws UsageUnavailable when tracking is off or the service was disposed.
	*/
	async summary(provider) {
		const { entries, total, clearedAt } = await this.load(provider);
		return summarizeStored(entries, total, clearedAt);
	}
	/** The provider's entries a reader may show: none counted before its clear. */
	async visible(provider) {
		const { entries, clearedAt } = await this.load(provider);
		return entries.filter((entry) => entry.countedFrom >= (clearedAt ?? Number.NEGATIVE_INFINITY));
	}
	/**
	* Clear one provider's history through the store, and drop its
	* caches. No real window is re-opened.
	* @returns the new cut-off, and the purge error when only the delete failed.
	* @throws when this clear's cut-off was not written (an earlier clear's
	*   cut-off does not count): nothing was cleared.
	*/
	async clear(provider) {
		this.ensureOpen();
		const before = this.store.clearedAt(provider) ?? Number.NEGATIVE_INFINITY;
		this.invalidate(provider);
		const errors = [];
		let threw = false;
		try {
			await this.store.clearProvider(provider);
		} catch (error) {
			threw = true;
			errors.push(SERVICE_ERRORS.clearIncomplete(this.relativeLabel(provider, error), error));
		} finally {
			this.invalidate(provider);
		}
		const clearedAt = this.store.clearedAt(provider);
		if (clearedAt === void 0 || threw && clearedAt <= before) throw new Error(errors[0] ?? SERVICE_ERRORS.clearNotRecorded(provider));
		return {
			clearedAt,
			errors
		};
	}
	/** Later reads and clears are refused; a read in flight is rejected, never left unhandled. */
	dispose() {
		this.disposed = true;
		this.caches.clear();
	}
	/**
	* The file a file-system error names, relative to the usage directory (for
	* example `claude/open.json`), or `<provider>/` when it names none or one
	* outside it: an absolute path never reaches a result (SVC-ERRORS).
	*/
	relativeLabel(provider, error) {
		const path = typeof error === "object" && error !== null && "path" in error && typeof error.path === "string" ? error.path : void 0;
		const inside = path === void 0 ? void 0 : relative(this.store.dir, path);
		if (inside === void 0 || inside === "" || isAbsolute(inside) || inside.startsWith("..")) return `${provider}/`;
		return inside.split(sep).join("/");
	}
	ensureOpen() {
		if (this.disposed) throw new UsageUnavailable(SERVICE_ERRORS.disposed);
	}
	invalidate(provider) {
		this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1);
		this.caches.delete(provider);
	}
	/** The provider's entries (memory first, then `open.json`, then closed files), errors and total; restarted if a clear overlapped. */
	async load(provider) {
		this.ensureOpen();
		await this.store.ready;
		for (;;) {
			this.ensureOpen();
			const generation = this.generations.get(provider) ?? 0;
			const cache = { files: new Map(this.caches.get(provider)?.files) };
			const previousTotal = this.caches.get(provider)?.total;
			const cutoff = await this.readClearCutoff(provider);
			const files = await this.readFiles(provider, cache);
			const total = cutoff !== void 0 ? { state: "cleared" } : previousTotal ?? await this.readTotal(provider, files.errors);
			const after = await this.readClearCutoff(provider);
			this.ensureOpen();
			if (cutoff !== after || generation !== (this.generations.get(provider) ?? 0)) continue;
			if (total.state === "cleared" || total.state === "stored" && total.total.v === 2) cache.total = total;
			this.caches.set(provider, cache);
			return {
				entries: this.combine(provider, files.entries),
				errors: files.errors,
				total,
				...cutoff === void 0 ? {} : { clearedAt: cutoff }
			};
		}
	}
	/** Reads the shared clear marker even when this process has not saved since a peer cleared. */
	async readClearCutoff(provider) {
		const local = this.store.clearedAt(provider);
		try {
			const raw = await readOptional(this.fs, join(this.store.dir, USAGE_FILES.meta));
			const shared = raw === void 0 ? void 0 : parseMeta(parseJsonText(raw))?.clearedAt[provider];
			if (shared === void 0) return local;
			return local === void 0 ? shared : Math.max(local, shared);
		} catch {
			return local;
		}
	}
	/**
	* This process's entries joined with the stored ones. An id that is
	* also stored may carry another process's committed counts, which this
	* process's memory never sees: each stored copy gets this process's unsaved
	* delta added, and the in-memory copy (first, with this process's latest
	* boundaries) takes the sums of the closed copy if there is one, else the
	* open one. The view then lets a closed copy win, and nothing is
	* counted twice or hidden.
	*/
	combine(provider, stored) {
		const deltas = this.store.unsavedDeltas(provider);
		const dayDeltas = this.store.unsavedDayDeltas(provider);
		const withDelta = stored.map((entry) => {
			const delta = deltas.get(entry.id);
			const days = dayDeltas.get(entry.id);
			return {
				...entry,
				...delta === void 0 ? {} : { models: combineModels(entry.models, delta) },
				...days === void 0 ? {} : { days: combineDays(entry.days, days) }
			};
		});
		const preferred = /* @__PURE__ */ new Map();
		for (const entry of withDelta) {
			const kept = preferred.get(entry.id);
			if (kept === void 0 || kept.status === "open" && entry.status !== "open") preferred.set(entry.id, entry);
		}
		return [...this.store.entries(provider).map((entry) => {
			const copy = preferred.get(entry.id);
			if (copy === void 0) return entry;
			const peaks = [
				entry.quotaPeakPercent,
				entry.quotaUsedPercent,
				copy.quotaPeakPercent,
				copy.quotaUsedPercent
			].filter((v) => v !== void 0);
			const quotaPeakPercent = peaks.length === 0 ? void 0 : Math.max(...peaks);
			let quotaUsedPercent = entry.quotaUsedPercent;
			let quotaObservedAt = entry.quotaObservedAt;
			if (copy.quotaUsedPercent !== void 0 && (quotaUsedPercent === void 0 || copy.quotaObservedAt !== void 0 && (quotaObservedAt === void 0 || copy.quotaObservedAt > quotaObservedAt))) {
				quotaUsedPercent = copy.quotaUsedPercent;
				quotaObservedAt = copy.quotaObservedAt;
			}
			return {
				...entry,
				models: copy.models,
				...copy.days === void 0 ? {} : { days: copy.days },
				...quotaUsedPercent === void 0 ? {} : { quotaUsedPercent },
				...quotaPeakPercent === void 0 ? {} : { quotaPeakPercent },
				...quotaObservedAt === void 0 ? {} : { quotaObservedAt }
			};
		}), ...withDelta];
	}
	/** `open.json` and every closed file of the provider, each from cache while its stat key is unchanged. */
	async readFiles(provider, cache) {
		const dir = join(this.store.dir, provider);
		let listed;
		try {
			listed = await this.fs.readdir(dir);
		} catch (error) {
			return {
				entries: [],
				errors: [SERVICE_ERRORS.unreadable(`${provider}/`, error)]
			};
		}
		const names = listed.filter((name$1) => name$1 === USAGE_FILES.open || isClosedFile(name$1)).sort();
		for (const cached of [...cache.files.keys()]) if (!names.includes(cached)) cache.files.delete(cached);
		const ordered = [...names.filter((name$1) => name$1 === USAGE_FILES.open), ...names.filter(isClosedFile)];
		const entries = [];
		const errors = [];
		for (const name$1 of ordered) {
			const file = await this.readFile(provider, join(dir, name$1), `${provider}/${name$1}`, cache.files.get(name$1));
			if (file === void 0) cache.files.delete(name$1);
			else {
				cache.files.set(name$1, file);
				entries.push(...file.entries);
				errors.push(...file.errors);
			}
		}
		return {
			entries,
			errors
		};
	}
	/** One file, re-read only when its size or modification time changed; `undefined` when it vanished meanwhile. */
	async readFile(provider, path, label, cached) {
		try {
			const stat$1 = await this.fs.stat(path);
			const key = `${stat$1.mtimeMs}:${stat$1.ctimeMs ?? ""}:${stat$1.size ?? ""}`;
			if (cached?.key === key) return cached;
			const text = await readOptional(this.fs, path);
			if (text === void 0) return void 0;
			return {
				key,
				...(label.endsWith(USAGE_FILES.open) ? parseOpen : parseClosedFile)(provider, label, text)
			};
		} catch (error) {
			if (errorCode(error) === "ENOENT") return void 0;
			return {
				key: "",
				entries: [],
				errors: [SERVICE_ERRORS.unreadable(label, error)]
			};
		}
	}
	/** The before-tracking status; a damaged stored total is named in `errors`. */
	async readTotal(provider, errors) {
		const status = await this.preTracking?.status(provider) ?? { state: "unavailable" };
		if (status.state !== "not-computed") return status;
		const label = `${provider}/${USAGE_FILES.preTracking}`;
		try {
			const text = await readOptional(this.fs, join(this.store.dir, provider, USAGE_FILES.preTracking));
			if (text !== void 0 && parsePreTracking(parseJsonText(text)) === void 0) errors.push(SERVICE_ERRORS.preTrackingInvalid(label));
		} catch (error) {
			errors.push(error instanceof SyntaxError ? SERVICE_ERRORS.preTrackingInvalid(label) : SERVICE_ERRORS.unreadable(label, error));
		}
		return status;
	}
};

//#endregion
//#region src/usage/usage-dashboard.ts
const DASHBOARD_RANGES = [
	"7d",
	"30d",
	"90d",
	"all"
];
/** Calendar heatmap span: 26 full weeks (182 UTC days ending today). */
const HEATMAP_DAYS = 182;
/** Cap on total current + recent historical quota cycles returned per dashboard query. */
const MAX_QUOTA_CYCLES = 40;
const DAY_MS = 1440 * 6e4;
const RANGE_DAYS = {
	"7d": 7,
	"30d": 30,
	"90d": 90
};
/** Canonical tie-break preference when two overlapping series have equal day/model totals. */
const CANONICAL_KIND_RANK = {
	weekly: 0,
	"5h": 1,
	monthly: 2,
	pending: 3
};
function emptyTotals() {
	return {
		totalTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0
	};
}
function countsToTotals(counts) {
	return {
		totalTokens: counts.inputTokens + counts.outputTokens + counts.cacheReadTokens + counts.cacheWriteTokens,
		inputTokens: counts.inputTokens,
		outputTokens: counts.outputTokens,
		cacheReadTokens: counts.cacheReadTokens,
		cacheWriteTokens: counts.cacheWriteTokens,
		reasoningTokens: counts.reasoningTokens
	};
}
function addTotals(target, add) {
	target.totalTokens += add.totalTokens;
	target.inputTokens += add.inputTokens;
	target.outputTokens += add.outputTokens;
	target.cacheReadTokens += add.cacheReadTokens;
	target.cacheWriteTokens += add.cacheWriteTokens;
	target.reasoningTokens += add.reasoningTokens;
}
function utcDateString(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}
function addUtcDays(dateStr, deltaDays) {
	return utcDateString(Date.parse(`${dateStr}T00:00:00.000Z`) + deltaDays * DAY_MS);
}
function enumerateUtcDates(startDate, endDate) {
	const start = Date.parse(`${startDate}T00:00:00.000Z`);
	const end = Date.parse(`${endDate}T00:00:00.000Z`);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
	const days = [];
	for (let t = start; t <= end; t += DAY_MS) days.push(utcDateString(t));
	return days;
}
/** Deduplicate by entry id (closed wins over open), drop pre-clear and unclassified entries. */
function visibleProviderEntries(provider, entries, clearedAt) {
	const byId = /* @__PURE__ */ new Map();
	for (const entry of entries) {
		if (entry.provider !== provider) continue;
		if (clearedAt !== void 0 && entry.countedFrom < clearedAt) continue;
		const kept = byId.get(entry.id);
		if (kept === void 0 || kept.status === "open" && entry.status !== "open") byId.set(entry.id, entry);
	}
	return [...byId.values()].filter((entry) => entry.kind !== "unclassified");
}
function betterCandidate(a, b) {
	if (a.total !== b.total) return a.total > b.total;
	const aScoped = a.scope === void 0 ? 0 : 1;
	const bScoped = b.scope === void 0 ? 0 : 1;
	if (aScoped !== bScoped) return aScoped < bScoped;
	const aKind = CANONICAL_KIND_RANK[a.kind];
	const bKind = CANONICAL_KIND_RANK[b.kind];
	if (aKind !== bKind) return aKind < bKind;
	if (a.counts.reasoningTokens !== b.counts.reasoningTokens) return a.counts.reasoningTokens > b.counts.reasoningTokens;
	if (a.counts.cacheReadTokens !== b.counts.cacheReadTokens) return a.counts.cacheReadTokens > b.counts.cacheReadTokens;
	return (a.scope ?? "").localeCompare(b.scope ?? "") < 0;
}
/**
* Deduplicate daily per-model counts for one account across overlapping
* `(kind, scope)` series.
*/
function deduplicateAccountDays(entries) {
	const bySeries = /* @__PURE__ */ new Map();
	for (const entry of entries) {
		if (entry.days === void 0) continue;
		const key = `${entry.kind}\u0000${entry.scope ?? ""}`;
		let bucket = bySeries.get(key);
		if (bucket === void 0) {
			bucket = {
				kind: entry.kind,
				...entry.scope === void 0 ? {} : { scope: entry.scope },
				days: /* @__PURE__ */ new Map()
			};
			bySeries.set(key, bucket);
		}
		for (const [day, models] of Object.entries(entry.days)) {
			const existing = bucket.days.get(day);
			bucket.days.set(day, existing === void 0 ? combineModels({}, models) : combineModels(existing, models));
		}
	}
	const best = /* @__PURE__ */ new Map();
	for (const series of bySeries.values()) for (const [day, models] of series.days) {
		let dayMap = best.get(day);
		if (dayMap === void 0) {
			dayMap = /* @__PURE__ */ new Map();
			best.set(day, dayMap);
		}
		for (const [model, counts] of Object.entries(models)) {
			const total = counts.inputTokens + counts.outputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;
			if (total <= 0 && counts.reasoningTokens <= 0) continue;
			const candidate = {
				kind: series.kind,
				...series.scope === void 0 ? {} : { scope: series.scope },
				counts,
				total
			};
			const prev = dayMap.get(model);
			if (prev === void 0 || betterCandidate(candidate, prev)) dayMap.set(model, candidate);
		}
	}
	const deduped = {};
	for (const [day, modelMap] of best) {
		const models = {};
		for (const [model, candidate] of modelMap) models[model] = candidate.counts;
		deduped[day] = models;
	}
	return deduped;
}
function accumulateDay(map, date, provider, model, totals) {
	let acc = map.get(date);
	if (acc === void 0) {
		acc = {
			totals: emptyTotals(),
			byProvider: {},
			byModel: /* @__PURE__ */ new Map()
		};
		map.set(date, acc);
	}
	addTotals(acc.totals, totals);
	acc.byProvider[provider] = (acc.byProvider[provider] ?? 0) + totals.totalTokens;
	const modelKey = `${provider}\u0000${model}`;
	let modelEntry = acc.byModel.get(modelKey);
	if (modelEntry === void 0) {
		modelEntry = {
			provider,
			model,
			...emptyTotals()
		};
		acc.byModel.set(modelKey, modelEntry);
	}
	addTotals(modelEntry, totals);
}
function materializeDailySeries(dates, accumulators) {
	return dates.map((date) => {
		const acc = accumulators.get(date);
		if (acc === void 0) return {
			date,
			...emptyTotals(),
			byProvider: {},
			byModel: []
		};
		const byModel = [...acc.byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
		return {
			date,
			...acc.totals,
			byProvider: acc.byProvider,
			byModel
		};
	});
}
/** Build the complete Usage Dashboard response from loaded provider snapshots. */
function buildUsageDashboard(input, query = {}) {
	const now = input.now;
	const todayUtc = utcDateString(now);
	const range = query.range ?? "all";
	const filterProvider = query.provider ?? "all";
	const inputByProvider = new Map(input.providers.map((item) => [item.provider, item]));
	const errors = [];
	const seenErrors = /* @__PURE__ */ new Set();
	const clearInfo = {};
	const processedProviders = [];
	if (input.global) for (const {provider,days} of input.providers) {
		processedProviders.push({provider, accounts: [], preTrackingDays: days});
	}
	else for (const provider of USAGE_TRACKED_PROVIDERS) {
		const item = inputByProvider.get(provider);
		const rawEntries = item?.entries ?? [];
		const clearedAt = item?.clearedAt;
		const preTracking = item?.preTracking ?? { state: "unavailable" };
		const loggedIn = item?.loggedIn ?? [];
		const observed = item?.observed ?? (() => []);
		for (const err of item?.errors ?? []) if (!seenErrors.has(err)) {
			seenErrors.add(err);
			errors.push(err);
		}
		clearInfo[provider] = {
			provider,
			...summarizeStored(rawEntries, preTracking, clearedAt),
			...clearedAt === void 0 ? {} : { clearedAt }
		};
		const visibleEntries$1 = visibleProviderEntries(provider, rawEntries, clearedAt);
		const entriesByAccount = /* @__PURE__ */ new Map();
		for (const entry of visibleEntries$1) {
			const list = entriesByAccount.get(entry.account);
			if (list === void 0) entriesByAccount.set(entry.account, [entry]);
			else list.push(entry);
		}
		const loggedInKeys = new Set(loggedIn.map((account) => account.key));
		const storedOnlyKeys = [...entriesByAccount.keys()].filter((key) => !loggedInKeys.has(key)).sort();
		const accounts = [...loggedIn.map((account, index) => ({
			key: account.key,
			...account.label === void 0 ? {} : { label: account.label },
			loggedIn: true,
			isDefault: index === 0
		})), ...storedOnlyKeys.map((key) => ({
			key,
			loggedIn: false,
			isDefault: false
		}))].map((acct) => {
			const days = deduplicateAccountDays(entriesByAccount.get(acct.key) ?? []);
			let lifetimeTokens = 0;
			for (const models$1 of Object.values(days)) for (const counts of Object.values(models$1)) lifetimeTokens += counts.inputTokens + counts.outputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;
			return {
				...acct,
				days,
				lifetimeTokens
			};
		});
		processedProviders.push({
			provider,
			visibleEntries: visibleEntries$1,
			accounts,
			...clearedAt === void 0 ? {} : { clearedAt },
			preTracking,
			preTrackingDays: clearedAt === void 0 && preTracking.state === "stored" ? preTracking.total.days : {},
			observed
		});
	}
	const requestedAccount = query.account ?? "all";
	const matchedProviders = filterProvider === "all" ? processedProviders : processedProviders.filter((item) => item.provider === filterProvider);
	const filterAccount = requestedAccount !== "all" && matchedProviders.some((item) => item.accounts.some((account) => account.key === requestedAccount)) ? requestedAccount : "all";
	const fixedDays = range === "all" ? void 0 : RANGE_DAYS[range];
	const fixedStartDate = fixedDays === void 0 ? void 0 : addUtcDays(todayUtc, -(fixedDays - 1));
	const heatmapStartDate = addUtcDays(todayUtc, -(HEATMAP_DAYS - 1));
	const providerRangeTotals = /* @__PURE__ */ new Map();
	for (const p of processedProviders) {
		let total = 0;
		const addDays = (days) => {
			for (const [date, models$1] of Object.entries(days)) {
				if (fixedStartDate !== void 0 && (date < fixedStartDate || date > todayUtc)) continue;
				for (const counts of Object.values(models$1)) total += counts.inputTokens + counts.outputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;
			}
		};
		for (const acct of p.accounts) addDays(acct.days);
		addDays(p.preTrackingDays);
		providerRangeTotals.set(p.provider, total);
	}
	const rangeAccumulators = /* @__PURE__ */ new Map();
	const heatmapAccumulators = /* @__PURE__ */ new Map();
	const summaryTotals = emptyTotals();
	const activeModelsSet = /* @__PURE__ */ new Set();
	const activeDaysSet = /* @__PURE__ */ new Set();
	const activeAccountsSet = /* @__PURE__ */ new Set();
	const modelTotalsMap = /* @__PURE__ */ new Map();
	const providerBreakdownMap = /* @__PURE__ */ new Map();
	let earliestFilteredDate;
	let latestFilteredDate;
	const accumulate = (provider, account, date, models$1) => {
		const inHeatmap = date >= heatmapStartDate && date <= todayUtc;
		const inRange = fixedStartDate === void 0 ? true : date >= fixedStartDate && date <= todayUtc;
		for (const [model, counts] of Object.entries(models$1)) {
			const totals = countsToTotals(counts);
			if (totals.totalTokens <= 0 && totals.reasoningTokens <= 0) continue;
			if (inHeatmap) accumulateDay(heatmapAccumulators, date, provider, model, totals);
			if (inRange) {
				if (earliestFilteredDate === void 0 || date < earliestFilteredDate) earliestFilteredDate = date;
				if (latestFilteredDate === void 0 || date > latestFilteredDate) latestFilteredDate = date;
				accumulateDay(rangeAccumulators, date, provider, model, totals);
				addTotals(summaryTotals, totals);
				if (totals.totalTokens > 0) {
					activeModelsSet.add(`${provider}\u0000${model}`);
					activeDaysSet.add(date);
					if (account !== void 0) activeAccountsSet.add(`${provider}\u0000${account}`);
				}
				const modelKey = `${provider}\u0000${model}`;
				let modelBucket = modelTotalsMap.get(modelKey);
				if (modelBucket === void 0) {
					modelBucket = {
						provider,
						model,
						totals: emptyTotals()
					};
					modelTotalsMap.set(modelKey, modelBucket);
				}
				addTotals(modelBucket.totals, totals);
				let providerBucket = providerBreakdownMap.get(provider);
				if (providerBucket === void 0) {
					providerBucket = {
						totals: emptyTotals(),
						models: /* @__PURE__ */ new Set(),
						accounts: /* @__PURE__ */ new Set()
					};
					providerBreakdownMap.set(provider, providerBucket);
				}
				addTotals(providerBucket.totals, totals);
				if (totals.totalTokens > 0) {
					providerBucket.models.add(model);
					if (account !== void 0) providerBucket.accounts.add(account);
				}
			}
		}
	};
	for (const p of matchedProviders) {
		for (const acct of p.accounts) {
			if (filterAccount !== "all" && acct.key !== filterAccount) continue;
			for (const [date, models$1] of Object.entries(acct.days)) accumulate(p.provider, acct.key, date, models$1);
		}
		if (filterAccount === "all") for (const [date, models$1] of Object.entries(p.preTrackingDays)) accumulate(p.provider, void 0, date, models$1);
	}
	const daily = materializeDailySeries(fixedStartDate !== void 0 ? enumerateUtcDates(fixedStartDate, todayUtc) : earliestFilteredDate === void 0 ? [] : enumerateUtcDates(earliestFilteredDate, latestFilteredDate !== void 0 && latestFilteredDate > todayUtc ? latestFilteredDate : todayUtc), rangeAccumulators);
	const heatmap = materializeDailySeries(enumerateUtcDates(heatmapStartDate, todayUtc), heatmapAccumulators);
	const summary = {
		...summaryTotals,
		activeModels: activeModelsSet.size,
		activeDays: activeDaysSet.size,
		activeAccounts: activeAccountsSet.size
	};
	const denom = summary.totalTokens;
	const models = [...modelTotalsMap.values()].map((item) => ({
		provider: item.provider,
		model: item.model,
		...item.totals,
		share: denom > 0 ? item.totals.totalTokens / denom : 0
	})).sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
	const providerBreakdown = [...providerBreakdownMap.entries()].map(([provider, item]) => ({
		provider,
		...item.totals,
		share: denom > 0 ? item.totals.totalTokens / denom : 0,
		activeModels: item.models.size,
		activeAccounts: item.accounts.size
	})).sort((a, b) => b.totalTokens - a.totalTokens || USAGE_TRACKED_PROVIDERS.indexOf(a.provider) - USAGE_TRACKED_PROVIDERS.indexOf(b.provider));
	const activeWindows = [];
	const allCycles = [];
	const toCycle = (provider, acct, win) => {
		const winTotals = emptyTotals();
		const rawModels = [];
		for (const [model, counts] of Object.entries(win.models)) {
			const t = countsToTotals(counts);
			addTotals(winTotals, t);
			rawModels.push({
				model,
				totals: t
			});
		}
		rawModels.sort((a, b) => b.totals.totalTokens - a.totals.totalTokens || a.model.localeCompare(b.model));
		const winModels = rawModels.map(({ model, totals }) => ({
			model,
			...totals,
			share: winTotals.totalTokens > 0 ? totals.totalTokens / winTotals.totalTokens : 0
		}));
		return {
			id: `${provider}:${acct.key}:${win.kind}:${win.scope ?? ""}:${win.countedFrom}`,
			provider,
			account: acct.key,
			...acct.label === void 0 ? {} : { accountLabel: acct.label },
			loggedIn: acct.loggedIn,
			kind: win.kind,
			...win.scope === void 0 ? {} : { scope: win.scope },
			window0: win.window0,
			isCurrent: win.status === "open",
			...win.startsAt === void 0 ? {} : { startsAt: win.startsAt },
			countedFrom: win.countedFrom,
			...win.end === void 0 ? {} : { endsAt: win.end },
			...win.resetsAt === void 0 ? {} : { resetAt: win.resetsAt },
			status: win.status,
			...win.quotaUsedPercent === void 0 ? {} : { quotaUsedPercent: win.quotaUsedPercent },
			...win.quotaPeakPercent === void 0 ? {} : { quotaPeakPercent: win.quotaPeakPercent },
			markers: win.markers,
			...winTotals,
			models: winModels
		};
	};
	for (const p of matchedProviders) for (const acct of p.accounts) {
		if (filterAccount !== "all" && acct.key !== filterAccount) continue;
		const windows = allWindowsOf({
			provider: p.provider,
			account: acct.key,
			entries: p.visibleEntries,
			observed: p.observed(acct.key),
			trackingStartedAt: input.trackingStartedAt,
			...p.clearedAt === void 0 ? {} : { clearedAt: p.clearedAt },
			preTracking: p.preTracking
		});
		for (const win of windows) {
			const cycle = toCycle(p.provider, acct, win);
			if (!(cycle.status === "open" || cycle.totalTokens > 0 || cycle.quotaUsedPercent !== void 0)) continue;
			allCycles.push(cycle);
			if (win.current && (cycle.status === "open" || cycle.totalTokens > 0)) activeWindows.push(cycle);
		}
	}
	const compareOpenOrder = (a, b) => {
		const pDiff = USAGE_TRACKED_PROVIDERS.indexOf(a.provider) - USAGE_TRACKED_PROVIDERS.indexOf(b.provider);
		if (pDiff !== 0) return pDiff;
		const logDiff = Number(b.loggedIn) - Number(a.loggedIn);
		if (logDiff !== 0) return logDiff;
		const acctDiff = a.account.localeCompare(b.account);
		if (acctDiff !== 0) return acctDiff;
		const kindDiff = VIEW_KINDS.indexOf(a.kind) - VIEW_KINDS.indexOf(b.kind);
		if (kindDiff !== 0) return kindDiff;
		const scopePresence = Number(a.scope !== void 0) - Number(b.scope !== void 0);
		if (scopePresence !== 0) return scopePresence;
		return (a.scope ?? "").localeCompare(b.scope ?? "");
	};
	activeWindows.sort((a, b) => {
		const openDiff = Number(b.isCurrent) - Number(a.isCurrent);
		if (openDiff !== 0) return openDiff;
		return compareOpenOrder(a, b);
	});
	allCycles.sort((a, b) => {
		const openDiff = Number(b.isCurrent) - Number(a.isCurrent);
		if (openDiff !== 0) return openDiff;
		if (a.isCurrent && b.isCurrent) return compareOpenOrder(a, b);
		const aTime = a.endsAt ?? a.resetAt ?? a.countedFrom;
		const bTime = b.endsAt ?? b.resetAt ?? b.countedFrom;
		if (aTime !== bTime) return bTime - aTime;
		return compareOpenOrder(a, b);
	});
	const quotaCycles = allCycles.slice(0, MAX_QUOTA_CYCLES);
	const providers = processedProviders.map((p) => ({
		provider: p.provider,
		totalTokens: providerRangeTotals.get(p.provider) ?? 0,
		accounts: p.accounts.map((acct) => ({
			key: acct.key,
			...acct.label === void 0 ? {} : { label: acct.label },
			loggedIn: acct.loggedIn,
			isDefault: acct.isDefault,
			totalTokens: acct.lifetimeTokens
		})),
		...p.clearedAt === void 0 ? {} : { clearedAt: p.clearedAt }
	}));
	const cleared = summary.totalTokens === 0 && activeWindows.length === 0 && quotaCycles.length === 0 && matchedProviders.length > 0 && matchedProviders.every((p) => p.clearedAt !== void 0);
	return {
		generatedAt: now,
		range,
		filters: {
			provider: filterProvider,
			account: filterAccount
		},
		providers,
		summary,
		daily,
		heatmap,
		models,
		providerBreakdown,
		activeWindows,
		quotaCycles,
		clearInfo,
		cleared,
		trackingStartedAt: input.trackingStartedAt,
		errors
	};
}

//#endregion
//#region src/usage/usage-rpc.ts
/** A payload naming a kind or scope the provider does not report. */
var UsageQueryRejected = class extends Error {};
/**
* An account key no stored entry can have: the view of it is the provider's
* empty state with its provider total, which §4 shows when there is no
* account at all.
*/
const NO_ACCOUNT = "";
const REJECTIONS = {
	kind: (kind) => `kind "${kind}" is not reported for this account`,
	scope: (kind, scope) => scope === void 0 ? `kind "${kind}" is reported only with a scope; name one` : `scope "${scope}" is not reported for kind "${kind}"`
};
/** The dialog's account list: logged-in first, in the card's order, then stored-only accounts in key order. */
function usageAccounts(loggedIn, stored) {
	const keys = new Set(loggedIn.map((account) => account.key));
	return [...loggedIn.map((account, index) => ({
		key: account.key,
		...account.label === void 0 ? {} : { label: account.label },
		loggedIn: true,
		isDefault: index === 0
	})), ...stored.filter((key) => !keys.has(key)).map((key) => ({
		key,
		loggedIn: false,
		isDefault: false
	}))];
}
/**
* Reject a kind or scope the view does not list, as an exact option: a kind
* reported only with scopes (per-model windows) needs one of them. Checked
* after reading, because only the view knows what is reported.
*/
function checkReported(view, payload) {
	if (payload.kind === void 0) return;
	if (payload.kind === "pending" && payload.scope === void 0 && !view.kinds.some((option) => option.kind === "pending")) return;
	if (!view.kinds.some((option) => option.kind === payload.kind)) throw new UsageQueryRejected(REJECTIONS.kind(payload.kind));
	if (!view.kinds.some((option) => option.kind === payload.kind && option.scope === payload.scope)) throw new UsageQueryRejected(REJECTIONS.scope(payload.kind, payload.scope));
}
/**
* @param service - the usage reader.
* @param loggedInAccounts - the provider's logged-in accounts, default first; a store read, no token refresh.
* @param now - optional clock override for deterministic dashboard tests.
*/
function createUsageHistoryController(service, loggedInAccounts, now = Date.now) {
	return {
		async usageDashboard(payload) {
			if (payload.global) {
				let data;
				try { data = await globalUsage(dshHomePath('token-stats','usage.jsonl')); }
				catch { throw new UsageUnavailable('DSH Token Stats unavailable / 请启用 Token Stats 并刷新'); }
				return buildUsageDashboard({...data, global:true, now:now()}, payload);
			}
			if (service.snapshot === void 0) throw new Error("usage dashboard requires UsageService.snapshot");
			const snapshotFn = service.snapshot.bind(service);
			const providerInputs = await Promise.all(USAGE_TRACKED_PROVIDERS.map(async (provider) => {
				const [snap, loggedIn] = await Promise.all([snapshotFn(provider), loggedInAccounts(provider)]);
				return {
					provider,
					entries: snap.entries,
					loggedIn,
					observed: snap.observed,
					...snap.clearedAt === void 0 ? {} : { clearedAt: snap.clearedAt },
					preTracking: snap.total,
					errors: snap.errors,
					trackingStartedAt: snap.trackingStartedAt
				};
			}));
			const trackingStartedAt = providerInputs.reduce((min, item) => Math.min(min, item.trackingStartedAt), providerInputs[0]?.trackingStartedAt ?? now());
			return buildUsageDashboard({
				now: now(),
				trackingStartedAt,
				providers: providerInputs
			}, payload);
		},
		async accountUsage(payload) {
			if (service.snapshot !== void 0) {
				const [loggedIn$1, snap] = await Promise.all([loggedInAccounts(payload.provider), service.snapshot(payload.provider)]);
				const accounts$1 = usageAccounts(loggedIn$1, snap.accounts);
				const requested$1 = payload.account;
				const account$1 = requested$1 !== void 0 && accounts$1.some((item) => item.key === requested$1) ? requested$1 : accounts$1[0]?.key;
				const view$1 = buildUsageView({
					provider: payload.provider,
					account: account$1 ?? NO_ACCOUNT,
					entries: snap.entries,
					observed: snap.observed(account$1 ?? NO_ACCOUNT),
					trackingStartedAt: snap.trackingStartedAt,
					...snap.clearedAt === void 0 ? {} : { clearedAt: snap.clearedAt },
					preTracking: snap.total
				}, {
					...payload.kind === void 0 ? {} : { kind: payload.kind },
					...payload.scope === void 0 ? {} : { scope: payload.scope },
					...payload.at === void 0 ? {} : { at: payload.at }
				});
				checkReported(view$1, payload);
				return {
					provider: payload.provider,
					...account$1 === void 0 ? {} : { account: account$1 },
					accounts: accounts$1,
					view: view$1,
					stored: snap.stored,
					errors: snap.errors
				};
			}
			const [loggedIn, storedAccounts] = await Promise.all([loggedInAccounts(payload.provider), service.accounts(payload.provider)]);
			const accounts = usageAccounts(loggedIn, storedAccounts);
			const requested = payload.account;
			const account = requested !== void 0 && accounts.some((item) => item.key === requested) ? requested : accounts[0]?.key;
			const query = {
				provider: payload.provider,
				account: account ?? NO_ACCOUNT,
				...payload.kind === void 0 ? {} : { kind: payload.kind },
				...payload.scope === void 0 ? {} : { scope: payload.scope },
				...payload.at === void 0 ? {} : { at: payload.at }
			};
			const [{ view, errors }, stored] = await Promise.all([service.read(query), service.summary(payload.provider)]);
			checkReported(view, payload);
			return {
				provider: payload.provider,
				...account === void 0 ? {} : { account },
				accounts,
				view,
				stored,
				errors
			};
		},
		async clearUsageHistory(provider) {
			if (provider !== "all") return service.clear(provider);
			const errors = [];
			let clearedAt;
			let firstFailure;
			for (const tracked of USAGE_TRACKED_PROVIDERS) try {
				const result = await service.clear(tracked);
				clearedAt = clearedAt === void 0 ? result.clearedAt : Math.max(clearedAt, result.clearedAt);
				errors.push(...result.errors);
			} catch (error) {
				firstFailure ??= error;
				errors.push(error instanceof Error ? error.message : String(error));
			}
			if (clearedAt === void 0) throw firstFailure instanceof Error ? firstFailure : new Error(String(firstFailure ?? "failed to clear usage history"));
			return {
				clearedAt,
				errors
			};
		}
	};
}

//#endregion
//#region src/auth/rpc.ts
/**
* Endpoint-name prefix under the shared `/api` channel: endpoint `status`
* is served at `/api/subscriptions-auth.status`. The browser half calls
* `rpc.call('/api', 'subscriptions-auth.status', payload)`.
*/
const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";
/**
* Every endpoint {@link dispatch} answers; each gets one exact Fetch route.
* Kept in one place so the route table and the switch cannot drift apart.
*/
const SUBSCRIPTIONS_AUTH_ENDPOINTS = [
	"poolAccount",
	"providerSettings",
	"setProviderSettings",
	"getQuotaStrategy",
	"setQuotaStrategy",
	"setGoogleOAuth",
	"status",
	"login",
	"manual",
	"cancel",
	"logout",
	"setDefault",
	"usage",
	"image",
	"video",
	"prepareReset",
	"consumeReset",
	"speed",
	"setSpeed",
	"proxyGet",
	"proxySet",
	"proxyTest",
	"modelDefaults",
	"setModelDefault",
	"usageDashboard",
	"accountUsage",
	"clearUsageHistory"
];
/** Media types the attachment store accepts (ImageMediaType). */
const IMAGE_MEDIA_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif"
];
/** Bare MP4 file names the `video` endpoint accepts (no path separators). */
const VIDEO_NAME_PATTERN = /^[\w.-]+\.mp4$/;
/** Payload carried no usable provider id — an RPC client bug, not a server failure. */
var BadRequest = class extends Error {};
/** A provider the endpoint does not serve: usage statistics for Copilot. */
var Unsupported = class extends Error {};
/** Kinds a usage query may name; whether the account reports it is checked by the controller. */
const USAGE_QUERY_KINDS = VIEW_KINDS;
function readEnvelope(body) {
	if (typeof body !== "object" || body === null) return void 0;
	const record$1 = body;
	if (record$1.type !== "client-request" || typeof record$1.rpcId !== "string" || typeof record$1.method !== "string") return void 0;
	return {
		type: "client-request",
		rpcId: record$1.rpcId,
		method: record$1.method,
		payload: record$1.payload
	};
}
function serverResponse(rpcId, result) {
	return Response.json({
		type: "server-response",
		rpcId,
		result
	});
}
/**
* Wrap one endpoint's RPC handler as an exact Fetch route: decode the
* `client-request` envelope the browser rpc caller posts, run the handler,
* and answer with the matching `server-response` envelope — the same wire
* contract the dedicated-channel bridge used to apply, reproduced here so
* `rpc.call('/api', 'subscriptions-auth.<endpoint>', payload)` keeps working
* unchanged on the browser side.
*/
function fetchRouteFor(endpoint, handler) {
	const method = `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`;
	return {
		path: `/api/${method}`,
		methods: ["POST"],
		requestBody: "buffered",
		fetch: async (request) => {
			if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return new Response("content type must be application/json", { status: 415 });
			let body;
			try {
				body = await request.json();
			} catch {
				return new Response("body is not JSON", { status: 400 });
			}
			const envelope = readEnvelope(body);
			if (envelope === void 0) {
				const rawId = body?.rpcId;
				return serverResponse(typeof rawId === "string" ? rawId : "invalid-request", {
					ok: false,
					error: {
						code: "gateway/bad-request",
						message: "invalid client-request message",
						details: { issues: [] }
					}
				});
			}
			if (envelope.method !== method) return serverResponse(envelope.rpcId, {
				ok: false,
				error: {
					code: "gateway/bad-request",
					message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(method)}`,
					details: { issues: [] }
				}
			});
			return serverResponse(envelope.rpcId, await handler(endpoint, envelope.payload, request.signal));
		}
	};
}
function ok(value) {
	return {
		ok: true,
		value
	};
}
function failure(error) {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof BadRequest || error instanceof UsageQueryRejected) return {
		ok: false,
		error: {
			code: "bad-request",
			message,
			details: { issues: [] }
		}
	};
	if (error instanceof Unsupported) return {
		ok: false,
		error: {
			code: "unsupported",
			message,
			details: {}
		}
	};
	if (error instanceof UsageUnavailable) return {
		ok: false,
		error: {
			code: "unavailable",
			message,
			details: {}
		}
	};
	return {
		ok: false,
		error: {
			code: "internal",
			message,
			details: {}
		}
	};
}
function readProvider(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	const provider = payload.provider;
	if (typeof provider !== "string" || !PROVIDER_IDS.includes(provider)) throw new BadRequest(`payload.provider must be one of ${PROVIDER_IDS.join(", ")}`);
	return provider;
}
/** A subscription provider with usage statistics. */
function readUsageProvider(payload) {
	const provider = readProvider(payload);
	if (!isTrackedProvider(provider)) throw new Unsupported(`usage statistics are not supported for ${provider}`);
	return provider;
}
/** Validate the `accountUsage` payload's shape; the kind and scope are checked against the account's report later. */
function readAccountUsage(payload) {
	const provider = readUsageProvider(payload);
	const { account, kind, scope, at } = payload;
	if (account !== void 0 && (typeof account !== "string" || account.length === 0)) throw new BadRequest("payload.account must be a non-empty string when present");
	if (kind !== void 0 && (typeof kind !== "string" || !USAGE_QUERY_KINDS.includes(kind))) throw new BadRequest(`payload.kind must be one of ${USAGE_QUERY_KINDS.join(", ")} when present`);
	if (scope !== void 0 && (typeof scope !== "string" || scope.length === 0)) throw new BadRequest("payload.scope must be a non-empty string when present");
	if (scope !== void 0 && kind === void 0) throw new BadRequest("payload.scope needs payload.kind");
	if (at !== void 0 && (typeof at !== "number" || !Number.isFinite(at))) throw new BadRequest("payload.at must be a finite number when present");
	return {
		provider,
		...account === void 0 ? {} : { account },
		...kind === void 0 ? {} : { kind },
		...scope === void 0 ? {} : { scope },
		...at === void 0 ? {} : { at }
	};
}
/** Validate the `usageDashboard` payload's optional filters and range. */
function readUsageDashboard(payload) {
	if (payload === void 0 || payload === null) return {};
	if (typeof payload !== "object" || Array.isArray(payload)) throw new BadRequest("payload must be an object");
	const { provider, account, range } = payload;
	let parsedProvider;
	if (payload.scope === 'dsh' && typeof provider === 'string' && provider.length > 0 && provider.length <= 256) parsedProvider = provider;
	else if (provider !== void 0) if (provider === "all") parsedProvider = "all";
	else parsedProvider = readUsageProvider({ provider });
	if (account !== void 0 && (typeof account !== "string" || account.length === 0)) throw new BadRequest("payload.account must be a non-empty string when present");
	if (range !== void 0 && (typeof range !== "string" || !DASHBOARD_RANGES.includes(range))) throw new BadRequest(`payload.range must be one of ${DASHBOARD_RANGES.join(", ")} when present`);
	return {
		...parsedProvider === void 0 ? {} : { provider: parsedProvider },
		global: payload.scope === 'dsh',
		...account === void 0 ? {} : { account },
		...range === void 0 ? {} : { range }
	};
}
/** `clearUsageHistory`: `'all'` or one tracked provider (Copilot is unsupported whatever `confirm` says), then `confirm: true` exactly. */
function readClearUsage(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	const record$1 = payload;
	const provider = record$1.provider === "all" ? "all" : readUsageProvider(payload);
	if (record$1.confirm !== true) throw new BadRequest("payload.confirm must be true");
	return provider;
}
function readString(payload, field) {
	const value = payload[field];
	if (typeof value !== "string" || value.length === 0) throw new BadRequest(`payload.${field} must be a non-empty string`);
	return value;
}
/** Validate the `setModelDefault` endpoint's payload. */
function readModelDefaultInput(payload) {
	const provider = readProvider(payload);
	const model = readString(payload, "model");
	const record$1 = payload;
	let effort;
	if (record$1.effort !== void 0) {
		if (typeof record$1.effort !== "string" || record$1.effort.length === 0) throw new BadRequest("payload.effort must be a non-empty string when present");
		effort = record$1.effort;
	}
	return {
		provider,
		model,
		...effort === void 0 ? {} : { effort }
	};
}
/** Validate the optional Claude login method. */
function readLoginMethod(payload, provider) {
	const method = payload.method;
	if (method === void 0) return void 0;
	if (provider !== "claude") throw new BadRequest("payload.method is only valid for claude");
	if (method !== "oauth" && method !== "keychain") throw new BadRequest("payload.method must be \"oauth\" or \"keychain\"");
	return method;
}
/** Validate the `setSpeed` endpoint's tier. */
function readSpeedTier(payload) {
	const tier = payload.tier;
	if (tier !== "standard" && tier !== "fast") throw new BadRequest("payload.tier must be \"standard\" or \"fast\"");
	return tier;
}
/** Validate the `image` endpoint's payload into a full attachment reference. */
function readImageRef(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	const record$1 = payload;
	const attachmentId = record$1.attachmentId;
	if (typeof attachmentId !== "string" || attachmentId.length === 0) throw new BadRequest("payload.attachmentId must be a non-empty string");
	const mediaType = record$1.mediaType;
	if (typeof mediaType !== "string" || !IMAGE_MEDIA_TYPES.includes(mediaType)) throw new BadRequest(`payload.mediaType must be one of ${IMAGE_MEDIA_TYPES.join(", ")}`);
	for (const field of [
		"bytes",
		"width",
		"height"
	]) {
		const value = record$1[field];
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new BadRequest(`payload.${field} must be a positive integer`);
	}
	const name$1 = record$1.name;
	if (name$1 !== void 0 && typeof name$1 !== "string") throw new BadRequest("payload.name must be a string when present");
	return {
		attachmentId: AttachmentId(attachmentId),
		mediaType,
		bytes: record$1.bytes,
		width: record$1.width,
		height: record$1.height,
		...name$1 === void 0 ? {} : { name: name$1 }
	};
}
/**
* Validate the `video` endpoint's payload into a bare file name. Rejecting
* anything with a path separator (the pattern allows none) pins every read
* inside the plugin's videos directory.
*/
function readVideoName(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	const name$1 = payload.name;
	if (typeof name$1 !== "string" || !VIDEO_NAME_PATTERN.test(name$1)) throw new BadRequest("payload.name must be a bare .mp4 file name");
	return name$1;
}
/** Validate the usage/model catalog endpoints' optional force flag. */
function readForce(payload) {
	if (typeof payload !== "object" || payload === null) return false;
	const force = payload.force;
	if (force === void 0) return false;
	if (typeof force !== "boolean") throw new BadRequest("payload.force must be a boolean when present");
	return force;
}
/** Validate the session id both speed endpoints carry. */
function readSessionId(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	return readString(payload, "sessionId");
}
/** Validate a `proxySet` payload into a shape `ProxyInput` accepts. */
function readProxyInput(payload) {
	if (typeof payload !== "object" || payload === null) throw new BadRequest("payload must be an object");
	const record$1 = payload;
	if (typeof record$1.enabled !== "boolean") throw new BadRequest("payload.enabled must be a boolean");
	if (typeof record$1.url !== "string") throw new BadRequest("payload.url must be a string");
	let username;
	if (record$1.username !== void 0) {
		if (typeof record$1.username !== "string") throw new BadRequest("payload.username must be a string when present");
		username = record$1.username;
	}
	let password;
	if (record$1.password !== void 0) {
		if (record$1.password !== null && typeof record$1.password !== "string") throw new BadRequest("payload.password must be a string or null when present");
		password = record$1.password;
	}
	let bypass;
	if (record$1.bypass !== void 0) {
		if (!Array.isArray(record$1.bypass) || record$1.bypass.some((entry) => typeof entry !== "string")) throw new BadRequest("payload.bypass must be an array of strings when present");
		bypass = record$1.bypass;
	}
	return {
		enabled: record$1.enabled,
		url: record$1.url,
		...username === void 0 ? {} : { username },
		...password === void 0 ? {} : { password },
		...bypass === void 0 ? {} : { bypass }
	};
}
/** Validate a `proxyTest` payload (the destination URL and an optional draft). */
function readProxyTestPayload(payload) {
	if (typeof payload !== "object" || payload === null) return {};
	const record$1 = payload;
	const url = record$1.url;
	if (url === void 0 && record$1.proxy === void 0) return {};
	if (url !== void 0 && (typeof url !== "string" || url.length === 0)) throw new BadRequest("payload.url must be a non-empty string when present");
	let proxy;
	if (record$1.proxy !== void 0) {
		if (typeof record$1.proxy !== "object" || record$1.proxy === null) throw new BadRequest("payload.proxy must be an object when present");
		const draftRecord = record$1.proxy;
		if (typeof draftRecord.url !== "string" || draftRecord.url.length === 0) throw new BadRequest("payload.proxy.url must be a non-empty string");
		let username;
		if (draftRecord.username !== void 0) {
			if (typeof draftRecord.username !== "string") throw new BadRequest("payload.proxy.username must be a string when present");
			username = draftRecord.username;
		}
		let password;
		if (draftRecord.password !== void 0) {
			if (typeof draftRecord.password !== "string") throw new BadRequest("payload.proxy.password must be a string when present");
			password = draftRecord.password;
		}
		proxy = {
			url: draftRecord.url,
			...username === void 0 ? {} : { username },
			...password === void 0 ? {} : { password }
		};
	}
	return {
		...url === void 0 ? {} : { url },
		...proxy === void 0 ? {} : { proxy }
	};
}
async function dispatch(controller, speed, proxy, modelDefaults, endpoint, payload, signal, providerSettings, usageHistory) {
	switch (endpoint) {
		case "usageDashboard": {
			const input = readUsageDashboard(payload);
			if (usageHistory === void 0) throw new UsageUnavailable("usage history is unavailable");
			return ok(await usageHistory.usageDashboard(input));
		}
		case "accountUsage": {
			const input = readAccountUsage(payload);
			if (usageHistory === void 0) throw new UsageUnavailable("usage history is unavailable");
			return ok(await usageHistory.accountUsage(input));
		}
		case "clearUsageHistory": {
			const provider = readClearUsage(payload);
			if (usageHistory === void 0) throw new UsageUnavailable("usage history is unavailable");
			return ok(await usageHistory.clearUsageHistory(provider));
		}
		case "providerSettings":
			if (!providerSettings) throw new BadRequest("provider settings are unavailable");
			return ok(await providerSettings.get(readProvider(payload), readForce(payload)));
		case "setProviderSettings": {
			if (!providerSettings) throw new BadRequest("provider settings are unavailable");
			const provider = readProvider(payload);
			await providerSettings.set(provider, payload.settings);
			return ok({ ok: true });
		}
		case "getQuotaStrategy":
		case "setQuotaStrategy": {
			if (!providerSettings?.getQuotaStrategy || !providerSettings.setQuotaStrategy) throw new BadRequest("Quota settings are unavailable");
			const provider = payload?.provider === void 0 ? void 0 : readProvider(payload);
			if (endpoint === "setQuotaStrategy") {
				if (!isQuotaStrategy(payload?.strategy)) throw new BadRequest("Invalid quota strategy");
				await providerSettings.setQuotaStrategy(payload.strategy);
			}
			if (provider !== void 0) return ok({ strategy: providerSettings.getQuotaStrategy(provider) });
			return ok({ strategy: providerSettings.getQuotaStrategy() });
		}
		case "setGoogleOAuth": {
			if (!providerSettings?.setGoogleOAuth) throw new BadRequest("Google AI Ultra OAuth settings are unavailable");
			if (readProvider(payload) !== "google-ai-ultra") throw new BadRequest("Google AI Ultra OAuth settings require provider google-ai-ultra");
			const { clientId, clientSecret, clear } = payload;
			if (clear !== void 0 && typeof clear !== "boolean" || clientId !== void 0 && typeof clientId !== "string" || clientSecret !== void 0 && typeof clientSecret !== "string") throw new BadRequest("Invalid Google AI Ultra OAuth settings");
			await providerSettings.setGoogleOAuth({
				...typeof clientId === "string" ? { clientId } : {},
				...typeof clientSecret === "string" ? { clientSecret } : {},
				...clear === true ? { clear } : {}
			});
			return ok(providerSettings.googleOAuth?.() ?? {});
		}
		case "status": {
			const entries = await Promise.all(PROVIDER_IDS.map(async (provider) => [provider, await controller.status(provider).catch((error) => ({
				busy: false,
				accounts: [],
				detail: error instanceof Error ? error.message : String(error)
			}))]));
			return ok({ providers: Object.fromEntries(entries.map(([provider, status]) => {
				const displayName = providerSettings?.displayName?.(provider);
				const visibleModels = providerSettings?.visibleModels?.(provider);
				const quotaStrategy = providerSettings?.providerQuotaStrategy?.(provider);
				return [provider, {
					...status,
					...displayName ? { displayName } : {},
					...visibleModels === void 0 ? {} : { visibleModels },
					...quotaStrategy ? { quotaStrategy } : {},
					...provider === "google-ai-ultra" ? providerSettings?.googleOAuth?.() : {}
				}];
			})) });
		}
		case "login": {
			const provider = readProvider(payload);
			return ok(await controller.login(provider, readLoginMethod(payload, provider)));
		}
		case "manual": {
			const provider = readProvider(payload);
			await controller.manual(provider, readString(payload, "input"));
			return ok({ ok: true });
		}
		case "cancel":
			await controller.cancel(readProvider(payload));
			return ok({ ok: true });
		case "logout": {
			const provider = readProvider(payload);
			const revoke = payload.revoke;
			if (revoke !== void 0 && typeof revoke !== "boolean") throw new BadRequest("payload.revoke must be a boolean");
			const warning = await controller.logout(provider, readString(payload, "account"), provider === "google-ai-ultra" && revoke === true);
			return ok({
				ok: true,
				...warning ? { warning } : {}
			});
		}
		case "setDefault": {
			const provider = readProvider(payload);
			await controller.setDefault(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "usage": {
			const provider = readProvider(payload);
			return ok(await controller.usage(provider, readString(payload, "account"), signal, readForce(payload)));
		}
		case "prepareReset":
			if (!controller.prepareReset) throw new BadRequest("Reset redemption unavailable");
			return ok(await controller.prepareReset(readString(payload, "account"), signal));
		case "consumeReset":
			if (!controller.consumeReset) throw new BadRequest("Reset redemption unavailable");
			await controller.consumeReset(readString(payload, "account"), readString(payload, "ticket"), signal);
			return ok({ ok: true });
		case "image": return ok(await controller.readImage(readImageRef(payload), signal));
		case "video": return ok(await controller.readVideo(readVideoName(payload), signal));
		case "poolAccount": {
			const sessionId = readSessionId(payload);
			const provider = readProvider(payload);
			const model = readString(payload, "model");
			if (model.startsWith(ACCOUNT_MODEL_PREFIX) || model.startsWith(POOL_MODEL_PREFIX)) return ok({ label: null });
			return ok({ label: await providerSettings?.poolAccount?.(sessionId, provider, model) ?? null });
		}
		case "speed": return ok(await speed.speed(readSessionId(payload), payload.model === void 0 ? void 0 : readString(payload, "model")));
		case "setSpeed":
			await speed.setSpeed(readSessionId(payload), readSpeedTier(payload), payload.model === void 0 ? void 0 : readString(payload, "model"));
			return ok({ ok: true });
		case "proxyGet":
			if (proxy === void 0) throw new BadRequest("proxy configuration is unavailable");
			return ok(await proxy.get());
		case "proxySet":
			if (proxy === void 0) throw new BadRequest("proxy configuration is unavailable");
			return ok(await proxy.set(readProxyInput(payload)));
		case "proxyTest":
			if (proxy === void 0) throw new BadRequest("proxy configuration is unavailable");
			return ok(await proxy.test(readProxyTestPayload(payload)));
		case "modelDefaults":
			if (modelDefaults === void 0) throw new BadRequest("model defaults are unavailable");
			return ok(await modelDefaults.catalog(readForce(payload)));
		case "setModelDefault":
			if (modelDefaults === void 0) throw new BadRequest("model defaults are unavailable");
			{
				const input = readModelDefaultInput(payload);
				await modelDefaults.set(input.provider, input.model, input.effort);
			}
			return ok({ ok: true });
		default: throw new BadRequest(`unknown /subscriptions-auth endpoint "${endpoint}"`);
	}
}
/**
* Register the `/subscriptions-auth` RPC channel when a host connection exists.
* @param ctx - the plugin context (headless profiles have no `connection`).
* @param controller - the auth operations backing the endpoints.
* @param speed - the per-session speed-tier state backing the Speed toggle.
* @param proxy - optional proxy-config controller backing `proxyGet`/`proxySet`/`proxyTest`.
* @param modelDefaults - optional per-model default-effort state backing `modelDefaults`/`setModelDefault`.
* @param usageHistory - optional usage reader backing `accountUsage`/`clearUsageHistory`.
*/
function registerAuthRpc(ctx, controller, speed, proxy = void 0, modelDefaults = void 0, providerSettings = void 0, usageHistory = void 0) {
	ctx.inject(["connection"], (ctx$1) => {
		const connection = ctx$1.get("connection");
		const handler = async (endpoint, payload, signal) => {
			try {
				return await dispatch(controller, speed, proxy, modelDefaults, endpoint, payload, signal, providerSettings, usageHistory);
			} catch (error) {
				return failure(error);
			}
		};
		const register = connection.fetch.register;
		for (const endpoint of SUBSCRIPTIONS_AUTH_ENDPOINTS) ctx$1.effect(() => register(fetchRouteFor(endpoint, handler)), `dsh-plugin-subscriptions: /api/${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint} route`);
	});
}

//#endregion
//#region src/model-defaults.ts
/** Absolute path of the defaults file. */
function modelDefaultsFilePath() {
	return dshHomePath("plugins", "subscriptions", "model-defaults.json");
}
const EMPTY = Object.freeze({});
/** In-memory snapshot read by every consumer (adapters, RPC). */
let current = EMPTY;
/** One lazy load of the on-disk file (read once per process). */
let ready;
/** Last load failure, surfaced to callers that care; defaults stay empty. */
let loadError;
/**
* Serialises every write: the read-modify-write sequence must not interleave,
* or a fast second save would compute its snapshot from the stale `current`
* and silently drop the first update (the UI disables only the row being
* saved, so overlaps are reachable).
*/
let writeChain = Promise.resolve();
/**
* Validate one persisted provider section: a string→string map, or undefined.
* Malformed *entries* are skipped, not the whole section: one bad value (a
* hand edit losing its quotes) must not silently un-configure every model in
* that provider. What was dropped is reported so the caller can surface it
* instead of the loss disappearing.
*/
function sanitizeProvider(value, dropped) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const entries = {};
	for (const [model, effort] of Object.entries(value)) {
		if (typeof effort !== "string" || effort.length === 0) {
			dropped.push(model);
			continue;
		}
		entries[model] = effort;
	}
	if (Object.keys(entries).length === 0) return void 0;
	return Object.freeze(entries);
}
/** Validate the raw document: only known providers, malformed sections dropped. */
function sanitizeDefaults(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {
		defaults: EMPTY,
		dropped: []
	};
	const record$1 = value;
	const result = {};
	const dropped = [];
	for (const provider of PROVIDER_IDS) {
		const section = sanitizeProvider(record$1[provider], dropped);
		if (section !== void 0) result[provider] = section;
	}
	return {
		defaults: Object.freeze(result),
		dropped
	};
}
/** Read and validate the on-disk file; a missing file reads as empty. */
async function loadFile(path) {
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return EMPTY;
		throw error;
	}
	try {
		const { defaults, dropped } = sanitizeDefaults(parseJsonText(text));
		if (dropped.length > 0) loadError = /* @__PURE__ */ new Error(`subscriptions model defaults: ${dropped.length} malformed entr${dropped.length === 1 ? "y" : "ies"} skipped (${dropped.join(", ")}); fix or delete the file`);
		return defaults;
	} catch {
		throw new Error(`subscriptions model defaults at ${path} are not valid JSON; fix or delete the file`);
	}
}
/** Resolve the module state once from disk; failures leave the defaults empty. */
async function ensureReady() {
	ready ??= loadFile(modelDefaultsFilePath()).then((loaded) => {
		current = loaded;
	}, (error) => {
		loadError = error;
		current = EMPTY;
	});
	return ready;
}
/** Persist a snapshot atomically with owner-only permissions. */
async function atomicPersist(defaults, path) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(defaults, null, 2), { mode: 384 });
		await chmod(tmp, 384);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}
let persistDefaults = atomicPersist;
/**
* Clone one provider section, or undefined when nothing is configured for it.
* The clone is prototype-less: model ids are provider-supplied catalog data
* used as object keys, and consumers index the section directly (the RPC
* catalog in index.ts does), so an id like `toString` would otherwise yield an
* inherited *function* where a string is declared.
*/
function sectionOf(defaults, provider) {
	const section = defaults[provider];
	if (section === void 0) return void 0;
	return Object.assign(Object.create(null), section);
}
/**
* Ready the defaults store.
* @internal Exported for tests; index.ts calls it at apply time so every
* later synchronous read sees the persisted state.
*/
async function loadModelDefaults() {
	await ensureReady();
}
/**
* The configured default effort for one model, or undefined when none (the
* picker then follows the provider's own default).
* @internal Exported for the adapters' `defaultEffortOf` options.
*/
function defaultEffortOf(provider, model) {
	const section = current[provider];
	if (section === void 0) return void 0;
	return Object.prototype.hasOwnProperty.call(section, model) ? section[model] : void 0;
}
/**
* Set or clear one model's configured default effort, then persist. The
* memory snapshot updates only after the atomic write succeeds, so a failed
* write never leaves the live state ahead of the file.
* @param provider - the subscription provider route.
* @param model - the wire model id.
* @param effort - the effort id, or undefined to clear the override.
*/
function setDefaultEffort(provider, model, effort) {
	const run = writeChain.then(async () => {
		await ensureReady();
		const section = { ...sectionOf(current, provider) ?? {} };
		if (effort === void 0) delete section[model];
		else section[model] = effort;
		const next = { ...current };
		if (Object.keys(section).length === 0) delete next[provider];
		else next[provider] = Object.freeze(section);
		const frozen = Object.freeze(next);
		await persistDefaults(frozen, modelDefaultsFilePath());
		current = frozen;
	});
	writeChain = run.catch(() => void 0);
	return run;
}

//#endregion
//#region src/providers/catalog-refresh.ts
/** Model catalogs refresh at startup, then one hour after each run completes. */
const CATALOG_REFRESH_INTERVAL_MS = 60 * 6e4;
/** Start a non-overlapping, disposable loop; failures wait for the next interval. */
function startCatalogRefresh(refresh, onError = () => {}) {
	const controller = new AbortController();
	let timer;
	const run = async () => {
		if (controller.signal.aborted) return;
		try {
			await refresh(controller.signal);
		} catch (error) {
			if (!controller.signal.aborted) onError(error);
		} finally {
			if (!controller.signal.aborted) {
				timer = setTimeout(() => {
					run();
				}, CATALOG_REFRESH_INTERVAL_MS);
				timer.unref();
			}
		}
	};
	run();
	return () => {
		controller.abort();
		if (timer !== void 0) clearTimeout(timer);
	};
}

//#endregion
//#region src/translate/anthropic.ts
/**
* The Claude Code identity block. The subscription endpoint rejects requests
* that do not present as Claude Code, so this block is REQUIRED as the first
* system entry on every request.
*/
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
/** Tags wrapping a mid-conversation system message where it sits in the history. */
const SYSTEM_REMINDER_OPEN = "<system-reminder>";
const SYSTEM_REMINDER_CLOSE = "</system-reminder>";
/**
* How far apart consecutive message breakpoints sit, in content blocks.
*
* A breakpoint looks back at most 20 blocks for an entry an earlier request
* wrote, so marks must stay closer than that: one agentic turn can append a
* dozen tool_use/tool_result blocks at once, and a single trailing mark would
* silently fall out of range and rebuild the whole prefix.
*/
const CACHE_BLOCK_STRIDE = 15;
/**
* Message breakpoints per request. Anthropic allows four in total and the
* last `system` block takes the fourth, so three are left for the history —
* enough to tolerate a turn appending roughly {@link CACHE_BLOCK_STRIDE} × 3
* blocks before a read is lost.
*/
const MESSAGE_CACHE_BREAKPOINTS = 3;
/** The API default; a marker at this TTL carries no `ttl` field at all. */
const DEFAULT_PROMPT_CACHE_TTL = "5m";
/**
* Build one `cache_control` marker.
*
* Five minutes is spelled by omitting `ttl`, so a request that does not opt in
* stays byte-identical to what earlier releases sent.
* @param ttl - cache lifetime; defaults to five minutes.
* @returns a fresh marker object (callers attach it to one block each).
*/
function cacheControl(ttl = DEFAULT_PROMPT_CACHE_TTL) {
	return ttl === "1h" ? {
		type: "ephemeral",
		ttl: "1h"
	} : { type: "ephemeral" };
}
/** Harness text standing in for a `redacted_thinking` block, which carries no readable reasoning. */
const REDACTED_THINKING_TEXT = "[Reasoning redacted]";
/** A short, stable identity for one thinking block's signature or redacted payload. */
function replayDigest(opaque) {
	return createHash("sha256").update(opaque, "utf8").digest("base64url").slice(0, 22);
}
/** JSON with object keys sorted, so equal content always hashes equally. */
function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const record$1 = value;
		return `{${Object.keys(record$1).sort().filter((key) => record$1[key] !== void 0).map((key) => `${JSON.stringify(key)}:${canonicalJson(record$1[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}
/** A wire block as the prefix check sees it: cache markers are not part of the prefix. */
function prefixView(block) {
	if (!("cache_control" in block)) return block;
	const { cache_control: _marker,...rest } = block;
	return rest;
}
/** Whether a wire block is a thinking block, which Anthropic does not accept a `cache_control` on. */
function isThinkingBlock(block) {
	return block.type === "thinking" || block.type === "redacted_thinking";
}
/**
* Digest of the request-level part of every thinking block's prefix: the
* `system` blocks, and the `tools` compared as a set (their order does not
* matter to the check), without cache markers.
* @param system - the request's `system` blocks.
* @param tools - the request's `tools`, when it sends any.
* @returns the digest each message-level prefix digest starts from.
*/
function requestBaseDigest(system, tools = []) {
	const set = tools.map((tool) => canonicalJson(prefixView(tool))).sort();
	return createHash("sha256").update(canonicalJson(system.map(prefixView))).update(`\u0000${set.join("\0")}`).digest("base64url");
}
/** A running prefix digest: the request base, then each non-thinking block with its role. */
function prefixHash(base) {
	return createHash("sha256").update(base);
}
function hashBlock(hash, role, block) {
	hash.update(`\u0001${role}\u0000${canonicalJson(prefixView(block))}`);
}
function prefixDigest(hash) {
	return hash.copy().digest("base64url").slice(0, 32);
}
/**
* The wire block an assistant message's non-reasoning block is sent as;
* undefined for blocks the Messages API does not accept there.
* @param toolId - the id a tool call is sent with: {@link anthropicToolIds}
* in a request, the stored id where the response-content digest is taken.
*/
function assistantWireBlock(block, toolId) {
	switch (block.type) {
		case "text": return {
			type: "text",
			text: block.text
		};
		case "tool-call": return {
			type: "tool_use",
			id: toolId(String(block.id)),
			name: block.name,
			input: parseToolInput(block.arguments)
		};
		case "image": return "dataBase64" in block ? {
			type: "image",
			source: {
				type: "base64",
				media_type: block.mediaType,
				data: block.dataBase64
			}
		} : void 0;
		default: return;
	}
}
/**
* Digest of one assistant response's non-thinking content in wire form. A
* thinking block that follows text or a tool call of its own response is bound
* to that content too, so replay also requires the stored response to be
* unchanged.
*/
function responseContentDigest(blocks) {
	const hash = createHash("sha256");
	for (const block of blocks) {
		const wire = assistantWireBlock(block, (id) => id);
		if (wire !== void 0) hash.update(`${canonicalJson(wire)}\u0000`);
	}
	return hash.digest("base64url").slice(0, 22);
}
/** Read the stored replay metadata of a history: responses of the request's own route and model only. */
function replayHistory(messages, replay) {
	const history = {
		responses: [],
		candidates: [],
		responseOf: /* @__PURE__ */ new Map(),
		slots: /* @__PURE__ */ new Map()
	};
	if (replay === void 0) return history;
	for (const [messageIndex, message] of messages.entries()) {
		if (message.role !== "assistant") continue;
		const source = message.source;
		if (source?.kind !== "model" || source.provider !== replay.provider || source.model !== replay.model) continue;
		const state = source.replayState;
		if (state === null || typeof state !== "object") continue;
		const envelope = state;
		const response = envelope.response;
		if (response === null || typeof response !== "object" || response.kind !== "anthropic" || response.version !== 2) continue;
		const entries = envelope.blocks;
		if (!Array.isArray(entries) || entries.length !== message.content.length) continue;
		const binding = {
			...typeof response.prefix === "string" ? { prefix: response.prefix } : {},
			...response.prev === null || typeof response.prev === "string" ? { prev: response.prev } : {},
			...response.reset === true ? { reset: true } : {}
		};
		const index = history.responses.push({
			binding,
			contentIntact: typeof response.content === "string" && response.content === responseContentDigest(message.content)
		}) - 1;
		history.responseOf.set(messageIndex, index);
		let predecessor = binding.prev;
		const slots = /* @__PURE__ */ new Map();
		for (const [position, block] of message.content.entries()) {
			if (block.type !== "reasoning") continue;
			const entry = entries[position];
			let wire;
			let digest;
			if (entry !== null && typeof entry === "object" && typeof entry.redactedData === "string" && entry.redactedData.length > 0) {
				wire = {
					type: "redacted_thinking",
					data: entry.redactedData
				};
				digest = replayDigest(entry.redactedData);
			} else if (entry !== null && typeof entry === "object" && typeof entry.signature === "string" && entry.signature.length > 0) {
				wire = {
					type: "thinking",
					thinking: block.text,
					signature: entry.signature
				};
				digest = replayDigest(entry.signature);
			}
			if (wire !== void 0 && digest !== void 0 && predecessor !== void 0) slots.set(position, history.candidates.push({
				block: wire,
				digest,
				predecessor,
				response: index
			}) - 1);
			predecessor = digest;
		}
		if (slots.size > 0) history.slots.set(messageIndex, slots);
	}
	return history;
}
/**
* Pick the thinking blocks to send.
*
* The API accepts a replayed block only when its prefix is what it was when the
* block was produced, and when the thinking block sent right before it is the
* one it followed. The blocks kept must be an unbroken run of the original
* sequence: the oldest or the newest may be left out, a middle one may not,
* and one left out must stay out, because later blocks were produced without
* it. So the run starts at the newest block whose prefix still matches and
* follows each block's recorded predecessor backwards, stopping at the first
* block that is missing, changed, or older than a refusal.
* @returns the candidate indexes to send.
*/
function selectThinking(history, replay) {
	const chosen = /* @__PURE__ */ new Set();
	if (replay === void 0 || replay.disabled === true) return chosen;
	let barrier = -1;
	for (const [index, response] of history.responses.entries()) if (response.binding.reset === true) barrier = index;
	const usable = (index) => {
		const candidate = history.candidates[index];
		const response = history.responses[candidate.response];
		return candidate.response >= barrier && response.contentIntact && response.binding.prefix !== void 0 && response.binding.prefix === response.prefixHere;
	};
	let at = -1;
	for (let index = history.candidates.length - 1; index >= 0; index--) if (usable(index)) {
		at = index;
		break;
	}
	while (at >= 0) {
		chosen.add(at);
		const predecessor = history.candidates[at].predecessor;
		if (predecessor === null) break;
		let previous = -1;
		for (let earlier = at - 1; earlier >= 0; earlier--) if (history.candidates[earlier].digest === predecessor) {
			previous = earlier;
			break;
		}
		at = previous !== -1 && usable(previous) ? previous : -1;
	}
	return chosen;
}
/**
* Whether an HTTP failure is the API refusing a replayed thinking block:
* ``messages.N.content.M: Invalid `signature` in `thinking` block`` (a
* signature it cannot verify, or one bound to a different prefix) or an
* invalid `redacted_thinking` payload. Resending the same body fails the same
* way; dropping the replayed thinking does not.
*/
function isRefusedThinkingError(error) {
	return error.failure.status === 400 && /Invalid `(?:signature|data)` in `(?:redacted_)?thinking` block/.test(error.message);
}
/** Preserve native image blocks, retaining the existing text-only wire shape. */
function toolResultContent(block) {
	if (!block.content.some((part) => part.type === "image" && "dataBase64" in part)) return block.content.map((part) => part.type === "text" ? part.text : "").join("");
	const content = [];
	for (const part of block.content) {
		if (part.type === "text" && part.text.length > 0) content.push({
			type: "text",
			text: part.text
		});
		if (part.type === "image" && "dataBase64" in part) content.push({
			type: "image",
			source: {
				type: "base64",
				media_type: part.mediaType,
				data: part.dataBase64
			}
		});
	}
	return content;
}
/** Parse a tool call's raw JSON arguments into Anthropic's object-shaped `input`. */
function parseToolInput(raw) {
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
		return {};
	} catch {
		return {};
	}
}
/**
* The ids the Messages API accepts in `tool_use.id` and
* `tool_result.tool_use_id`. Any other id is refused with HTTP 400:
* ``messages.N.content.M.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'``.
*/
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/;
/** Longest id {@link generatedToolId} builds; Anthropic's own ids are shorter. */
const GENERATED_TOOL_ID_MAX_LENGTH = 64;
/** Base64url digest characters closing a generated id (96 bits). */
const GENERATED_TOOL_ID_DIGEST = 16;
/** The call id a tool-role message answers: its own correlation field, else the call its source names. */
function toolMessageCallId(message) {
	return message.toolCallId ?? message.tool_call_id ?? (message.source?.kind === "tool" ? String(message.source.callId) : void 0);
}
/**
* The accepted id sent for a refused one: the original with every run of
* refused characters replaced by `_`, cut short, then a digest of the whole
* original. It stays readable next to the history, uses only accepted
* characters (base64url included), and depends on nothing but the original
* and the attempt. Requests already sent depend on this exact form: a change
* rewrites the cached prefix and drops recorded thinking of switched sessions.
* @param id - the stored id, which the API refuses.
* @param attempt - 0, or how many candidates were already taken in this request.
*/
function generatedToolId(id, attempt) {
	const digest = createHash("sha256").update(attempt === 0 ? id : `${attempt}\u0000${id}`).digest("base64url");
	return `${id.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, GENERATED_TOOL_ID_MAX_LENGTH - GENERATED_TOOL_ID_DIGEST - 1)}_${digest.slice(0, GENERATED_TOOL_ID_DIGEST)}`;
}
/**
* The wire id of every tool call and tool result in one request.
*
* A session can switch providers, so its history can hold calls another
* route produced, with ids the Messages API refuses: the OpenAI Codex route
* records `call_…|fc_…`. Such ids are rewritten here, in the request only;
* the stored history keeps its own.
*
* - An accepted id is sent verbatim, so a request whose ids are all accepted
*   is byte-identical to one built without this step.
* - A refused id becomes {@link generatedToolId}. Its first candidate depends
*   only on the original, so every request of a session sends the same id and
*   the cached prefix and the thinking prefix check keep matching. Only a later
*   call already holding that exact candidate (a 96-bit digest match) moves
*   it: one cache miss, never a refused request.
* - No two ids share a wire id: every accepted id is reserved first, and a
*   generated id already taken is derived again. A call and the results that
*   answer it carry the same stored id, so they stay paired whichever history
*   format names the call.
* @param messages - the request's messages.
* @returns the wire id of a stored tool-call id.
*/
function anthropicToolIds(messages) {
	const stored = /* @__PURE__ */ new Set();
	for (const message of messages) {
		const answered = message.role === "tool" ? toolMessageCallId(message) : void 0;
		if (answered !== void 0) stored.add(answered);
		for (const block of message.content) if (block.type === "tool-call") stored.add(String(block.id));
		else if (block.type === "tool-result") stored.add(String(block.toolCallId));
	}
	const taken = new Set([...stored].filter((id) => ANTHROPIC_TOOL_ID.test(id)));
	const generated = /* @__PURE__ */ new Map();
	for (const id of stored) {
		if (ANTHROPIC_TOOL_ID.test(id)) continue;
		let attempt = 0;
		let wire = generatedToolId(id, attempt);
		while (taken.has(wire)) wire = generatedToolId(id, ++attempt);
		taken.add(wire);
		generated.set(id, wire);
	}
	return (id) => generated.get(id) ?? id;
}
/**
* Move a user message's `tool_result` blocks into one contiguous run at the
* front, preserving the relative order of both groups.
*
* Anthropic answers every `tool_use` against the blocks that *lead* the next
* message, so a block of any other kind before or between the results reads
* as a call left unanswered and the request is rejected. The harness merges
* everything queued for one user turn into a single message, and a parallel
* tool batch arrives as one result message per call, so any context spliced
* mid-batch lands between two results. Restoring the run here keeps that
* independent of delivery order. Order *among* the results does not matter.
* @param message - one assembled user message, reordered in place.
*/
function leadWithToolResults(message) {
	const firstOther = message.content.findIndex((block) => block.type !== "tool_result");
	if (firstOther === -1) return;
	if (!message.content.slice(firstOther).some((block) => block.type === "tool_result")) return;
	message.content = [...message.content.filter((block) => block.type === "tool_result"), ...message.content.filter((block) => block.type !== "tool_result")];
}
/**
* Index of the first non-system message; `messages.length` when every message
* is a system one.
*
* A system message before the conversation starts is the operator's opening
* instruction and belongs in the `system` slot. One that arrives later is
* mid-conversation context, and hoisting it into `system` would move bytes in
* front of the whole history — invalidating every cached turn behind it — so
* it stays where it is, as a reminder block in `messages`.
* @param messages - ordered conversation messages.
* @returns the boundary index separating the two.
*/
function conversationStart(messages) {
	const index = messages.findIndex((message) => message.role !== "system");
	return index === -1 ? messages.length : index;
}
/**
* Convert harness messages into Anthropic messages. Consecutive same-role
* messages merge into one message with multiple content blocks; tool results
* arrive as user messages with `tool_result` blocks, which a merged user
* message keeps in one leading run ({@link leadWithToolResults}); system-role
* messages before the conversation starts are handled by
* {@link toAnthropicSystem} and skipped here, while a later one rides in
* place as a user-role `<system-reminder>` block.
* Images must arrive pre-resolved ({@link TranslatableMessage}); an
* unresolved ImageBlock is skipped because its bytes are unreachable here.
*
* Reasoning blocks are replayed as signed `thinking` / `redacted_thinking`
* blocks, in their original position, only for responses of the request's
* own route and model whose binding still holds ({@link selectThinking}):
* the prefix each was produced after is computed here from the request being
* built, so a changed system prompt, tool set or earlier message drops the
* thinking that depended on it while the rest of the history is sent as before.
*
* Tool-call ids the Messages API refuses, such as the OpenAI Codex route's
* `call_…|fc_…`, go out in an accepted form that is the same on every request
* ({@link anthropicToolIds}); accepted ids and the stored history are unchanged.
* @param messages - ordered conversation messages with resolved images.
* @param replay - the request's route, model and request-level prefix;
* omitted, no reasoning is replayed.
* @returns the messages and the binding the response to them must record.
*/
function assembleAnthropicMessages(messages, replay) {
	const history = replayHistory(messages, replay);
	const toolId = anthropicToolIds(messages);
	const out = [];
	/** Placeholder object of each candidate, so the final position is known before choosing. */
	const placeholders = /* @__PURE__ */ new Map();
	const start = conversationStart(messages);
	for (const [index, message] of messages.entries()) {
		if (message.role === "system" && index < start) continue;
		const role = message.role === "assistant" ? "assistant" : "user";
		const blocks = [];
		if (message.role === "tool") {
			const id = toolMessageCallId(message);
			if (id === void 0) throw new LlmError("tool result has no call id", "INVALID_REQUEST");
			blocks.push({
				type: "tool_result",
				tool_use_id: toolId(id),
				content: toolResultContent({
					type: "tool-result",
					toolCallId: ToolCallId(id),
					content: message.content
				}),
				...message.isError === true ? { is_error: true } : {}
			});
			const last$1 = out[out.length - 1];
			if (last$1?.role === "user") last$1.content.push(...blocks);
			else out.push({
				role: "user",
				content: blocks
			});
			continue;
		}
		const slots = history.slots.get(index);
		for (const [position, block] of message.content.entries()) switch (block.type) {
			case "reasoning": {
				const candidate = slots?.get(position);
				if (candidate !== void 0) {
					const placeholder = { type: "thinking" };
					placeholders.set(placeholder, candidate);
					blocks.push(placeholder);
				}
				break;
			}
			case "text":
				blocks.push({
					type: "text",
					text: message.role === "system" ? `${SYSTEM_REMINDER_OPEN}${block.text}${SYSTEM_REMINDER_CLOSE}` : block.text
				});
				break;
			case "tool-call":
				blocks.push(role === "assistant" ? assistantWireBlock(block, toolId) : {
					type: "text",
					text: `[tool call ${block.name}: ${block.arguments}]`
				});
				break;
			case "tool-result":
				blocks.push({
					type: "tool_result",
					tool_use_id: toolId(String(block.toolCallId)),
					content: toolResultContent(block),
					...block.isError === true ? { is_error: true } : {}
				});
				break;
			case "image":
				if ("dataBase64" in block) blocks.push({
					type: "image",
					source: {
						type: "base64",
						media_type: block.mediaType,
						data: block.dataBase64
					}
				});
				break;
			default: break;
		}
		if (blocks.length === 0) continue;
		const response = history.responseOf.get(index);
		const last = out[out.length - 1];
		if (last !== void 0 && last.role === role) last.content.push(...blocks);
		else {
			if (response !== void 0) history.responses[response].wireMessage = out.length;
			out.push({
				role,
				content: blocks
			});
		}
	}
	for (const message of out) if (message.role === "user") leadWithToolResults(message);
	let working = out.map((message) => ({
		role: message.role,
		content: message.content,
		responses: []
	}));
	for (const [responseIndex, response] of history.responses.entries()) if (response.wireMessage !== void 0) working[response.wireMessage].responses.push(responseIndex);
	let chosen = /* @__PURE__ */ new Set();
	let hash = prefixHash(replay?.base ?? "");
	for (;;) {
		hash = prefixHash(replay?.base ?? "");
		for (const response of history.responses) delete response.prefixHere;
		for (const message of working) {
			const digest = prefixDigest(hash);
			for (const responseIndex of message.responses) history.responses[responseIndex].prefixHere = digest;
			hash.update(`\u0002${message.role}`);
			for (const block of message.content) if (!placeholders.has(block)) hashBlock(hash, message.role, block);
		}
		chosen = selectThinking(history, replay);
		let droppedEmpty = false;
		const next = [];
		for (const message of working) {
			if (message.content.filter((block) => {
				const candidate = placeholders.get(block);
				return candidate === void 0 || chosen.has(candidate);
			}).length === 0) {
				droppedEmpty = true;
				continue;
			}
			const previous = next[next.length - 1];
			if (previous !== void 0 && previous.role === message.role) {
				previous.content.push(...message.content);
				if (previous.role === "user") leadWithToolResults(previous);
			} else next.push({
				role: message.role,
				content: message.content,
				responses: message.responses
			});
		}
		if (!droppedEmpty) break;
		working = next;
	}
	let prev = null;
	let replayed = 0;
	return {
		messages: working.map((message) => ({
			role: message.role,
			content: message.content.flatMap((block) => {
				const candidate = placeholders.get(block);
				if (candidate === void 0) return [block];
				if (!chosen.has(candidate)) return [];
				replayed += 1;
				prev = history.candidates[candidate].digest;
				return [history.candidates[candidate].block];
			})
		})),
		binding: {
			prefix: prefixDigest(hash),
			prev: replay?.disabled === true ? null : prev,
			...replay?.disabled === true ? { reset: true } : {}
		},
		replayedThinking: replayed
	};
}
/**
* Mark the conversation's cache breakpoints in place: the last content block,
* then one every {@link CACHE_BLOCK_STRIDE} blocks backwards, {@link
* MESSAGE_CACHE_BREAKPOINTS} in total.
*
* The history is append-only, so the block one request marks last is
* byte-identical in the next — that entry is what the next request reads.
* Marks are counted across the flattened block sequence, not per message,
* because the lookback window Anthropic walks counts blocks the same way.
*
* Anthropic rejects a `cache_control` on a `thinking` or `redacted_thinking`
* block (HTTP 400), so a mark that would land on one moves to the nearest
* earlier block that can carry it; the prefix it caches still includes the
* thinking block, which the next mark's lookback spans either way.
* @param messages - assembled Anthropic messages, marked in place.
* @param ttl - cache lifetime for every mark; defaults to five minutes.
*/
function markMessageCache(messages, ttl) {
	const blocks = messages.flatMap((message) => message.content);
	let floor = blocks.length;
	for (let mark = 0; mark < MESSAGE_CACHE_BREAKPOINTS; mark++) {
		let at = Math.min(blocks.length - 1 - mark * CACHE_BLOCK_STRIDE, floor - 1);
		while (at >= 0 && isThinkingBlock(blocks[at])) at -= 1;
		if (at < 0) return;
		blocks[at].cache_control = cacheControl(ttl);
		floor = at;
	}
}
/**
* Build the Anthropic `system` array: the mandatory Claude Code identity
* block, then the explicit system prompt, then any system-role messages.
* @param system - explicit system prompt, when set.
* @param messages - conversation messages; the system-role text preceding the
* conversation is appended, and a later one is left to {@link toAnthropicMessages}.
* @param ttl - cache lifetime for the tools+system mark; defaults to five minutes.
* @returns the system content blocks.
*/
function toAnthropicSystem(system, messages, ttl) {
	const blocks = [{
		type: "text",
		text: CLAUDE_CODE_IDENTITY
	}];
	if (system !== void 0 && system.length > 0) blocks.push({
		type: "text",
		text: system
	});
	const history = messages ?? [];
	for (const message of history.slice(0, conversationStart(history))) for (const block of message.content) if (block.type === "text") blocks.push({
		type: "text",
		text: block.text
	});
	blocks[blocks.length - 1].cache_control = cacheControl(ttl);
	return blocks;
}
/**
* Map harness tool schemas to Anthropic tools, in name order.
*
* `tools` renders at position 0 of the cached prefix, so any reordering
* invalidates every cache entry behind it — `system` and the whole
* conversation included. Registration order belongs to the caller and plugin
* load order can differ between processes, so the wire order is fixed here
* instead. Anthropic selects a tool by name; the array order carries nothing.
* @param tools - tool schemas from the request.
* @returns Anthropic `tools` array entries, ordered by tool name.
*/
function toAnthropicTools(tools) {
	return [...tools].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0).map((tool) => ({
		name: tool.name,
		description: tool.description,
		input_schema: tool.parameters
	}));
}
/** Name of the server-side tool search tool this adapter adds (regex variant). */
const TOOL_SEARCH_TOOL_NAME = "tool_search_tool_regex";
/** Version tag of the regex tool search tool, as documented for the Messages API. */
const TOOL_SEARCH_TOOL_TYPE = "tool_search_tool_regex_20251119";
/**
* Whether a tool name matches one `claudeDeferTools` pattern. A pattern is a
* literal name, or a literal prefix followed by a single trailing `*`
* (`mcp__*`); a bare `*` matches everything. Nothing else is a wildcard, so
* a pattern can never be a regular expression a model or a config typo could
* turn into something unexpected.
* @param name - tool name.
* @param pattern - one configured pattern.
* @returns true when the pattern covers the name.
*/
function matchesDeferPattern(name$1, pattern) {
	if (pattern.length === 0) return false;
	if (pattern.endsWith("*")) return name$1.startsWith(pattern.slice(0, -1));
	return name$1 === pattern;
}
/**
* Like {@link toAnthropicTools}, with deferred loading and the tool search
* tool added. A tool is deferred when DSH marked it (`deferLoading`) or when
* its name matches one of `deferPatterns`.
*
* The API rejects a request in which every tool is deferred, but the search
* tool is itself a loaded tool, so deferring every other tool is valid
* (verified against the endpoint). It is added only when something is
* actually deferred; otherwise the output equals {@link toAnthropicTools}.
* The API also rejects `cache_control` on a deferred tool: this function never
* adds one, and the request body places its cache mark on `system`. The wire
* order stays name-sorted for the existing cache-prefix reason, with the
* search tool first so that the deferred set never moves a loaded tool.
* @param tools - tool schemas from the request.
* @param options - defer rule.
* @returns Anthropic `tools` array entries.
*/
function toAnthropicToolsDeferred(tools, options) {
	const isDeferred = (tool) => tool.deferLoading === true || options.deferPatterns.some((pattern) => matchesDeferPattern(tool.name, pattern));
	const deferred = tools.filter(isDeferred);
	if (deferred.length === 0) return toAnthropicTools(tools);
	const deferredNames = new Set(deferred.map((tool) => tool.name));
	return [{
		type: TOOL_SEARCH_TOOL_TYPE,
		name: TOOL_SEARCH_TOOL_NAME
	}, ...toAnthropicTools(tools).map((entry) => deferredNames.has(entry.name) ? {
		...entry,
		defer_loading: true
	} : entry)];
}
/** The replay entry one closed block contributes to the finish envelope. */
function blockReplay(block) {
	if (block.kind !== "reasoning") return {};
	if (block.redactedData !== void 0 && block.redactedData.length > 0) return { redactedData: block.redactedData };
	if (block.signature !== void 0 && block.signature.length > 0) return { signature: block.signature };
	return {};
}
/** Assemble the final ContentBlock for one open block. */
function closeBlock$1(block) {
	switch (block.kind) {
		case "text": return {
			type: "text",
			text: block.text
		};
		case "reasoning": return {
			type: "reasoning",
			text: block.text
		};
		case "tool-call": return {
			type: "tool-call",
			id: ToolCallId(block.callId),
			name: block.name ?? "",
			arguments: block.text
		};
	}
}
/**
* Classify an Anthropic `error` event into a thrown LlmError.
* @param error - the wire error object.
* @returns the mapped error.
*/
function anthropicFailure(error) {
	const type = error?.type ?? "unknown_error";
	const message = error?.message ?? `Anthropic reported ${type}`;
	if (type === "invalid_request_error" && /prompt is too long/i.test(message)) return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE);
	if (type === "rate_limit_error") return new LlmError(message, "RATE_LIMIT");
	if (type === "authentication_error") return new LlmError(message, "AUTH");
	return new LlmError(message, "SERVER");
}
/**
* Push-model Anthropic SSE translator: feed each parsed event object to
* {@link push} and collect the emitted harness StreamChunks. Block indexes
* are allocated in first-seen order; `usage` is emitted before the terminal
* `finish`, and nothing is emitted after it. `error` events throw
* {@link LlmError}.
*/
var AnthropicStreamTranslator = class {
	blocks = /* @__PURE__ */ new Map();
	/** Replay entry per emitted block, by harness index. */
	replay = [];
	/** Each emitted block, by harness index, for the response-content digest. */
	emitted = [];
	/** Set once any block carries a signature or redacted payload worth replaying. */
	sawSignedThinking = false;
	nextIndex = 0;
	/**
	* @param binding - what the request this response answers is bound to
	* ({@link assembleAnthropicMessages}); without it the response's thinking
	* is recorded unbound and never replayed.
	*/
	constructor(binding) {
		this.binding = binding;
	}
	sawAnyBlock = false;
	pendingUsage;
	outputTokens;
	stopReason = "stop";
	usageEmitted = false;
	/** Set once `message_stop` produced the terminal finish chunk. */
	terminated = false;
	open(wireIndex, kind, chunks, callId = "", name$1) {
		const block = {
			index: this.nextIndex++,
			kind,
			text: "",
			callId,
			...name$1 === void 0 ? {} : { name: name$1 }
		};
		this.blocks.set(wireIndex, block);
		this.sawAnyBlock = true;
		chunks.push({
			type: "block-start",
			index: block.index,
			blockType: kind
		});
		return block;
	}
	/** Emit one block's `block-end` and record its replay entry. */
	close(block, chunks) {
		const entry = blockReplay(block);
		if (Object.keys(entry).length > 0) this.sawSignedThinking = true;
		this.replay[block.index] = entry;
		const content = closeBlock$1(block);
		this.emitted[block.index] = content;
		chunks.push({
			type: "block-end",
			index: block.index,
			block: content
		});
	}
	/**
	* The finish envelope: each thinking block's signature aligned with the
	* emitted blocks, plus the binding of the request it answered and a digest
	* of the response's own content. Absent when no block needs replay
	* metadata, so a response without signed thinking stores exactly what it
	* did before.
	*/
	replayState() {
		if (!this.sawSignedThinking && this.binding?.reset !== true) return void 0;
		const blocks = [];
		for (let index = 0; index < this.nextIndex; index++) blocks.push(this.replay[index] ?? {});
		const emitted = this.emitted.filter((block) => block !== void 0);
		return {
			response: {
				kind: "anthropic",
				version: 2,
				...this.binding === void 0 ? {} : {
					prefix: this.binding.prefix,
					prev: this.binding.prev,
					...this.binding.reset === true ? { reset: true } : {}
				},
				content: responseContentDigest(emitted)
			},
			blocks
		};
	}
	emitUsage(chunks) {
		if (this.usageEmitted) return;
		this.usageEmitted = true;
		const usage = {
			inputTokens: this.pendingUsage?.inputTokens ?? 0,
			outputTokens: this.outputTokens ?? 0,
			...this.pendingUsage?.cacheReadTokens !== void 0 ? { cacheReadTokens: this.pendingUsage.cacheReadTokens } : {},
			...this.pendingUsage?.cacheWriteTokens !== void 0 ? { cacheWriteTokens: this.pendingUsage.cacheWriteTokens } : {}
		};
		chunks.push({
			type: "usage",
			usage
		});
	}
	/**
	* Process one parsed Anthropic SSE event.
	* @param event - the parsed event object.
	* @returns the StreamChunks this event produced (possibly none).
	*/
	push(event) {
		if (this.terminated) return [];
		const chunks = [];
		switch (event.type) {
			case "message_start": {
				const usage = event.message?.usage;
				if (usage !== void 0) {
					this.pendingUsage = {
						inputTokens: usage.input_tokens ?? 0,
						...usage.cache_read_input_tokens !== void 0 ? { cacheReadTokens: usage.cache_read_input_tokens } : {},
						...usage.cache_creation_input_tokens !== void 0 ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}
					};
					this.outputTokens = usage.output_tokens ?? this.outputTokens;
				}
				return chunks;
			}
			case "content_block_start": {
				const wireIndex = event.index ?? 0;
				const block = event.content_block;
				switch (block?.type) {
					case "text":
						this.open(wireIndex, "text", chunks);
						break;
					case "thinking": {
						const opened = this.open(wireIndex, "reasoning", chunks);
						if (typeof block.signature === "string" && block.signature.length > 0) opened.signature = block.signature;
						if (typeof block.thinking === "string" && block.thinking.length > 0) {
							opened.text = block.thinking;
							chunks.push({
								type: "reasoning-delta",
								index: opened.index,
								text: block.thinking
							});
						}
						break;
					}
					case "redacted_thinking": {
						const opened = this.open(wireIndex, "reasoning", chunks);
						opened.text = REDACTED_THINKING_TEXT;
						if (typeof block.data === "string") opened.redactedData = block.data;
						chunks.push({
							type: "reasoning-delta",
							index: opened.index,
							text: REDACTED_THINKING_TEXT
						});
						break;
					}
					case "tool_use": {
						const opened = this.open(wireIndex, "tool-call", chunks, block.id ?? "", block.name);
						chunks.push({
							type: "tool-call-delta",
							index: opened.index,
							id: ToolCallId(opened.callId),
							...block.name === void 0 ? {} : { name: block.name },
							argumentsDelta: ""
						});
						break;
					}
					default: break;
				}
				return chunks;
			}
			case "content_block_delta": {
				const wireIndex = event.index ?? 0;
				const block = this.blocks.get(wireIndex);
				const delta = event.delta;
				if (block === void 0 || delta === void 0) return chunks;
				switch (delta.type) {
					case "text_delta":
						block.text += delta.text ?? "";
						chunks.push({
							type: "text-delta",
							index: block.index,
							text: delta.text ?? ""
						});
						break;
					case "thinking_delta":
						block.text += delta.thinking ?? "";
						chunks.push({
							type: "reasoning-delta",
							index: block.index,
							text: delta.thinking ?? ""
						});
						break;
					case "input_json_delta":
						block.text += delta.partial_json ?? "";
						chunks.push({
							type: "tool-call-delta",
							index: block.index,
							id: ToolCallId(block.callId),
							...block.name === void 0 ? {} : { name: block.name },
							argumentsDelta: delta.partial_json ?? ""
						});
						break;
					case "signature_delta":
						if (block.kind === "reasoning") block.signature = (block.signature ?? "") + (delta.signature ?? "");
						break;
					default: break;
				}
				return chunks;
			}
			case "content_block_stop": {
				const wireIndex = event.index ?? 0;
				const block = this.blocks.get(wireIndex);
				if (block === void 0) return chunks;
				this.blocks.delete(wireIndex);
				this.close(block, chunks);
				return chunks;
			}
			case "message_delta": {
				if (event.usage?.output_tokens !== void 0) this.outputTokens = event.usage.output_tokens;
				const total = event.usage;
				if (total !== void 0 && (total.input_tokens !== void 0 || total.cache_read_input_tokens !== void 0 || total.cache_creation_input_tokens !== void 0)) this.pendingUsage = {
					inputTokens: total.input_tokens ?? this.pendingUsage?.inputTokens ?? 0,
					...(total.cache_read_input_tokens ?? this.pendingUsage?.cacheReadTokens) !== void 0 ? { cacheReadTokens: total.cache_read_input_tokens ?? this.pendingUsage?.cacheReadTokens } : {},
					...(total.cache_creation_input_tokens ?? this.pendingUsage?.cacheWriteTokens) !== void 0 ? { cacheWriteTokens: total.cache_creation_input_tokens ?? this.pendingUsage?.cacheWriteTokens } : {}
				};
				switch (event.delta?.stop_reason) {
					case "end_turn":
					case "stop_sequence":
						this.stopReason = "stop";
						break;
					case "tool_use":
						this.stopReason = "tool-calls";
						break;
					case "max_tokens":
						this.stopReason = "max-tokens";
						break;
					default: break;
				}
				return chunks;
			}
			case "message_stop":
				this.terminated = true;
				for (const [wireIndex, block] of [...this.blocks]) {
					this.blocks.delete(wireIndex);
					this.close(block, chunks);
				}
				this.emitUsage(chunks);
				if (this.stopReason === "stop" && !this.sawAnyBlock) chunks.push({
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: "model returned a completed response with no content",
							code: EMPTY_RESPONSE_CODE
						}
					}
				});
				else {
					const replayState = this.replayState();
					chunks.push({
						type: "finish",
						reason: { kind: this.stopReason },
						...replayState === void 0 ? {} : { replayState }
					});
				}
				return chunks;
			case "error": throw anthropicFailure(event.error);
			default: return chunks;
		}
	}
};
/**
* Consume an Anthropic SSE byte stream and yield harness StreamChunks.
* @param stream - raw response body.
* @param onActivity - transport-activity callback for the idle watchdog.
* @param binding - what the request is bound to, recorded with its thinking.
* @returns the chunk stream; throws when the stream ends before `message_stop`.
*/
async function* streamAnthropic(stream, onActivity, binding) {
	const translator = new AnthropicStreamTranslator(binding);
	for await (const sseEvent of parseSse(stream, onActivity)) {
		let event;
		try {
			event = JSON.parse(sseEvent.data);
		} catch {
			throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, "MALFORMED_RESPONSE");
		}
		yield* translator.push(event);
		if (translator.terminated) return;
	}
	throw new LlmError("Anthropic SSE stream ended before message_stop", "STREAM_CLOSED");
}

//#endregion
//#region src/providers/npm-cli-version.ts
/** Stable `major.minor.patch` only: prerelease and platform tags are not client versions. */
const STABLE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
/**
* Compare two stable `major.minor.patch` versions numerically.
* @returns negative when `a` is older, positive when newer, 0 when equal.
*/
function compareVersions(a, b) {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	const different = left.findIndex((part, index) => part !== right[index]);
	return different === -1 ? 0 : left[different] - right[different];
}
/**
* Lazy, shared-per-plugin lookup of an official CLI's newest stable version
* on npm. Subscription endpoints gate new models on the client version they
* see, so presenting the released CLI's version keeps new models usable
* without a plugin release for every CLI bump.
*/
var NpmCliVersionCache = class {
	presented;
	/** Whether a lookup has finished yet, successfully or not. */
	settled = false;
	expiresAt = 0;
	pending;
	fetchFn;
	now;
	timeoutMs;
	constructor(options) {
		this.options = options;
		this.fetchFn = options.fetchFn ?? proxiedFetch;
		this.now = options.now ?? Date.now;
		this.timeoutMs = options.timeoutMs ?? 5e3;
	}
	/** A manual catalog refresh also checks for a newly released CLI. */
	invalidate() {
		this.expiresAt = 0;
	}
	resolve() {
		if (this.pending !== void 0) return this.pending;
		if (this.presented !== void 0 && this.now() < this.expiresAt) return Promise.resolve(this.presented.version);
		this.pending = this.refresh().finally(() => {
			this.pending = void 0;
		});
		return this.pending;
	}
	/**
	* The version presented right now, without waiting on the registry;
	* undefined until the first lookup finishes, so a lookup still in flight
	* is never reported as a failed one.
	*/
	current() {
		return this.settled ? this.presented : void 0;
	}
	async refresh() {
		const current$2 = (this.presented ??= this.options.floor()).version;
		const { url, label } = this.options;
		const controller = new AbortController();
		let timer;
		try {
			const lookup = async () => {
				const response = await this.fetchFn(url, {
					headers: { accept: "application/json" },
					redirect: "error",
					signal: controller.signal
				});
				if (!response.ok) throw new Error(`${label} version lookup failed`);
				const version = (await response.json())?.version;
				if (typeof version !== "string" || !STABLE_VERSION.test(version)) throw new Error(`Invalid stable ${label} version`);
				if (compareVersions(version, current$2) < 0) throw new Error(`Older ${label} version`);
				return version;
			};
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(/* @__PURE__ */ new Error(`${label} version lookup timed out`));
				}, this.timeoutMs);
			});
			this.presented = {
				version: await Promise.race([lookup(), timeout]),
				source: "npm"
			};
			this.expiresAt = this.now() + 360 * 6e4;
		} catch {
			this.expiresAt = this.now() + 5 * 6e4;
		} finally {
			clearTimeout(timer);
			this.settled = true;
		}
		return this.presented.version;
	}
};

//#endregion
//#region src/providers/claude.ts
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const CLAUDE_TOKEN_URL = "https://claude.ai/v1/oauth/token";
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages?beta=true";
const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CLAUDE_MODELS_URL = "https://api.anthropic.com/v1/models?beta=true";
const CLAUDE_SCOPE = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const CLAUDE_CALLBACK_PATH = "/callback";
const CLAUDE_CONTEXT_WINDOW = 2e5;
const CLAUDE_DEFAULT_MAX_TOKENS = 32e3;
/** Refresh when the access token has less than this much life left. */
const CLAUDE_PREEMPT_MS = 5 * 6e4;
/**
* Body fields Anthropic uses to name a reset instant, read when the unified
* headers are absent.
*/
const CLAUDE_RESET_FIELDS = [
	"resets_at",
	"resetsAt",
	"reset_at",
	"retry_after"
];
/**
* Reads the reset instant of the Anthropic window that rejected a request.
*
* `anthropic-ratelimit-unified-*` is the subscription-plan family — the one
* Claude Code renders as "resets 3pm" — and is the only header that names the
* window which actually rejected this request. The per-bucket
* `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`
* headers are deliberately not read: they are rollover snapshots attached to
* every response, so on a 429 they cannot say which bucket refused, and the
* earliest of them is typically the bucket that still had room — a wait that
* lands straight back in the closed window. They reach the operator through
* `rateLimitDiagnostics` instead.
*/
const claudeRateLimitReset = (response, body, now) => {
	const unified = earliestReset(resetInstantFromHeader(response, "anthropic-ratelimit-unified-reset", now), resetInstantFromHeader(response, "anthropic-ratelimit-unified-fallback-reset", now));
	if (unified !== void 0) return unified;
	return resetFromFields(jsonBody(body), CLAUDE_RESET_FIELDS, now);
};
/**
* The subscription endpoint only serves requests presenting as Claude Code,
* so these headers impersonate the CLI; the harness attribution user-agent
* cannot be sent here (one user-agent slot, and the CLI's wins). The endpoint
* also gates new models on the CLI version, so the version normally comes
* from npm (`ClaudeCliVersionCache`); this is only the offline floor.
*/
const CLAUDE_CLI_FALLBACK_VERSION = "2.1.283";
/**
* Candidate invocations, in order of preference. Windows npm installs expose
* Claude Code as a `.cmd` shim, which must run through a shell.
*/
const CLAUDE_VERSION_PROBES = process.platform === "win32" ? [[
	"claude --version",
	[],
	{ shell: true }
], [
	"claude.cmd --version",
	[],
	{ shell: true }
]] : [[
	"claude",
	["--version"],
	{}
]];
function detectClaudeVersion() {
	for (const [command, args, options] of CLAUDE_VERSION_PROBES) try {
		const match = execFileSync(command, [...args], {
			timeout: 1e4,
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			...options
		}).match(/(\d+\.\d+\.\d+)/);
		if (match) return match[1];
	} catch {}
	return CLAUDE_CLI_FALLBACK_VERSION;
}
/**
* The lowest version to present: the local CLI or the bundled fallback,
* whichever is newer. An outdated local install must not pin requests to a
* version the endpoint already rejects for new models.
* @param detect - local CLI probe (injectable for tests).
*/
function claudeCliVersionFloor(detect = detectClaudeVersion) {
	const local = detect();
	return compareVersions(local, CLAUDE_CLI_FALLBACK_VERSION) > 0 ? {
		version: local,
		source: "local"
	} : {
		version: CLAUDE_CLI_FALLBACK_VERSION,
		source: "fallback"
	};
}
/** The User-Agent Claude Code sends at `version`. */
function claudeCliUserAgent(version) {
	return `claude-cli/${version} (external, cli)`;
}
let localCliVersion;
async function localClaudeCliVersion() {
	localCliVersion ??= claudeCliVersionFloor().version;
	return localCliVersion;
}
const CLAUDE_BETA_FALLBACK = [
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"effort-2025-11-24",
	"compact-2026-01-12",
	"files-api-2025-04-14"
].join(",");
const CLAUDE_BETA_FLAGS = CLAUDE_BETA_FALLBACK;
/** Static claude flow facts for the OAuth flow engine. */
const claudeFlow = {
	callbackPath: CLAUDE_CALLBACK_PATH,
	listen: {
		host: "localhost",
		ports: [0]
	},
	buildAuthorizeUrl({ redirectUri, state, pkce }) {
		return `${CLAUDE_AUTHORIZE_URL}?${new URLSearchParams({
			code: "true",
			client_id: CLAUDE_CLIENT_ID,
			response_type: "code",
			redirect_uri: redirectUri,
			scope: CLAUDE_SCOPE,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state
		}).toString()}`;
	}
};
/** Best-effort account profile; login must not fail when this does. */
async function fetchClaudeProfile(accessToken) {
	try {
		const response = await proxiedFetch(CLAUDE_PROFILE_URL, { headers: { authorization: `Bearer ${accessToken}` } });
		if (!response.ok) return {};
		const profile = await response.json();
		const account = typeof profile.account === "object" && profile.account !== null ? profile.account : {};
		const email = profile.emailAddress ?? profile.email ?? account.email_address ?? account.email;
		const subscription = profile.subscriptionType ?? profile.subscription_type ?? account.subscription_type;
		return {
			...typeof email === "string" && email.length > 0 ? { emailAddress: email } : {},
			...typeof subscription === "string" && subscription.length > 0 ? { subscriptionType: subscription } : {}
		};
	} catch {
		return {};
	}
}
/** Build a session from a token response. */
async function claudeSession(tokens, fallbackRefreshToken, withProfile) {
	if (typeof tokens.access_token !== "string" || tokens.access_token.length === 0) throw new Error("claude token endpoint returned no access token");
	const refreshToken = tokens.refresh_token ?? fallbackRefreshToken;
	if (refreshToken === void 0) throw new Error("claude token endpoint returned no refresh token");
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) throw new Error("claude token endpoint returned no usable expiry");
	const profile = withProfile ? await fetchClaudeProfile(tokens.access_token) : {};
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1e3,
		scopes: tokens.scope ?? CLAUDE_SCOPE,
		...profile
	};
}
/**
* Exchange an authorization code for a claude session (JSON grant).
* @param code - the authorization code from the callback.
* @param verifier - the PKCE verifier minted for the attempt.
* @param redirectUri - the attempt's redirect URI.
* @param state - the attempt's state (echoed to the token endpoint).
* @returns the session to store.
*/
async function exchangeClaudeCode(code, verifier, redirectUri, state) {
	const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: CLAUDE_CLIENT_ID,
			code_verifier: verifier,
			state
		})
	});
	if (!response.ok) throw await oauthEndpointError(response, "claude");
	return claudeSession(await response.json(), void 0, true);
}
/**
* Refresh a claude session (JSON grant echoing the issued scope).
* @param session - the stored session.
* @returns the fresh session to store.
*/
async function refreshClaude(session) {
	const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "refresh_token",
			refresh_token: session.refreshToken,
			client_id: CLAUDE_CLIENT_ID,
			scope: session.scopes
		})
	});
	if (!response.ok) throw await oauthEndpointError(response, "claude");
	return {
		...await claudeSession(await response.json(), session.refreshToken, false),
		...session.emailAddress === void 0 ? {} : { emailAddress: session.emailAddress },
		...session.subscriptionType === void 0 ? {} : { subscriptionType: session.subscriptionType }
	};
}
/**
* Whether a claude refresh failure means the login is permanently gone.
* @param error - the thrown refresh error.
* @returns true when re-login is the only fix.
*/
function isClaudePermanentRefreshError(error) {
	return error instanceof OAuthEndpointError && (error.oauthCode === "invalid_grant" || error.oauthCode === "invalid_token");
}
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** RFC3339 `resets_at` value → epoch ms, or undefined when absent/unparsable. */
function claudeResetsAt(value) {
	if (typeof value !== "string" || value.length === 0) return void 0;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/** Map one legacy `{utilization, resets_at}` bucket; undefined when null or unusable. */
function claudeLegacyWindow(value, kind, scope) {
	if (typeof value !== "object" || value === null) return void 0;
	const bucket = value;
	if (typeof bucket.utilization !== "number" || !Number.isFinite(bucket.utilization)) return void 0;
	const resetsAt = claudeResetsAt(bucket.resets_at);
	return {
		kind,
		...scope === void 0 ? {} : { scope },
		usedPercent: bucket.utilization,
		durationMs: kind === "session" ? 5 * 36e5 : 168 * 36e5,
		...resetsAt === void 0 ? {} : { resetsAt }
	};
}
/** Map the modern `limits` array; empty when absent or carrying nothing usable. */
function claudeLimitsWindows(value) {
	if (!Array.isArray(value)) return [];
	const windows = [];
	for (const raw of value) {
		if (typeof raw !== "object" || raw === null) continue;
		const entry = raw;
		if (typeof entry.percent !== "number" || !Number.isFinite(entry.percent)) continue;
		const kind = entry.kind === "session" ? "session" : entry.kind === "weekly_all" || entry.kind === "weekly_scoped" ? "weekly" : "other";
		const scope = entry.scope?.model?.display_name;
		const resetsAt = claudeResetsAt(entry.resets_at);
		windows.push({
			kind,
			...typeof scope === "string" && scope.length > 0 ? { scope } : {},
			usedPercent: entry.percent,
			...kind === "weekly" ? { durationMs: 168 * 36e5 } : {},
			...resetsAt === void 0 ? {} : { resetsAt }
		});
	}
	return windows;
}
/**
* Fetch the claude subscription usage from the OAuth usage endpoint (the
* source of Claude Code's `/usage` screen). Newer responses carry a
* structured `limits` array; older ones the flat `five_hour`/`seven_day*`
* buckets — both shapes are read, the array winning when it has entries.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation from the RPC transport.
* @param cliVersion - resolves the Claude Code version to present; defaults to the local floor.
* @returns the mapped usage snapshot.
*/
async function fetchClaudeUsage(session, fetchFn = proxiedFetch, signal, cliVersion = localClaudeCliVersion) {
	const userAgent = claudeCliUserAgent(await cliVersion());
	const response = await fetchFn(CLAUDE_USAGE_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
			"user-agent": userAgent,
			"accept": "application/json"
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "claude usage");
	const payload = await response.json();
	const modern = claudeLimitsWindows(payload.limits);
	if (modern.length > 0) return {
		supported: true,
		windows: modern
	};
	const windows = [];
	const legacy = [
		claudeLegacyWindow(payload.five_hour, "session"),
		claudeLegacyWindow(payload.seven_day, "weekly"),
		claudeLegacyWindow(payload.seven_day_opus, "weekly", "Opus"),
		claudeLegacyWindow(payload.seven_day_sonnet, "weekly", "Sonnet")
	];
	for (const window of legacy) if (window !== void 0) windows.push(window);
	return {
		supported: true,
		windows
	};
}
function claudeThinkingType(capabilities) {
	const types = capabilities?.thinking?.types;
	if (types?.enabled?.supported === true) return "enabled";
	if (types?.adaptive?.supported === true) return "adaptive";
}
/** Effort levels in display order; a model exposes only the ones it advertises as supported. */
const CLAUDE_EFFORT_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
function claudeReasoning(capabilities) {
	const effort = capabilities?.effort;
	if (effort?.supported !== true) return void 0;
	const efforts = CLAUDE_EFFORT_LEVELS.filter((level) => effort[level]?.supported === true).map((level) => ({
		id: ReasoningEffortId(level),
		name: level[0].toUpperCase() + level.slice(1)
	}));
	return efforts.length > 0 ? { efforts } : void 0;
}
/** A token limit the endpoint disclosed, or undefined when absent or malformed. */
function positiveTokenCount(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : void 0;
}
/**
* Fetch the live model catalog from the subscription endpoint. `signal`
* cancels the request; `cliVersion` resolves the Claude Code version to
* present (defaults to the local floor).
*/
async function fetchClaudeModels(session, fetchFn = proxiedFetch, signal, cliVersion = localClaudeCliVersion) {
	const userAgent = claudeCliUserAgent(await cliVersion());
	const response = await fetchFn(CLAUDE_MODELS_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"anthropic-version": "2023-06-01",
			"user-agent": userAgent,
			"anthropic-dangerous-direct-browser-access": "true",
			"accept": "application/json"
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await httpLlmError(response, "claude models API");
	const payload = await response.json();
	if (!Array.isArray(payload.data)) throw new Error("claude models API returned an invalid catalog");
	const models = payload.data.filter((m) => typeof m.id === "string").map((m) => {
		const thinkingType = claudeThinkingType(m.capabilities);
		const reasoning = claudeReasoning(m.capabilities);
		const contextWindow = positiveTokenCount(m.max_input_tokens);
		const maxOutputTokens = positiveTokenCount(m.max_tokens);
		return {
			id: m.id,
			name: m.display_name ?? m.id,
			...contextWindow === void 0 ? {} : { contextWindow },
			...maxOutputTokens === void 0 ? {} : { maxOutputTokens },
			...thinkingType === void 0 ? {} : { thinkingType },
			...reasoning === void 0 ? {} : { reasoning }
		};
	});
	if (models.length === 0) throw new Error("claude models API returned an empty catalog");
	return models;
}
/**
* The output cap for one model: configuration may lower the default, but never
* exceeds a server-advertised ceiling; the built-in constant is the last resort.
*/
function claudeMaxTokens(configured, disc) {
	const outputLimit = disc?.maxOutputTokens;
	const preferred = configured?.maxTokens ?? outputLimit ?? CLAUDE_DEFAULT_MAX_TOKENS;
	return outputLimit === void 0 ? preferred : Math.min(preferred, outputLimit);
}
/**
* Anthropic rejects any image edge over 2000px once a request carries many
* images, and every later turn resends the history, so one oversized
* screenshot would fail the session for good (#110). Images are sent within
* this cap; 3.75MB encoded stays under the 5MB base64 per-image limit.
* Images over 1MB are re-encoded at their own size too: a lossless 2–4MB
* screenshot would otherwise let only five or six images fit the request
* image budget below before older ones are offloaded.
*/
const CLAUDE_IMAGE_LIMIT = {
	maxEdge: 2e3,
	maxBytes: 375e4,
	softBytes: 1e6
};
/**
* Inline image data a Claude request may carry, in base64 bytes. Every turn
* resends the history, so screenshots accumulate until the request passes the
* API's 32MB body limit and every later turn and compaction fails with HTTP
* 413 `request_too_large`. Past this budget the host offloads the oldest
* images to text and retries; the remaining 12MB holds prompts, tools, and text.
*/
const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024;
/** The Claude 4.5 family accepts image input. */
const CLAUDE_MODALITIES = ["text", "image"];
/**
* Beta that lets a request choose what happens to a replayed thinking block
* whose prefix no longer matches, and makes the API report every dropped
* block in `input_transformations`. Claude Code sends it.
* https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#preserved-thinking-controls
*/
const CLAUDE_THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
/**
* Whether a model checks a replayed thinking block's prefix: Claude 5.1 and
* later. Ids spell the version as `-<major>-<minor>` (`claude-opus-5-5`,
* `claude-fable-5-1`); a bare major (`claude-opus-5`) or a date suffix is x.0.
*/
function checksThinkingPrefix(model) {
	const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
	if (match === null) return false;
	const major = Number(match[1]);
	const minor = match[2] === void 0 ? 0 : Number(match[2]);
	return major > 5 || major === 5 && minor >= 1;
}
/**
* The request's `thinking` parameter with `block_binding` set to drop, not
* reject, a replayed block that no longer matches its prefix.
*
* The plugin only replays blocks whose recorded prefix still matches, so this
* is a backstop for a mismatch it cannot see. Accounts created on or after
* 2026-08-31 otherwise get an HTTP 400 for it. It is sent only to models that
* run the check ({@link checksThinkingPrefix}), only alongside
* {@link CLAUDE_THINKING_BINDING_BETA} (without which the API rejects the
* field), and only on adaptive thinking, which Sonnet and Haiku 5.5 require
* for it.
* @param model - the concrete model.
* @param thinking - the thinking parameter the model takes, if any.
* @returns the parameter to send.
*/
function withThinkingBinding(model, thinking) {
	if (thinking?.type !== "adaptive" || !checksThinkingPrefix(model)) return thinking;
	return {
		...thinking,
		block_binding: { prefix_mismatch_behavior: "drop_block" }
	};
}
/**
* {@link claudeRequestBody} plus the binding the response to it must record.
* @param replayThinking - false sends no replayed thinking (the fallback after
* the API refused a replayed block).
* @param deferToolPatterns - tool-name patterns to send deferred (see {@link toAnthropicToolsDeferred}); empty keeps the body unchanged.
*/
function claudeRequest(options, messages, maxTokens, thinking, effort, cacheTtl, replayThinking = true, deferToolPatterns = []) {
	const ttl = options.purpose === void 0 ? cacheTtl : void 0;
	const system = toAnthropicSystem(options.system, messages, ttl);
	const tools = options.tools !== void 0 && options.tools.length > 0 ? deferToolPatterns.length === 0 && !options.tools.some((tool) => tool.deferLoading === true) ? toAnthropicTools(options.tools) : toAnthropicToolsDeferred(options.tools, { deferPatterns: deferToolPatterns }) : void 0;
	const assembled = assembleAnthropicMessages(messages, {
		provider: options.provider,
		model: options.model,
		base: requestBaseDigest(system, tools),
		...replayThinking ? {} : { disabled: true }
	});
	markMessageCache(assembled.messages, ttl);
	const bound = withThinkingBinding(options.model, thinking);
	return {
		body: {
			model: options.model,
			max_tokens: maxTokens,
			system,
			messages: assembled.messages,
			...tools === void 0 ? {} : { tools },
			...bound === void 0 ? {} : { thinking: bound },
			...effort === void 0 ? {} : { output_config: { effort } },
			stream: true,
			...options.sessionId !== void 0 ? { metadata: { user_id: String(options.sessionId) } } : {}
		},
		binding: assembled.binding,
		replayedThinking: assembled.replayedThinking
	};
}
/** Claude wire adapter: one instance serves the `claude` provider route. */
var ClaudeAdapter = class extends LlmAdapter {
	catalog;
	/** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
	accountCatalogs = /* @__PURE__ */ new Map();
	accountCatalogsInvalidated = false;
	invalidatedAccounts = /* @__PURE__ */ new Set();
	/** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
	catalogOwner;
	constructor(options) {
		super();
		this.options = options;
		this.catalog = new ModelCatalogCache(options.catalogStore, void 0, options.onCatalogChanged);
	}
	async fetchCatalog(account, signal) {
		return fetchClaudeModels(await this.options.tokens.session(account), this.options.fetchFn, signal, this.options.resolveCliVersion);
	}
	/** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
	clearAccountCatalog(account) {
		if (account === void 0) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else this.invalidatedAccounts.add(account);
		if (account === void 0) {
			for (const cache of this.accountCatalogs.values()) cache.invalidate();
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (account === void 0 || this.catalogOwner === account || this.catalogOwner === void 0) {
			this.catalogOwner = void 0;
			this.catalog.invalidate();
		}
	}
	/** Default and secondary accounts each seed their own persisted catalog. */
	async catalogFor(account) {
		const defaultKey = await this.options.tokens.defaultAccount();
		const key = account ?? defaultKey;
		if (key === void 0 || key === defaultKey) {
			if (this.catalogOwner !== void 0 && this.catalogOwner !== defaultKey) this.catalog.invalidate();
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === void 0) {
			cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), void 0, this.options.onCatalogChanged);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) cache.invalidate();
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}
	async discovered(model) {
		if (!this.options.discovery) return void 0;
		return discoverAcrossAccounts((await this.options.tokens.list()).map((entry) => entry.key), async (account) => {
			return (await (await this.catalogFor(account)).resolve(() => this.fetchCatalog(account)))?.find((entry) => entry.id === model);
		});
	}
	staticModels(provider) {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? CLAUDE_MODALITIES
		}));
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "Claude (Subscription)"
		};
	}
	providerRetryPolicy(provider) {
		return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `claude: provider "${provider}" retryPolicy`);
	}
	async listModels(provider) {
		const own = await this.listOwnModels(provider, void 0, void 0, true);
		const pool = this.options.pool?.();
		if (pool === void 0) return own;
		const extra = await pool.modelsForProvider(provider);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}
	/** The provider's own catalog: union of every account, or one account when named. */
	async listOwnModels(provider, account, signal, preferCached = false) {
		if (account === void 0) {
			const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
			if (accounts.length === 0) return [];
			return unionAccountCatalogs(accounts, (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached), {
				timeoutMs: DISCOVERY_TIMEOUT_MS,
				...signal === void 0 ? {} : { signal }
			});
		}
		if (!await this.options.tokens.hasSession(account)) return [];
		if (!this.options.discovery) return this.staticModels(provider);
		const catalog = await this.catalogFor(account);
		try {
			return (await catalog.get(() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)), preferCached)).map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				inputModalities: CLAUDE_MODALITIES
			}));
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) throw error;
			if (isMissingOrInvalidCredential(error)) return [];
			this.options.onWarn?.(`claude model discovery failed; using the built-in catalog (${errorChain(error)})`);
			return this.staticModels(provider);
		}
	}
	async resolveModel(provider, model) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(provider, model)) return pool.resolveModel(provider, model);
		return this.resolveOwnModel(provider, model);
	}
	/** Capability resolution of the provider's own models (the pool resolves members here). */
	async resolveOwnModel(provider, model) {
		const disc = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), disc?.reasoning);
		return {
			provider,
			id: model,
			name: disc?.name ?? configured?.name ?? model,
			inputModalities: configured?.inputModalities ?? CLAUDE_MODALITIES,
			context: { contextWindow: disc?.contextWindow ?? configured?.contextWindow ?? CLAUDE_CONTEXT_WINDOW },
			defaultMaxTokens: claudeMaxTokens(configured, disc),
			...reasoning === void 0 ? {} : { reasoning }
		};
	}
	async *stream(options) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(options.provider, options.model)) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}
	/** Pool seam: stream through one specific account instead of the default. */
	streamAccount(options, account) {
		return this.streamCore(options, account);
	}
	async *streamCore(options, account) {
		const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
		try {
			let session = await this.options.tokens.session(account);
			let sent = await this.request(options, session, watchdog.signal);
			if (sent.response.status === 401) {
				session = await this.options.tokens.session(account, true);
				sent = await this.request(options, session, watchdog.signal);
			}
			let failure$1 = sent.response.ok ? void 0 : await this.failure(sent.response);
			if (failure$1 !== void 0 && sent.replayedThinking > 0 && isRefusedThinkingError(failure$1)) {
				this.options.onWarn?.(`claude: replayed thinking was refused; retrying without it (${failure$1.message.slice(0, 200)})`);
				sent = await this.request(options, session, watchdog.signal, false);
				failure$1 = sent.response.ok ? void 0 : await this.failure(sent.response);
			}
			if (failure$1 !== void 0) throw failure$1;
			if (sent.response.body === null) throw new LlmError("claude API returned no response body", EMPTY_RESPONSE_CODE);
			yield* streamAnthropic(sent.response.body, () => {
				watchdog.pulse();
			}, sent.binding);
		} catch (error) {
			throw mapFetchFailure("claude API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}
	/**
	* `display: 'summarized'` is set explicitly on both shapes: `adaptive`-type
	* models default to `display: 'omitted'`, which returns thinking blocks with
	* an empty `thinking` field — without this override the "Think" panel would
	* always render empty even though real reasoning (and billed thinking_tokens)
	* ran.
	*/
	thinkingParam(thinkingType, maxTokens) {
		if (thinkingType === "adaptive") return {
			type: "adaptive",
			display: "summarized"
		};
		if (thinkingType === "enabled") {
			const budget = Math.min(Math.max(1024, Math.floor(maxTokens * .5)), maxTokens - 100);
			if (budget < 1024) return void 0;
			return {
				type: "enabled",
				budget_tokens: budget,
				display: "summarized"
			};
		}
	}
	failure(response) {
		return httpLlmError(response, "claude API", {
			rateLimitReset: claudeRateLimitReset,
			...this.options.onWarn === void 0 ? {} : { onWarn: this.options.onWarn }
		});
	}
	async request(options, session, signal, replayThinking = true) {
		const messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT, this.options.resolveHostPathMapper?.());
		if (hostSupportsImageOffload()) {
			const offloadImages = requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET);
			if (offloadImages > 0) throw new LlmError(`claude request images exceed the ${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; ${offloadImages} more oldest image(s) must be offloaded`, IMAGE_OFFLOAD_REQUIRED, { offloadImages });
		}
		const disc = await this.discovered(options.model);
		const maxTokens = options.maxTokens ?? claudeMaxTokens(this.options.models.find((entry) => entry.id === options.model), disc);
		const built = claudeRequest(options, messages, maxTokens, this.thinkingParam(disc?.thinkingType, maxTokens), options.reasoningEffort !== void 0 && disc?.reasoning !== void 0 ? String(options.reasoningEffort) : void 0, this.options.promptCacheTtlOverride?.() ?? this.options.promptCacheTtl, replayThinking, this.options.deferToolPatterns?.() ?? []);
		const bound = built.body.thinking?.block_binding !== void 0;
		const cliVersion = await (this.options.resolveCliVersion ?? localClaudeCliVersion)();
		return {
			response: await proxiedFetch(CLAUDE_API_URL, {
				method: "POST",
				headers: {
					"authorization": `Bearer ${session.accessToken}`,
					"anthropic-version": "2023-06-01",
					"anthropic-beta": bound ? `${CLAUDE_BETA_FLAGS},${CLAUDE_THINKING_BINDING_BETA}` : CLAUDE_BETA_FLAGS,
					"user-agent": claudeCliUserAgent(cliVersion),
					"x-app": "cli",
					"anthropic-dangerous-direct-browser-access": "true",
					"accept": "text/event-stream",
					"content-type": "application/json"
				},
				body: JSON.stringify(built.body),
				signal
			}),
			binding: built.binding,
			replayedThinking: built.replayedThinking
		};
	}
};

//#endregion
//#region src/providers/claude-cli-version.ts
/**
* Public metadata only: never send subscription credentials to this endpoint.
* `latest`, not `stable`: the endpoint gates new models on versions that
* reach `stable` about a week later.
*/
const CLAUDE_CLI_VERSION_URL = "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest";
/**
* Lazy, shared-per-plugin lookup of Claude Code's newest release, never
* below the local CLI or the bundled fallback version.
*/
var ClaudeCliVersionCache = class extends NpmCliVersionCache {
	constructor(fetchFn, now, timeoutMs, detect) {
		super({
			url: CLAUDE_CLI_VERSION_URL,
			label: "Claude Code",
			floor: () => claudeCliVersionFloor(detect),
			...fetchFn === void 0 ? {} : { fetchFn },
			...now === void 0 ? {} : { now },
			...timeoutMs === void 0 ? {} : { timeoutMs }
		});
	}
};

//#endregion
//#region src/providers/codex-client-version.ts
/** Public metadata only: never send subscription credentials to this endpoint. */
const CODEX_VERSION_URL = "https://registry.npmjs.org/@openai%2fcodex/latest";
/** Lazy, shared-per-plugin lookup of the official CLI's stable version. */
var CodexClientVersionCache = class extends NpmCliVersionCache {
	constructor(fetchFn, now, timeoutMs) {
		super({
			url: CODEX_VERSION_URL,
			label: "Codex",
			floor: () => ({
				version: CODEX_CLIENT_VERSION,
				source: "fallback"
			}),
			...fetchFn === void 0 ? {} : { fetchFn },
			...now === void 0 ? {} : { now },
			...timeoutMs === void 0 ? {} : { timeoutMs }
		});
	}
};

//#endregion
//#region src/providers/codex-search.ts
const CODEX_SEARCH_PROVIDER_ID = "codex";
const CODEX_SEARCH_URL = "https://chatgpt.com/backend-api/codex/alpha/search";
const CODEX_SEARCH_MODEL = "gpt-5.6-terra";
const MAX_ATTEMPTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const RETRY_BASE_MS = 100;
/** Search provider registered behind DSH's stock web_search tool and citation UI. */
var CodexWebSearchProvider = class {
	id = CODEX_SEARCH_PROVIDER_ID;
	constructor(options) {
		this.options = options;
	}
	available() {
		return this.options.enabled?.() ?? true;
	}
	async search(request, signal) {
		throwIfAborted(signal);
		let session;
		try {
			session = await this.options.tokens.session();
		} catch (cause) {
			throw new WebError("Codex Web Search requires a logged-in Codex account; log in via Settings → Subscriptions", "CODEX_AUTH_REQUIRED", { cause });
		}
		const body = {
			id: this.options.requestId?.() ?? randomUUID(),
			model: CODEX_SEARCH_MODEL,
			input: request.query,
			commands: { search_query: [{ q: request.query }] },
			settings: {
				search_context_size: "medium",
				allowed_callers: ["direct"],
				external_web_access: "live"
			},
			max_output_tokens: 2048
		};
		return normalizeCodexSearchResponse(await this.dispatch(body, session, signal));
	}
	async dispatch(body, session, signal) {
		const fetchFn = this.options.fetchFn ?? fetch;
		const retryBaseMs = this.options.retryBaseMs ?? RETRY_BASE_MS;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			throwIfAborted(signal);
			let response;
			try {
				response = await fetchFn(CODEX_SEARCH_URL, {
					method: "POST",
					headers: {
						"authorization": `Bearer ${session.accessToken}`,
						"chatgpt-account-id": session.accountId,
						"content-type": "application/json",
						"originator": "codex_cli_rs",
						...attributionHeaders()
					},
					body: JSON.stringify(body),
					...signal === void 0 ? {} : { signal }
				});
			} catch (cause) {
				if (signal?.aborted) throw cancelled(cause);
				if (attempt < MAX_ATTEMPTS) {
					await abortableDelay(retryBaseMs * 2 ** (attempt - 1), signal);
					continue;
				}
				throw new WebError("Codex Web Search failed after five transport attempts", "CODEX_SEARCH_NETWORK", { cause });
			}
			if (response.status === 429) {
				await discard(response);
				throw new WebError("Codex Web Search was rate-limited; retry later", "CODEX_SEARCH_RATE_LIMIT");
			}
			if (response.status >= 500 && response.status <= 599 && attempt < MAX_ATTEMPTS) {
				await discard(response);
				await abortableDelay(retryBaseMs * 2 ** (attempt - 1), signal);
				continue;
			}
			if (!response.ok) {
				await discard(response);
				throw new WebError(`Codex Web Search returned HTTP ${response.status}`, "CODEX_SEARCH_UPSTREAM");
			}
			const text = await boundedText(response, signal);
			try {
				return JSON.parse(text);
			} catch (cause) {
				throw new WebError("Codex Web Search returned invalid JSON", "CODEX_SEARCH_RESPONSE", { cause });
			}
		}
		throw new WebError("Codex Web Search exhausted its retry policy", "CODEX_SEARCH_UPSTREAM");
	}
};
function normalizeCodexSearchResponse(value) {
	if (!record(value) || typeof value.output !== "string") throw new WebError("Codex Web Search returned an unusable response", "CODEX_SEARCH_RESPONSE");
	const sources = [];
	const seen = /* @__PURE__ */ new Set();
	if (Array.isArray(value.results)) for (const candidate of value.results) {
		if (!record(candidate)) continue;
		const rawUrl = safeString(candidate.url, 8192) ?? safeString(candidate.source_url, 8192);
		const url = rawUrl === void 0 ? void 0 : httpUrl(rawUrl);
		if (url === void 0 || seen.has(url)) continue;
		seen.add(url);
		const title = safeString(candidate.title, 1e3) ?? safeString(candidate.source_title, 1e3);
		const snippet = safeString(candidate.snippet, 4e3) ?? safeString(candidate.text, 4e3);
		sources.push({
			url,
			...title ? { title } : {},
			...snippet ? { snippet } : {}
		});
	}
	return {
		content: value.output,
		sources,
		truncated: false
	};
}
function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function safeString(value, max) {
	if (typeof value !== "string") return void 0;
	const text = value.trim();
	if (!text || text.length > max || /[\u0000-\u001f]/.test(text)) return void 0;
	return text;
}
function httpUrl(value) {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : void 0;
	} catch {
		return;
	}
}
async function discard(response) {
	try {
		await response.body?.cancel();
	} catch {}
}
function throwIfAborted(signal) {
	if (signal?.aborted) throw cancelled(signal.reason);
}
function cancelled(cause) {
	return new WebError("Codex Web Search was cancelled", "CODEX_SEARCH_CANCELLED", { cause });
}
function abortableDelay(ms, signal) {
	if (ms <= 0) {
		throwIfAborted(signal);
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			cleanup();
			reject(cancelled(signal?.reason));
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
async function boundedText(response, signal) {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await discard(response);
		throw new WebError("Codex Web Search response exceeded the safe size limit", "CODEX_SEARCH_RESPONSE_TOO_LARGE");
	}
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			throwIfAborted(signal);
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) throw new WebError("Codex Web Search response exceeded the safe size limit", "CODEX_SEARCH_RESPONSE_TOO_LARGE");
			text += decoder.decode(chunk.value, { stream: true });
		}
		return text + decoder.decode();
	} catch (cause) {
		if (signal?.aborted) throw cancelled(cause);
		throw cause;
	} finally {
		try {
			reader.releaseLock();
		} catch {}
	}
}

//#endregion
//#region src/providers/pool-family.ts
/** Map key for one provider's pool of one model (ids collide across providers). */
function poolKey(provider, model) {
	return `${provider}/${model}`;
}
/**
* Build per-provider account routes. Each model id becomes a definition of
* the accounts that list it: two or more fail over; one is pinned to that
* account (so a Max-only model is never sent to a Plus login). The picker
* unions these catalogs; a logout that drops a model to one account keeps
* the same id and pins it to whoever remains.
* @param sources - per-account catalogs (providers with no accounts list
*   nothing and simply never join a pool).
* @returns `provider/model` → pool definition (not listed as an extra entry).
*/
function buildAccountPools(sources) {
	const pools = /* @__PURE__ */ new Map();
	for (const [provider, source] of Object.entries(sources)) {
		const byModel = /* @__PURE__ */ new Map();
		for (const catalog of source.catalogs) for (const model of catalog.models) {
			let entry = byModel.get(model.id);
			if (entry === void 0) {
				entry = {
					members: [],
					info: model
				};
				byModel.set(model.id, entry);
			}
			entry.members.push({
				provider,
				account: catalog.account,
				model: model.id
			});
		}
		for (const [id, { members, info }] of byModel) pools.set(poolKey(provider, id), {
			members,
			...info.name === void 0 || info.name === id ? {} : { name: info.name },
			...info.description === void 0 ? {} : { description: info.description }
		});
	}
	return pools;
}

//#endregion
//#region src/providers/google-ai-ultra-models.ts
const gemini4 = [
	"low",
	"medium",
	"high",
	"xhigh"
];
const flashLite = [
	"minimal",
	"low",
	"medium",
	"high"
];
const profiles = [
	{
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		levels: gemini4,
		defaultLevel: "high"
	},
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		levels: gemini4,
		defaultLevel: "high"
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		levels: [
			"low",
			"medium",
			"high"
		],
		defaultLevel: "medium"
	},
	{
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite",
		levels: flashLite,
		defaultLevel: "low"
	},
	{
		id: "gemini-flash-lite-latest",
		name: "Gemini Flash-Lite (Latest)",
		levels: flashLite,
		defaultLevel: "low"
	}
];
const SINGLE_REQUEST_OUTPUT_CAP = 65536;
const GOOGLE_AI_ULTRA_CONTEXT_WINDOW = 1048576;
const GOOGLE_AI_ULTRA_MODELS = profiles.map(({ id, name: name$1 }) => ({
	id,
	name: name$1,
	contextWindow: GOOGLE_AI_ULTRA_CONTEXT_WINDOW,
	maxTokens: SINGLE_REQUEST_OUTPUT_CAP,
	inputModalities: ["text", "image"]
}));
function bareGoogleModel(id) {
	return id.replace(/^(?:(?:models|google|gemini)\/)+/, "");
}
function googleThinkingProfile(model) {
	return profiles.find((profile) => profile.id === bareGoogleModel(model));
}
function googleThinkingConfig(model, effort) {
	const profile = googleThinkingProfile(model);
	if (!profile) return {};
	const ladder = [
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max"
	];
	const off = effort === "off" || effort === "none" || effort === "disabled";
	const requested = effort === void 0 ? -1 : ladder.indexOf(effort);
	if (off) return { thinking_level: profile.levels[0] };
	return {
		thinking_level: requested < 0 ? profile.defaultLevel : profile.levels.findLast((candidate) => ladder.indexOf(candidate) <= requested) ?? profile.levels[0],
		thinking_summaries: "auto"
	};
}

//#endregion
//#region src/providers/google-ai-ultra-oauth.ts
const GOOGLE_AI_ULTRA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const GOOGLE_AI_ULTRA_PREEMPT_MS = 5 * 6e4;
const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID = "1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com";
const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET = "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";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_SIGN_IN_AGAIN = "Your Google AI Ultra sign-in expired or was revoked. Sign in again in Settings → Subscriptions. Google AI Ultra grants have a 7-day sign-in window.";
function resolveGoogleAiUltraCredentials(settings, config, env = process.env) {
	const layers = [
		[
			"settings",
			settings?.oauthClientId,
			settings?.oauthClientSecret,
			"OAuth Client ID",
			"OAuth Client Secret"
		],
		[
			"config",
			config?.clientId,
			config?.clientSecret,
			"googleAiUltra.clientId",
			"googleAiUltra.clientSecret"
		],
		[
			"env",
			env.GOOGLE_AI_ULTRA_CLIENT_ID,
			env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
			"GOOGLE_AI_ULTRA_CLIENT_ID",
			"GOOGLE_AI_ULTRA_CLIENT_SECRET"
		]
	];
	let selected;
	for (const [source, id, secret, idName, secretName] of layers) {
		const clientId = id?.trim();
		const clientSecret = secret?.trim();
		if (!clientId && !clientSecret) continue;
		if (!clientId || !clientSecret) throw new Error(`Google AI Ultra OAuth ${source} override is missing ${clientId ? secretName : idName}. Supply both fields in this layer or clear the override.`);
		selected ??= {
			clientId,
			clientSecret,
			source
		};
	}
	return selected ?? {
		clientId: GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID,
		clientSecret: GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET,
		source: "default"
	};
}
function redactGoogleAiUltraOAuthError(message, ...overrideSecrets) {
	for (const value of [GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET, ...overrideSecrets]) {
		const secret = value?.trim();
		if (!secret) continue;
		const formEncoded = new URLSearchParams({ s: secret }).toString().slice(2);
		const jsonEncoded = JSON.stringify(secret).slice(1, -1);
		for (const variant of new Set([
			formEncoded,
			jsonEncoded,
			secret
		])) message = message.replaceAll(variant, "[redacted]");
	}
	return message;
}
function googleAiUltraFlow(credentials) {
	return {
		listen: {
			host: "127.0.0.1",
			ports: [0]
		},
		callbackPath: "/oauth2callback",
		timeoutMs: 10 * 6e4,
		requireCallbackState: true,
		buildAuthorizeUrl({ redirectUri, pkce, state, nonce }) {
			return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
				client_id: credentials.clientId,
				redirect_uri: redirectUri,
				response_type: "code",
				scope: "openid email profile " + GOOGLE_AI_ULTRA_SCOPE,
				state,
				nonce,
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				access_type: "offline",
				prompt: "consent"
			});
		}
	};
}
function equalClaim(value, expected) {
	if (typeof value !== "string") return false;
	const actual = Buffer.from(value);
	const wanted = Buffer.from(expected);
	return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
function nonEmpty(value) {
	return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function googleIdentity(token, nonce, clientId, now = Date.now()) {
	const claims = typeof token === "string" ? decodeJwtPayload(token) : void 0;
	const sub = nonEmpty(claims?.sub);
	const aud = claims?.aud;
	const audienceMatches = Array.isArray(aud) ? aud.some((value) => equalClaim(value, clientId)) && (aud.length === 1 || equalClaim(claims?.azp, clientId)) : equalClaim(aud, clientId);
	if (!claims || !sub || !audienceMatches || !equalClaim(claims.nonce, nonce) || claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com" || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now / 1e3 - 60) throw new Error("Google AI Ultra sign-in returned an invalid ID token. Start sign-in again.");
	const account = nonEmpty(claims.email);
	const name$1 = nonEmpty(claims.name);
	return {
		sub,
		...account && { account },
		...name$1 && { name: name$1 }
	};
}
var GoogleReauthError = class extends Error {
	constructor() {
		super(GOOGLE_SIGN_IN_AGAIN);
	}
};
function isGoogleAiUltraPermanentRefreshError(error) {
	return error instanceof GoogleReauthError;
}
async function postToken(credentials, form, proof, fetchFn) {
	const { clientId, clientSecret } = credentials;
	let response;
	try {
		response = await fetchFn(GOOGLE_TOKEN_URL, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(3e4),
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				DPoP: proof
			},
			body: new URLSearchParams({
				...form,
				client_id: clientId,
				client_secret: clientSecret
			})
		});
	} catch {
		throw new Error("Could not reach the Google AI Ultra OAuth token endpoint");
	}
	const parsed = await response.json().catch(() => void 0);
	const body = parsed && typeof parsed === "object" ? parsed : {};
	const date = Date.parse(response.headers.get("date") ?? "");
	return {
		response,
		body,
		nonce: response.headers.get("dpop-nonce") || void 0,
		date
	};
}
function expiry(now, value, fallback) {
	return now + (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback) * 1e3;
}
function refreshTokenExpiry(now, seconds) {
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? { refreshTokenExpiresAt: now + seconds * 1e3 } : {};
}
async function exchangeGoogleAiUltraCode(code, attempt, credentials, fetchFn = proxiedFetch) {
	const dpopKey = await generateDpopKey();
	const proof = await signDpopProof(dpopKey, await importDpopKey(dpopKey), { code });
	const { response, body } = await postToken(credentials, {
		grant_type: "authorization_code",
		code,
		code_verifier: attempt.pkce.verifier,
		redirect_uri: attempt.redirectUri
	}, proof, fetchFn);
	const accessToken = nonEmpty(body.access_token);
	const refreshToken = nonEmpty(body.refresh_token);
	if (!response.ok || !accessToken || !refreshToken) throw new Error(`Google AI Ultra sign-in failed (HTTP ${response.status}). Start sign-in again and check your approved Desktop OAuth client.`);
	const scopes = nonEmpty(body.scope);
	if (!scopes?.split(/\s+/).includes(GOOGLE_AI_ULTRA_SCOPE)) throw new Error("Google did not grant access to the Google AI Ultra quota scope. Sign in again and check your approved Desktop OAuth client.");
	const now = Date.now();
	return {
		accessToken,
		refreshToken,
		dpopKey,
		scopes,
		...googleIdentity(body.id_token, attempt.nonce, credentials.clientId, now),
		expiresAt: expiry(now, body.expires_in, 3599),
		...refreshTokenExpiry(now, body.refresh_token_expires_in)
	};
}
async function refreshGoogleAiUltra(session, credentials, fetchFn = proxiedFetch) {
	const signingKey = await importDpopKey(session.dpopKey).catch(() => {
		throw new GoogleReauthError();
	});
	const client = typeof credentials === "function" ? credentials() : credentials;
	let nonce = session.dpopNonce;
	let iat;
	let retriedNonce = false;
	for (;;) {
		const proof = await signDpopProof(session.dpopKey, signingKey, {
			...nonce === void 0 ? {} : { nonce },
			...iat === void 0 ? {} : { iat }
		});
		const result = await postToken(client, {
			grant_type: "refresh_token",
			refresh_token: session.refreshToken
		}, proof, fetchFn);
		const { response, body } = result;
		const accessToken = nonEmpty(body.access_token);
		if (response.ok && accessToken) {
			const now = Date.now();
			const rotated = nonEmpty(body.refresh_token);
			const dpopNonce = result.nonce ?? nonce;
			return {
				...session,
				accessToken,
				expiresAt: expiry(now, body.expires_in, 3599),
				...dpopNonce && { dpopNonce },
				...rotated && { refreshToken: rotated },
				...refreshTokenExpiry(now, body.refresh_token_expires_in)
			};
		}
		if (body.error === "invalid_grant" || body.error === "unauthorized_client") throw new GoogleReauthError();
		const challenge = response.status === 400 || response.status === 401 ? response.headers.get("www-authenticate") : null;
		const error = nonEmpty(body.error) ?? /(?:^|[\s,])error\s*=\s*"?(use_dpop_nonce|invalid_dpop_proof)"?(?=[\s,]|$)/i.exec(challenge ?? "")?.[1]?.toLowerCase();
		if (error === "use_dpop_nonce" && !retriedNonce && result.nonce && result.nonce !== nonce) {
			nonce = result.nonce;
			retriedNonce = true;
			continue;
		}
		if (error === "invalid_dpop_proof" && iat === void 0 && Number.isFinite(result.date)) {
			iat = Math.floor(result.date / 1e3);
			if (result.nonce) nonce = result.nonce;
			continue;
		}
		throw new Error(`Google AI Ultra token refresh failed (HTTP ${response.status})`);
	}
}
async function revokeGoogleAiUltraToken(refreshToken, fetchFn = proxiedFetch) {
	try {
		const response = await fetchFn(REVOKE_URL, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(15e3),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: refreshToken })
		});
		await response.body?.cancel();
		if (response.ok) return;
	} catch {}
	throw new Error("Google could not revoke the grant. You can remove the connection in your Google Account.");
}

//#endregion
//#region src/providers/google-ai-ultra-errors.ts
const GOOGLE_ALLOWANCE_LIMIT_CODE = "GOOGLE_AI_ULTRA_ALLOWANCE_LIMIT";
const KEY_LINK = "https://aistudio.google.com/apikey";
const ALLOWANCE_THRESHOLD = 300;
function googleRecord(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
const statusByCode = {
	invalid_request: 400,
	invalid_argument: 400,
	unauthenticated: 401,
	unauthorized: 401,
	payment_required: 402,
	permission_denied: 403,
	forbidden: 403,
	not_found: 404,
	too_many_requests: 429,
	resource_exhausted: 429,
	quota_limit_exceeded: 429,
	unavailable: 503,
	service_unavailable: 503,
	deadline_exceeded: 504,
	gateway_timeout: 504
};
const rpcStatus = {
	3: 400,
	4: 504,
	5: 404,
	7: 403,
	8: 429,
	14: 503,
	16: 401
};
function parseErrorBody(value) {
	if (typeof value === "string") {
		const raw = value;
		try {
			value = JSON.parse(raw);
		} catch {
			value = { message: raw };
			for (const event of raw.split(/\r?\n\r?\n/)) {
				const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n").trim();
				if (!data || data === "[DONE]") continue;
				try {
					value = JSON.parse(data);
					break;
				} catch {}
			}
		}
	}
	const envelope = googleRecord(Array.isArray(value) ? value[0] : value);
	const inner = googleRecord(envelope.error);
	return Object.keys(inner).length ? inner : envelope;
}
function statusFrom(value) {
	if (typeof value !== "string" && typeof value !== "number") return;
	const numeric = Number(value);
	if (numeric >= 400 && numeric <= 599) return numeric;
	return rpcStatus[numeric] ?? statusByCode[String(value).toLowerCase()];
}
function duration(value) {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
	const seconds = Number(typeof value === "string" ? value.replace(/s$/, "") : value);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : void 0;
}
function retryAfter(headers, now) {
	const header = headers.get("retry-after");
	if (header === null) return;
	const date = Date.parse(header);
	return duration(header) ?? (Number.isFinite(date) ? Math.max(0, (date - now) / 1e3) : void 0);
}
function unavailableMessage() {
	return "This model or feature is unavailable on Google AI Ultra. Supported models: " + GOOGLE_AI_ULTRA_MODELS.map((model) => model.name).join(", ") + `. You can also use a Gemini API key (${KEY_LINK}).`;
}
function allowanceDecision(waitSeconds) {
	let countdown = "";
	if (waitSeconds !== void 0) {
		const minutes = Math.ceil(waitSeconds / 60);
		const days = Math.floor(minutes / 1440);
		const hours = Math.floor(minutes / 60) % 24;
		const remaining = hours > 0 ? `${hours}h` : "";
		countdown = ` It resets in ${days > 0 ? [`${days}d`, remaining].filter(Boolean).join(" ") : [remaining, `${minutes % 60}m`].filter(Boolean).join(" ")}.`;
	}
	return {
		kind: "allowance_limit",
		status: 429,
		code: GOOGLE_ALLOWANCE_LIMIT_CODE,
		retryable: false,
		waitSeconds,
		message: "You've reached your monthly Google AI Ultra allowance in third-party apps." + countdown + ` Use a Gemini API key (${KEY_LINK}) or wait for it to reset.`
	};
}
function classifyGoogleAiUltraError(httpStatus, value, headers = new Headers(), now = Date.now()) {
	const error = parseErrorBody(value);
	const status = httpStatus ?? statusFrom(error.code) ?? statusFrom(error.status) ?? 500;
	const message = typeof error.message === "string" ? error.message : "";
	const details = Array.isArray(error.details) ? error.details.map(googleRecord) : [];
	const detail = (suffix) => details.find((item) => String(item["@type"]).split("/").at(-1) === "google.rpc." + suffix);
	const reason = detail("ErrorInfo")?.reason;
	const violations = detail("QuotaFailure")?.violations;
	const quotas = Array.isArray(violations) ? violations.map(googleRecord) : [];
	const textWait = /\bretry\s+in\s+(\d+(?:\.\d+)?)s\b/i.exec(message)?.[1];
	const waits = [
		duration(detail("RetryInfo")?.retryDelay),
		retryAfter(headers, now),
		duration(textWait)
	].filter((wait$2) => wait$2 !== void 0);
	const wait$1 = waits.length ? Math.max(...waits) : void 0;
	const terminal = (kind, msg, code = "HTTP_" + status) => ({
		kind,
		status,
		code,
		message: msg,
		retryable: false
	});
	if (status === 429) {
		if (quotas.some((quota) => duration(quota.quotaValue) === 0) || /\blimit:\s*0\b(?!\.)/i.test(message) || wait$1 === void 0 && /please upgrade your tier/i.test(message)) return terminal("model_unavailable", unavailableMessage(), "GOOGLE_AI_ULTRA_MODEL_UNAVAILABLE");
		if (quotas.some((quota) => /month|per30days|week|perday/i.test(String(quota.quotaId))) || /reached (?:your monthly|today's) .*?(?:allowance|limit)|per[\s_-]*(?:month|day)\b/i.test(message) || [
			error.code,
			error.status,
			reason
		].some((code) => String(code).toLowerCase() === "quota_limit_exceeded") || wait$1 !== void 0 && wait$1 >= ALLOWANCE_THRESHOLD) return allowanceDecision(wait$1 !== void 0 && wait$1 >= ALLOWANCE_THRESHOLD ? wait$1 : void 0);
		return {
			kind: "rate_limited",
			status,
			code: "RATE_LIMIT",
			message: "Google AI Ultra request rate exceeded (HTTP 429).",
			retryable: true,
			waitSeconds: wait$1 ?? 15
		};
	}
	if (status === 401) return terminal("unauthorized", GOOGLE_SIGN_IN_AGAIN, "AUTH");
	if (status === 403 && (reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(message))) return terminal("scope_missing", "Google AI Ultra quota access was not granted. Sign in again in Settings → Subscriptions.", "AUTH");
	if (status === 403 && (reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(message))) return terminal("client_or_api_disabled", "Enable the Generative Language API for the configured Google OAuth client and check its approval for Google AI Ultra plan access.");
	if (status === 402 || status === 403) return terminal("not_entitled", `This Google account needs an active eligible Google AI Ultra plan (https://ai.dev/ultra). You can also use a Gemini API key (${KEY_LINK}).`, "HTTP_402");
	if (status === 400) {
		if (/location is not supported|not available in your current location/i.test(message)) return terminal("region_unsupported", "Google AI Ultra is unavailable in this region. See https://ai.google.dev/gemini-api/docs/available-regions.");
		if (/stored interactions|previous_interaction_id/i.test(message)) return terminal("stateless_required", "Google AI Ultra requires stateless Interactions requests.");
		if (/not supported for per-user quota|(?:isn't|aren't) supported for this request/i.test(message)) return terminal("model_unavailable", unavailableMessage());
		return terminal("invalid_argument", "Google AI Ultra rejected the request (HTTP 400). Check the model settings, tool schemas, and input.");
	}
	if (status === 404) return terminal("not_found", "Google AI Ultra endpoint or model not found (HTTP 404). Check the base URL and model ID.");
	if (status === 503 || status === 504) return {
		kind: "transient",
		status,
		code: status === 503 ? "SERVER" : "TIMEOUT",
		message: `Google AI Ultra is temporarily unavailable (HTTP ${status}).`,
		retryable: true
	};
	return terminal("other", `Google AI Ultra request failed (HTTP ${status}).`);
}
function googleAiUltraLlmError(decision) {
	return llmErrorFromFailure({
		message: decision.message,
		code: decision.code,
		status: decision.status,
		...decision.waitSeconds === void 0 ? {} : { providerRetryAfterMs: Math.ceil(decision.waitSeconds * 1e3) }
	});
}
var GoogleAllowanceCooldowns = class {
	until = /* @__PURE__ */ new Map();
	record(account, decision, now = Date.now()) {
		if (decision.kind === "allowance_limit" && decision.waitSeconds !== void 0 && decision.waitSeconds >= ALLOWANCE_THRESHOLD) {
			const until = now + decision.waitSeconds * 1e3;
			this.until.set(account, Math.max(until, this.until.get(account) ?? 0));
		}
	}
	active(account, now = Date.now()) {
		const until = this.until.get(account);
		if (until === void 0) return;
		if (until > now) {
			const remaining = (until - now) / 1e3;
			return allowanceDecision(remaining >= ALLOWANCE_THRESHOLD ? remaining : void 0);
		}
		this.until.delete(account);
	}
	clear(account) {
		this.until.delete(account);
	}
};

//#endregion
//#region src/providers/pool-health.ts
/** Registry key for one pool member. */
function memberKey(provider, account, model) {
	return `${provider}/${account}/${model}`;
}
/** Registry key parking EVERY member of one account (account-level failures). */
function accountKey(provider, account) {
	return `${provider}/${account}/*`;
}
/** Default cooldown when a quota/rate failure carries no `retry-after`. */
const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 6e4;
/** Auth failures recheck after a day; a re-login clears the record immediately. */
const AUTH_COOLDOWN_MS = 1440 * 6e4;
/** Transient server-side failures cool down briefly. */
const TRANSIENT_COOLDOWN_MS = 6e4;
/**
* Providers whose quota windows are model-scoped, so a quota failure on one
* model says nothing about its siblings (for example, Claude’s Opus/Sonnet lanes).
*/
const MODEL_SCOPED_QUOTA_PROVIDERS = new Set(["claude", "antigravity"]);
/** The `retry-after` an adapter propagated through `httpLlmError`, when any. */
function retryAfterMs(error) {
	return error.failure.providerRetryAfterMs;
}
/**
* Classify a member failure. Quota and rate-limit failures cool down (using
* the provider's own `retry-after` when sent, which is more accurate than
* any fixed guess) — account-wide for account-metered providers, per-member
* for model-scoped ones; auth failures park the account until re-login
* (credentials are account-level); server/timeout failures get a short
* per-member cooldown; transport failures and empty completions switch
* without a record (an empty completion can follow from the request, and a
* shared cooldown would stall other sessions that never sent it);
* everything else — most importantly CONTEXT_WINDOW_EXCEEDED and ABORTED —
* is the request's own fault and is rethrown untouched.
* @param error - the failure thrown by a member adapter's stream.
* @param provider - the failing member's provider (decides the quota scope).
* @returns the action the pool should take.
*/
function classifyPoolFailure(error, provider) {
	if (!(error instanceof LlmError)) return { action: "throw" };
	switch (error.code) {
		case GOOGLE_ALLOWANCE_LIMIT_CODE: {
			const cooldownMs = retryAfterMs(error);
			return cooldownMs === void 0 ? { action: "switch" } : {
				action: "switch",
				cooldownMs,
				reason: error.code,
				scope: "account"
			};
		}
		case QUOTA_EXCEEDED_CODE:
		case "RATE_LIMIT": return {
			action: "switch",
			cooldownMs: retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS,
			reason: error.code,
			scope: MODEL_SCOPED_QUOTA_PROVIDERS.has(provider) ? "member" : "account"
		};
		case ACCOUNT_SUSPENDED_CODE:
		case "AUTH":
		case "INVALID_CREDENTIAL":
		case "MISSING_CREDENTIAL": return {
			action: "switch",
			cooldownMs: AUTH_COOLDOWN_MS,
			reason: error.code,
			scope: "account"
		};
		case "SERVER": return {
			action: "switch",
			cooldownMs: (provider === "codex" ? retryAfterMs(error) : void 0) ?? TRANSIENT_COOLDOWN_MS,
			reason: error.code,
			scope: "member"
		};
		case "TIMEOUT": return {
			action: "switch",
			cooldownMs: TRANSIENT_COOLDOWN_MS,
			reason: error.code,
			scope: "member"
		};
		case "EMPTY_RESPONSE":
		case "TRANSPORT": return { action: "switch" };
		case "HTTP_402":
		case "HTTP_404": return {
			action: "switch",
			cooldownMs: TRANSIENT_COOLDOWN_MS,
			reason: error.code,
			scope: "member"
		};
		case CONTEXT_WINDOW_EXCEEDED_CODE:
		case "ABORTED":
		default: return { action: "throw" };
	}
}
/**
* Cooldown registry keyed by {@link memberKey}. A member whose cooldown has
* expired is simply available again — recovery is proven by the next real
* request, not by a background probe.
*/
var PoolHealthRegistry = class {
	records = /* @__PURE__ */ new Map();
	/** Whether a member may serve: neither it nor its whole account is cooling. */
	isMemberAvailable(provider, account, model, now = Date.now()) {
		return this.isAvailable(accountKey(provider, account), now) && this.isAvailable(memberKey(provider, account, model), now);
	}
	/** Whether one registry key is clear right now. */
	isAvailable(key, now = Date.now()) {
		return this.activeRecord(key, now) === void 0;
	}
	/** The reason and recovery time for one key, while its cooldown is active. */
	coolingRecord(key, now = Date.now()) {
		const record$1 = this.activeRecord(key, now);
		return record$1 === void 0 ? void 0 : {
			key,
			...record$1
		};
	}
	activeRecord(key, now) {
		const record$1 = this.records.get(key);
		if (record$1 !== void 0 && record$1.unavailableUntil <= now) {
			this.records.delete(key);
			return;
		}
		return record$1;
	}
	/** Park a member for `cooldownMs`; a longer existing cooldown wins. */
	markUnavailable(key, cooldownMs, reason, now = Date.now()) {
		const until = now + cooldownMs;
		const existing = this.records.get(key);
		if (existing !== void 0 && existing.unavailableUntil > until) return;
		this.records.set(key, {
			unavailableUntil: until,
			reason
		});
	}
	/**
	* Epoch ms at which the earliest cooling record among `keys` recovers;
	* `undefined` when none of them is cooling. The registry is shared by
	* every pool, so the caller passes the keys of ITS members (member and
	* account keys alike) — an unrelated pool's cooldown must not shape this
	* pool's retry hint. Feeds the pool-exhausted error's
	* `providerRetryAfterMs`.
	*/
	earliestRecovery(keys, now = Date.now()) {
		return this.earliestRecoveryRecord(keys, now)?.unavailableUntil;
	}
	/**
	* The earliest-recovering cooling record among `keys` (with the failure
	* code that parked it), or `undefined` when none of them is cooling. Lets
	* an exhausted pool say WHY its members are parked, instead of assuming a
	* rate limit.
	*/
	earliestRecoveryRecord(keys, now = Date.now()) {
		let earliest;
		for (const [key, record$1] of this.records) {
			if (record$1.unavailableUntil <= now) {
				this.records.delete(key);
				continue;
			}
			if (!keys.has(key)) continue;
			if (earliest === void 0 || record$1.unavailableUntil < earliest.unavailableUntil) earliest = {
				key,
				unavailableUntil: record$1.unavailableUntil,
				reason: record$1.reason
			};
		}
		return earliest;
	}
	/** Drop records of one provider, or of a single account when given (auth changes). */
	clear(provider, account) {
		const prefix = account === void 0 ? `${provider}/` : `${provider}/${account}/`;
		for (const key of [...this.records.keys()]) if (key.startsWith(prefix)) this.records.delete(key);
	}
};

//#endregion
//#region src/providers/pool.ts
/** Bound on sticky-session memory; oldest entries evict past it. */
const STICKY_SESSION_LIMIT = 1e3;
/** Exclude pinned routes and configured cross-model or cross-provider chains. */
function autoCodexPool(policy, members) {
	return policy === "auto" && members.every(m => m.provider === "codex" && m.model === members[0].model);
}
/** Match provider plan metadata, never account aliases or user identifiers. */
function codexPlanRank(plan) {
	switch (normalizePlanName(plan)?.replace(/[\s_-]+/g, "").replace(/^chatgpt/, "")) {
		case "plus": return 0;
		case "prolite": return 1;
		case "pro": return 2;
		default: return 3;
	}
}
/** Display form of one member (account shown when pinned). */
function memberLabel(member) {
	return member.account === void 0 ? `${member.provider}/${member.model}` : `${member.provider}/${member.account}/${member.model}`;
}
/** How long a pools snapshot is trusted (auth changes invalidate immediately). */
const POOLS_CACHE_TTL_MS = 5e3;
var PoolAdapter = class extends LlmAdapter {
	/** sessionId|poolId → member key of the last member that served a chunk. */
	sticky = /* @__PURE__ */ new Map();
	/** sessionId|poolId → defaultAccount observed when sticky was pinned. */
	stickyDefaults = /* @__PURE__ */ new Map();
	// Display history is not a routing hint. Keep providers and tier names distinct.
	lastServed = new Map();
	lastPoolAccount(sessionId, provider, model) {
		return this.lastServed.get(JSON.stringify([sessionId, provider, model]));
	}
	/** Messages already warned about — configuration diagnostics repeat every request otherwise. */
	warned = /* @__PURE__ */ new Set();
	/**
	* Short-lived pools snapshot. `owns()` runs on every resolveModel — the
	* model picker issues one per entry — and pool assembly touches every
	* provider's catalog and account store, so recompute at most this often.
	* Auth changes bump {@link generation} so a stale snapshot cannot land.
	*/
	poolsCache;
	poolsInflight;
	generation = 0;
	constructor(options) {
		super();
		this.options = options;
	}
	/** Drop the pools snapshot so the next read reflects the current accounts. */
	invalidate() {
		this.generation += 1;
		this.poolsCache = void 0;
		this.poolsInflight = void 0;
	}
	/** Clear sticky session bindings for one provider (or all providers). */
	clearSticky(provider) {
		if (provider === void 0) {
			this.sticky.clear();
			this.stickyDefaults.clear();
			return;
		}
		const prefix = `${provider}/`;
		for (const [key, value] of [...this.sticky]) {
			if (value.startsWith(prefix)) {
				this.sticky.delete(key);
				this.stickyDefaults.delete(key);
			}
		}
	}
	/** Warn once per distinct message (pools() runs on every request). */
	warnOnce(message) {
		if (this.warned.has(message)) return;
		this.warned.add(message);
		this.options.onWarn(message);
	}
	/** Drop members whose adapter is not registered (copy — caller state is shared). */
	usable(pools) {
		const result = new Map(pools);
		for (const [id, definition] of [...result]) {
			const kept = definition.members.filter((member) => this.options.adapters[member.provider] !== void 0);
			if (kept.length === 0) result.delete(id);
			else if (kept.length < definition.members.length) result.set(id, {
				...definition,
				members: kept
			});
		}
		return result;
	}
	/** Account pools (auto-aggregated plus config overrides) with usable members. */
	async familyPools() {
		return this.usable(new Map(await this.options.families()));
	}
	/** All pools (account pools merged with extra tiers) with usable members. */
	async pools() {
		const cached = this.poolsCache;
		if (cached !== void 0 && Date.now() - cached.at < POOLS_CACHE_TTL_MS) return cached.pools;
		const gen = this.generation;
		this.poolsInflight ??= this.assemblePools().then((pools) => {
			if (this.generation === gen) this.poolsCache = {
				at: Date.now(),
				pools
			};
			return pools;
		}).finally(() => {
			this.poolsInflight = void 0;
		});
		return this.poolsInflight;
	}
	/** Recompute the pools snapshot (account pools merged with extra tiers). */
	async assemblePools() {
		const pools = await this.familyPools();
		for (const [id, members] of Object.entries(this.options.tiers)) {
			if (members.length === 0) continue;
			const owner = members[0].provider;
			const key = poolKey(owner, id);
			if (pools.has(key)) this.warnOnce(`tier pool "${id}" overrides the account pool of the same id under ${owner}`);
			pools.set(key, {
				members,
				extra: true
			});
		}
		return this.usable(pools);
	}
	/**
	* Extra picker rows one provider lists (configured tiers). Account pools
	* reuse the catalog entry of the same wire id, so they are not listed
	* again — the picker stays one row per model in ChatGPT / Claude / ….
	*/
	async modelsForProvider(provider) {
		const pools = await this.pools();
		const models = [];
		for (const [key, definition] of pools) {
			if (definition.extra !== true) continue;
			if (!key.startsWith(`${provider}/`)) continue;
			const id = key.slice(provider.length + 1);
			models.push({
				provider,
				id,
				name: definition.name ?? id,
				...definition.description === void 0 ? {} : { description: definition.description }
			});
		}
		return models;
	}
	/**
	* Whether `model` on `provider`'s route is served here (several accounts
	* fail over, one account is pinned, or a configured tier).
	*/
	async owns(provider, model) {
		return (await this.pools()).has(poolKey(provider, model));
	}
	/**
	* Resolve every member's account (config members may omit it to mean "the
	* default account") and drop members with no resolvable login. Duplicates
	* collapse — an explicitly pinned account and the default may coincide.
	*/
	async concrete(members) {
		const seen = /* @__PURE__ */ new Set();
		const resolved = [];
		for (const member of members) {
			const requested = member.account ?? await this.options.defaultAccount(member.provider);
			if (requested === void 0) continue;
			const account = await (this.options.resolveAccount?.(member.provider, requested) ?? Promise.resolve(requested));
			const key = memberKey(member.provider, account, member.model);
			if (seen.has(key)) continue;
			seen.add(key);
			resolved.push({
				provider: member.provider,
				account,
				model: member.model
			});
		}
		return resolved;
	}
	/**
	* Resolve a pool model to the conservative INTERSECTION of its members'
	* capabilities: the smallest context window and output cap, the reasoning
	* efforts every member supports, and the modalities all of them accept —
	* so a request valid for the pool stays valid after a failover. Capability
	* metadata is account-specific, so every distinct member is resolved.
	*/
	async resolveModel(provider, model, signal) {
		return (await this.prepareCall(provider, model, signal)).model;
	}
	async prepareCall(provider, model, signal) {
		const definition = (await withAbortSignal(() => this.pools(), signal)).get(poolKey(provider, model));
		if (definition === void 0) throw new LlmError(`unknown pool model "${model}"`, "NO_ADAPTER");
		const resolved = [];
		let lastFailure;
		const members = await withAbortSignal(() => this.concrete(definition.members), signal);
		const eligible = [];
		for (const member of members) {
			const adapter = this.options.adapters[member.provider];
			if (adapter === void 0) continue;
			try {
				resolved.push(await withAbortSignal(() => adapter.resolveOwnModel(member.provider, member.model, member.account), signal));
				eligible.push(member);
			} catch (error) {
				signal?.throwIfAborted();
				lastFailure = error;
				this.warnOnce(`pool "${model}": member ${memberLabel(member)} failed to resolve (${error instanceof Error ? error.message : String(error)}); excluding it`);
			}
		}
		if (resolved.length === 0) throw new LlmError(`pool "${model}" has no usable member`, "NO_ADAPTER", { ...lastFailure === void 0 ? {} : { cause: lastFailure } });
		const contextWindows = resolved.map((info) => info.context?.contextWindow).filter(isNumber);
		const maxTokens = resolved.map((info) => info.defaultMaxTokens).filter(isNumber);
		const reasoning = intersectReasoning(resolved);
		const modalities = intersectModalities(resolved);
		return {
			model: {
				provider,
				id: model,
				name: definition.name ?? resolved.find(info => info.id === model)?.name ?? model,
				...definition.description === void 0 ? {} : { description: definition.description },
				...contextWindows.length > 0 ? { context: { contextWindow: Math.min(...contextWindows) } } : {},
				...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
				...reasoning === void 0 ? {} : { reasoning },
				...modalities === void 0 ? {} : { inputModalities: modalities }
			},
			stream: (options) => this.streamMembers(options, eligible, members)
		};
	}
	async *stream(options) {
		const definition = (await withAbortSignal(() => this.pools(), options.signal)).get(poolKey(options.provider, options.model));
		if (definition === void 0) throw new LlmError(`unknown pool model "${options.model}"`, "NO_ADAPTER");
		const members = await withAbortSignal(() => this.concrete(definition.members), options.signal);
		yield* this.streamMembers(options, members);
	}
	// Constrain the pool BEFORE filtering cooldowns, quota or ranking by urgency.
	async allowedMembers(options, members, policy) {
		if (policy === "auto" || !members.length) return { allowed: members, defaultAccount: void 0 };
		const { model, sessionId } = options;
		const provider = members[0].provider;
		const preferred = await this.options.defaultAccount(provider);
		const sKey = sessionId === void 0 ? void 0 : stickyKey(model, sessionId);
		const pinned = sKey === void 0 ? void 0 : this.sticky.get(sKey);
		const pinnedDefault = sKey === void 0 ? void 0 : this.stickyDefaults.get(sKey);
		let anchor;
		if (pinned !== void 0 && (pinnedDefault === void 0 || pinnedDefault === preferred)) {
			anchor = members.find(m => memberKey(m.provider, m.account, m.model) === pinned);
		}
		if (!anchor) {
			if (sKey !== void 0 && pinned !== void 0) {
				this.sticky.delete(sKey);
				this.stickyDefaults.delete(sKey);
			}
			anchor = members.find(m => m.provider === provider && m.account === preferred) ?? members[0];
		}
		if (policy !== "same-plan") return { allowed: [anchor], defaultAccount: preferred };
		const plans = await this.options.accountPlans(anchor.provider, new Set(members.map(member => member.account)));
		const plan = plans.get(anchor.account);
		if (!plan || /^(unknown|none|n\/a)$/i.test(plan)) return { allowed: [anchor], defaultAccount: preferred };
		return {
			allowed: members.filter(m => m.provider === anchor.provider && plans.get(m.account) === plan),
			defaultAccount: preferred
		};
	}
	policyFailure(error, policy) {
		if (policy === "auto" || !(error instanceof LlmError) || ![QUOTA_EXCEEDED_CODE, "RATE_LIMIT"].includes(error.code)) return error;
		if (policy === "manual") return new LlmError("当前账号额度已耗尽或限流，已停止自动切换。请在设置中切换默认账号，或直接在模型选择器中选择其他账号后重试。", QUOTA_EXCEEDED_CODE);
		return llmErrorFromFailure({ ...error.failure, message: error.message, code: "RATE_LIMIT", providerRetryAfterMs: retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS });
	}
	markCooldown(member, classification) {
		if (!("cooldownMs" in classification)) return;
		const { provider, account, model } = member;
		this.options.health.markUnavailable(classification.scope === "account" ? accountKey(provider, account) : memberKey(provider, account, model), classification.cooldownMs, classification.reason);
		if (classification.reason === QUOTA_EXCEEDED_CODE || classification.reason === "RATE_LIMIT") this.options.usage.expire(provider, account);
	}
	// Once content has escaped, never concatenate a second account's response.
	// Keep the provider delay on the failed account, not on DSH's next step attempt.
	lateCodexLimit(member, candidates, failure) {
		if (failure.code !== "RATE_LIMIT" && failure.code !== QUOTA_EXCEEDED_CODE) return failure;
		this.markCooldown(member, classifyPoolFailure(llmErrorFromFailure(failure), member.provider));
		if (!candidates.some(m => m.account !== member.account && this.options.health.isMemberAvailable(m.provider, m.account, m.model))) return failure;
		const { providerRetryAfterMs: _accountDelay, ...rest } = failure;
		return { ...rest, code: "RATE_LIMIT" };
	}
	async *streamMembers(options, members, original = members) {
		const policy = this.options.switchPolicy?.(options.provider) ?? "wait";
		const { allowed, defaultAccount } = await withAbortSignal(() => this.allowedMembers(options, original, policy), options.signal);
		members = members.filter(m => allowed.includes(m));
		if (!members.length) throw new LlmError("当前策略允许的账号不可用，请手动选择账号。", "NO_ADAPTER");
		const codexAuto = autoCodexPool(policy, original);
		const candidates = await withAbortSignal(() => this.select(options.model, members, options.sessionId, policy, codexAuto), options.signal);
		if (candidates.length === 0) throw this.policyFailure(this.exhausted(options.model, members), policy);
		let lastFailure;
		let tried = 0;
		const retryable = [];
		for (const member of candidates) {
			options.signal?.throwIfAborted();
			const adapter = this.options.adapters[member.provider];
			if (adapter === void 0) continue;
			tried += 1;
			const iterator = streamAccountWithReplay(adapter, {
				...options,
				provider: member.provider
			}, member.account, member.model, this.options.onRequestEnd)[Symbol.asyncIterator]();
			let first;
			const leadingUsage = [];
			try {
				first = await iterator.next();
				while (!first.done && first.value.type === "usage") {
					leadingUsage.push(first.value);
					first = await iterator.next();
				}
				if (first.done === true) throw new LlmError(`${memberLabel(member)} returned an empty stream`, EMPTY_RESPONSE_CODE);
				if (first.value.type === "finish" && first.value.reason.kind === "error") {
					const failure$1 = first.value.reason.failure;
					throw llmErrorFromFailure(failure$1);
				}
			} catch (error) {
				try {
					await iterator.return?.();
				} catch {}
				options.signal?.throwIfAborted();
				const classification = classifyPoolFailure(error, member.provider);
				if (classification.action === "throw") throw error;
				this.markCooldown(member, classification);
				this.options.onWarn(`pool "${options.model}": ${memberLabel(member)} failed before any output (${describeFailure(error)}); trying the next member`);
				lastFailure = {
					member,
					error
				};
				if (error instanceof LlmError && (error.code === EMPTY_RESPONSE_CODE || error.code === "TRANSPORT")) retryable.push(lastFailure);
				continue;
			}
			this.remember(options.model, options.sessionId, member, defaultAccount);
			try {
				yield* leadingUsage;
				yield first.value;
				while (true) {
					let next;
					try {
						next = await iterator.next();
					} catch (error) {
						if (!codexAuto || options.signal?.aborted || !(error instanceof LlmError)) throw error;
						const failure = this.lateCodexLimit(member, candidates, error.failure);
						if (failure === error.failure) throw error;
						throw llmErrorFromFailure(failure, { cause: error });
					}
					if (next.done) break;
					const chunk = next.value;
					if (codexAuto && !options.signal?.aborted && chunk.type === "finish" && chunk.reason.kind === "error") {
						const failure = this.lateCodexLimit(member, candidates, chunk.reason.failure);
						yield { ...chunk, reason: { ...chunk.reason, failure } };
					} else yield chunk;
				}
			} finally {
				try {
					await iterator.return?.();
				} catch {}
			}
			return;
		}
		// A later quota failure must not override a still-retryable network failure.
		const retry = retryable.findLast(({ member }) => this.options.health.isMemberAvailable(member.provider, member.account, member.model));
		throw this.policyFailure(this.exhausted(options.model, members, retry ?? lastFailure, tried, retry !== void 0), policy);
	}
	/**
	* Health and known quota exhaustion filter every strategy. An applicable
	* window at >=100% is skipped unless Codex reports remaining credits; those
	* accounts stay eligible but rank after every account that still has
	* included quota. Within one plan, `quota_aware` ranks by urgency, then
	* tries near-full (95–<100%) members by urgency too. Members without
	* telemetry score zero. Stickiness cannot retain an exhausted member, or
	* a credit-funded member while included quota remains; within the preferred
	* class it uses `switchMargin`.
	*/
	async select(poolId, members, sessionId, policy = "auto", codexAuto = autoCodexPool(policy, members)) {
		const usable = members.filter((member) => this.options.adapters[member.provider] !== void 0 && this.options.health.isMemberAvailable(member.provider, member.account, member.model));
		if (usable.length === 0) return [];
		const quotas = new Map(await Promise.all(usable.map(async (member) => [member, await this.options.usage.quotaFor(member, this.options.strategy === "quota_normalized")])));
		const eligible = usable.filter((member) => !quotas.get(member)?.exhausted);
		if (eligible.length === 0) {
			if (policy !== "auto") {
				const now = Date.now();
				const delay = Math.min(...usable.map(m => quotas.get(m).resetAt > now ? quotas.get(m).resetAt - now : DEFAULT_QUOTA_COOLDOWN_MS));
				for (const m of usable) this.options.usage.expire(m.provider, m.account);
				throw this.policyFailure(llmErrorFromFailure({ code: "RATE_LIMIT", message: `pool "${poolId}": 当前策略允许的账号额度已耗尽`, providerRetryAfterMs: delay }), policy);
			}
			const message = `pool "${poolId}": all currently usable accounts have exhausted subscription quota (>=100% in an applicable window) and have no remaining Codex credits. Request stopped. Wait for a quota reset, add credits, or refresh this account’s usage in Settings > Subscriptions after using a reset card. 订阅额度已耗尽且没有剩余 Codex credits，已停止请求。补充 credits 或使用重置卡后，请在设置 → 订阅中刷新对应账号的用量。`;
			this.options.onWarn(message);
			throw new LlmError(message, QUOTA_EXCEEDED_CODE);
		}
		const included = eligible.filter((member) => quotas.get(member)?.creditFunded !== true);
		const creditFunded = eligible.filter((member) => quotas.get(member)?.creditFunded === true);
		const pinned = sessionId === void 0 ? void 0 : this.sticky.get(stickyKey(poolId, sessionId));
		if (included.length === 0) return this.rankGroup(creditFunded, quotas, pinned);
		let groups = [included];
		if (codexAuto && included.length > 1) {
			// Prefer the plan from the very same quota poll; only consult stored
			// login metadata for accounts whose usage did not identify a plan.
			const missing = new Set(included.filter(m => !normalizePlanName(quotas.get(m)?.plan)).map(m => m.account));
			let plans;
			if (missing.size && this.options.accountPlans) try {
				plans = await this.options.accountPlans("codex", missing, { loginOnly: true });
			} catch {
				this.warnOnce("Codex plan lookup unavailable; keeping unclassified accounts as fallbacks");
			}
			const byPlan = Map.groupBy(included, m => codexPlanRank(missing.has(m.account) ? plans?.get(m.account) : quotas.get(m).plan));
			groups = [...byPlan.keys()].sort((a, b) => a - b).map(rank => byPlan.get(rank));
		}
		return [...groups.flatMap(group => this.rankGroup(group, quotas, pinned)), ...creditFunded];
	}
	/** Stickiness and the 95% threshold are tie-breakers, not reasons to upgrade plans. */
	rankGroup(group, quotas, pinned) {
		const stickyMember = pinned === void 0 ? void 0 : group.find(m => memberKey(m.provider, m.account, m.model) === pinned);
		if (this.options.strategy === "priority") return stickyMember === void 0 ? group : [stickyMember, ...group.filter(m => m !== stickyMember)];
		const scored = group.filter((member) => quotas.get(member)?.available === true);
		const nearFull = group.filter((member) => quotas.get(member)?.available === false);
		const byUrgency = (a, b) => (quotas.get(b)?.urgency ?? 0) - (quotas.get(a)?.urgency ?? 0);
		scored.sort(byUrgency);
		nearFull.sort(byUrgency);
		if (stickyMember !== void 0 && scored.includes(stickyMember)) {
			const best = scored[0];
			const stickyUrgency = quotas.get(stickyMember)?.urgency ?? 0;
			const bestUrgency = quotas.get(best)?.urgency ?? 0;
			if (best === stickyMember || bestUrgency <= stickyUrgency * this.options.switchMargin) {
				scored.splice(scored.indexOf(stickyMember), 1);
				scored.unshift(stickyMember);
			}
		} else if (scored.length === 0 && stickyMember !== void 0 && nearFull.includes(stickyMember)) {
			nearFull.splice(nearFull.indexOf(stickyMember), 1);
			nearFull.unshift(stickyMember);
		}
		return [...scored, ...nearFull];
	}
	/** Pin the serving member to the session (with bounded memory). */
	remember(poolId, sessionId, member, defaultAccount = void 0) {
		if (sessionId === void 0) return;
		const route = JSON.stringify([sessionId, member.provider, poolId]);
		this.lastServed.delete(route);
		if (this.lastServed.size >= STICKY_SESSION_LIMIT) this.lastServed.delete(this.lastServed.keys().next().value);
		this.lastServed.set(route, member.account);
		const key = stickyKey(poolId, sessionId);
		this.sticky.delete(key);
		this.stickyDefaults.delete(key);
		if (this.sticky.size >= STICKY_SESSION_LIMIT) {
			const oldest = this.sticky.keys().next();
			if (oldest.done !== true) {
				this.sticky.delete(oldest.value);
				this.stickyDefaults.delete(oldest.value);
			}
		}
		this.sticky.set(key, memberKey(member.provider, member.account, member.model));
		if (defaultAccount !== void 0) this.stickyDefaults.set(key, defaultAccount);
	}
	/**
	* The error for an exhausted pool. It says WHY (issue #139): the last
	* member failure of this request when members were tried, or the cooling
	* record that kept every member out of the candidate set — and its `code`
	* is that failure's own code, never a synthetic `RATE_LIMIT` (a transport
	* blip on a single-member pool used to be reported as a rate limit). The
	* earliest recovery hint is scoped to THIS pool's members (the health
	* registry is shared across pools). `retryNow` drops the hint: a member
	* with a transport failure or empty completion keeps no cooldown and can be retried
	* at once, so another member's cooldown must not set the wait.
	*/
	exhausted(model, pool, last, tried = 0, retryNow = false) {
		const keys = /* @__PURE__ */ new Set();
		const accounts = /* @__PURE__ */ new Set();
		for (const member of pool) {
			const account = accountKey(member.provider, member.account);
			accounts.add(account);
			keys.add(memberKey(member.provider, member.account, member.model));
			keys.add(account);
		}
		const now = Date.now();
		const health = this.options.health;
		const allAtAllowanceLimit = !retryNow && accounts.size > 0 && [...accounts].every((key) => health.coolingRecord(key, now)?.reason === GOOGLE_ALLOWANCE_LIMIT_CODE);
		const cooling = retryNow ? void 0 : health.earliestRecoveryRecord(allAtAllowanceLimit ? accounts : keys, now);
		const retryAfterMs$1 = cooling === void 0 ? void 0 : Math.max(cooling.unavailableUntil - now, 1);
		const recovers = retryAfterMs$1 === void 0 ? "" : ` recovers in ${formatDuration(retryAfterMs$1)}`;
		const allowance = allAtAllowanceLimit && retryAfterMs$1 !== void 0 ? allowanceDecision(retryAfterMs$1 / 1e3) : void 0;
		let message;
		let code;
		if (allowance !== void 0) {
			code = allowance.code;
			message = `pool "${model}" exhausted. ${allowance.message}`;
		} else if (last !== void 0) {
			const { member, error } = last;
			code = error instanceof LlmError ? error.code : "TRANSPORT";
			message = `pool "${model}" exhausted: ${tried} of ${pool.length} member(s) failed; ${retryNow ? "retryable" : "last"} ${member.provider}/${member.model} (${describeFailure(error)})` + (cooling === void 0 ? "" : `; earliest member${recovers}`);
		} else if (cooling !== void 0) {
			code = cooling.reason;
			message = `pool "${model}" exhausted: every member is cooling down; ${cooling.key} (${cooling.reason})${recovers}`;
		} else {
			code = "NO_ADAPTER";
			message = `pool "${model}" exhausted: no usable member`;
		}
		const failure$1 = last?.error instanceof LlmError ? last.error.failure : void 0;
		const status = failure$1?.status ?? allowance?.status;
		this.options.onWarn(message);
		return llmErrorFromFailure({
			message,
			code,
			...retryAfterMs$1 === void 0 ? {} : { providerRetryAfterMs: retryAfterMs$1 },
			...status === void 0 ? {} : { status },
			...failure$1?.requestId === void 0 ? {} : { requestId: failure$1.requestId }
		}, last === void 0 ? void 0 : { cause: last.error });
	}
};
/** `CODE: message` for an LlmError, the message alone otherwise. */
function describeFailure(error) {
	if (error instanceof LlmError) return `${error.code}: ${error.message}`;
	return error instanceof Error ? error.message : String(error);
}
/** Compact human duration (`42s`, `4m12s`, `35h00m`). */
function formatDuration(ms) {
	const total = Math.max(1, Math.round(ms / 1e3));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor(total % 3600 / 60);
	const seconds = total % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}
function stickyKey(poolId, sessionId) {
	return `${String(sessionId)}|${poolId}`;
}
function isNumber(value) {
	return value !== void 0;
}
/** Reasoning efforts every member supports (id intersection, first member's order). */
function intersectReasoning(resolved) {
	const [first, ...rest] = resolved;
	if (first?.reasoning === void 0) return void 0;
	const efforts = first.reasoning.efforts.filter((effort) => rest.every((info) => info.reasoning?.efforts.some((other) => other.id === effort.id) === true));
	if (efforts.length === 0) return void 0;
	const defaultEffort = first.reasoning.defaultEffort !== void 0 && efforts.some((effort) => effort.id === first.reasoning?.defaultEffort) ? first.reasoning.defaultEffort : void 0;
	return {
		efforts,
		...defaultEffort === void 0 ? {} : { defaultEffort }
	};
}
/** Modalities all members accept; undefined when any member leaves it unknown. */
function intersectModalities(resolved) {
	const [first, ...rest] = resolved;
	if (first?.inputModalities === void 0) return void 0;
	const modalities = first.inputModalities.filter((modality) => rest.every((info) => info.inputModalities?.includes(modality) === true));
	return modalities.length === 0 ? void 0 : modalities;
}

//#endregion
//#region src/providers/image-pool.ts
var ImageAccountPool = class {
	health = new PoolHealthRegistry();
	sticky = /* @__PURE__ */ new WeakMap();
	constructor(options = {}) {
		this.options = options;
	}
	/** Login/logout clears cooling image members and stale session affinity. */
	clear(provider, account) {
		this.health.clear(provider, account);
		this.sticky = /* @__PURE__ */ new WeakMap();
	}
	async request(request) {
		const { provider, tokens, signal, owner, send, rateLimitReset } = request;
		signal.throwIfAborted();
		const accounts = await tokens.list();
		if (accounts.length === 0) {
			await tokens.session();
			throw new LlmError("image_generate: no image account is logged in", "MISSING_CREDENTIAL");
		}
		const pooling = this.options.enabled !== false;
		const members = (pooling ? accounts : accounts.slice(0, 1)).map((entry) => entry.key);
		const sticky = pooling && owner !== void 0 ? this.sticky.get(owner)?.get(provider) : void 0;
		const ordered = sticky !== void 0 && members.includes(sticky) ? [sticky, ...members.filter((key) => key !== sticky)] : members;
		let lastError;
		for (const account of ordered) {
			signal.throwIfAborted();
			const key = memberKey(provider, account, "images");
			if (pooling && !this.health.isAvailable(key)) continue;
			let failure$1;
			try {
				let session = await tokens.session(account);
				signal.throwIfAborted();
				let response = await send(session);
				if (response.status === 401) {
					await response.body?.cancel();
					session = await tokens.session(account, true);
					signal.throwIfAborted();
					response = await send(session);
				}
				signal.throwIfAborted();
				if (response.ok) {
					if (pooling && owner !== void 0) {
						let affinity = this.sticky.get(owner);
						if (affinity === void 0) {
							affinity = /* @__PURE__ */ new Map();
							this.sticky.set(owner, affinity);
						}
						affinity.set(provider, account);
					}
					return response;
				}
				failure$1 = await httpLlmError(response, "image_generate", { rateLimitReset });
				if (![
					401,
					402,
					403,
					404,
					429
				].includes(response.status)) throw failure$1;
			} catch (error) {
				signal.throwIfAborted();
				if (!(error instanceof LlmError) || ![
					ACCOUNT_SUSPENDED_CODE,
					"AUTH",
					"INVALID_CREDENTIAL",
					"MISSING_CREDENTIAL",
					"RATE_LIMIT",
					"HTTP_402",
					"HTTP_404"
				].includes(error.code)) throw error;
				failure$1 = error;
			}
			if (!pooling) throw failure$1;
			const delay = failure$1.failure.providerRetryAfterMs ?? (failure$1.code === "RATE_LIMIT" ? DEFAULT_QUOTA_COOLDOWN_MS : [
				ACCOUNT_SUSPENDED_CODE,
				"AUTH",
				"INVALID_CREDENTIAL",
				"MISSING_CREDENTIAL"
			].includes(failure$1.code) ? AUTH_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS);
			this.health.markUnavailable(key, delay, failure$1.code);
			this.options.onWarn?.(`image pool ${provider}: account ${members.indexOf(account) + 1}/${members.length} rejected (${failure$1.code}); checking remaining accounts`);
			lastError = failure$1;
		}
		if (lastError !== void 0) throw lastError;
		const recovery = this.health.earliestRecovery(new Set(members.map((account) => memberKey(provider, account, "images"))));
		throw new LlmError(`image_generate: all ${provider} image accounts are cooling down`, "RATE_LIMIT", { ...recovery === void 0 ? {} : { providerRetryAfterMs: Math.max(0, recovery - Date.now()) } });
	}
};

//#endregion
//#region src/tools/registration.ts
/** Tool names owned by this plugin and their collision fallbacks. */
const TOOL_ALIASES = {
	x_search: "dsh_subscriptions_x_search",
	video_generate: "dsh_subscriptions_video_generate",
	image_generate: "dsh_subscriptions_image_generate"
};
/** Register a tool under its canonical name, then a plugin-scoped alias. */
function registerWithAlias(registry, definition, warn = (message) => console.warn(message)) {
	try {
		return {
			name: definition.name,
			dispose: registry.register(definition)
		};
	} catch (error) {
		const alias = TOOL_ALIASES[definition.name];
		if (alias === void 0) throw error;
		try {
			return {
				name: alias,
				dispose: registry.register({
					...definition,
					name: alias
				})
			};
		} catch (aliasError) {
			warn(`dsh-plugin-subscriptions: tool ${JSON.stringify(definition.name)} and alias ${JSON.stringify(alias)} are already registered; skipping (${aliasError instanceof Error ? aliasError.message : String(aliasError)})`);
			return;
		}
	}
}

//#endregion
//#region src/usage/snapshot-hook.ts
/**
* Wrap every present fetcher of `fetchers` in place so each successful fetch
* is reported to `observe` after it completes. A failed fetch is not
* reported. An observer exception goes to `onWarn` and never reaches the
* fetch caller, which always receives the fetcher's own snapshot.
* Call it once per table: a second call wraps the wrappers, and every fetch
* would then be observed twice.
* @returns the same `fetchers` object.
*/
function observeUsageFetchers(fetchers, observe, onWarn = () => void 0, now = Date.now) {
	for (const provider of Object.keys(fetchers)) {
		const fetcher = fetchers[provider];
		if (fetcher === void 0) continue;
		fetchers[provider] = async (account, signal) => {
			const snapshot = await fetcher(account, signal);
			try {
				observe(provider, account, snapshot, now());
			} catch (error) {
				onWarn(`usage window tracking failed for ${provider}: ${errorMessage(error)}`);
			}
			return snapshot;
		};
	}
	return fetchers;
}

//#endregion
//#region src/usage/host-events.ts
/** The session event types the fold reads; every other type is ignored. */
const HOST_EVENT = {
	assistantMessage: "assistant/message",
	assistantAttempt: "assistant/attempt",
	compactionSummary: "compaction/summary",
	requestContext: "request/context",
	retryStarted: "llm/retry-started"
};
/** The raw stream record that wraps one unpacked chunk (`AssistantStreamRecord`), and the usage chunk type. */
const HOST_STREAM = {
	rawRecord: "chunk",
	usageChunk: "usage"
};

//#endregion
//#region src/usage/pre-tracking.ts
/** What {@link PreTrackingFolder.count} returns for a sample rejected whole, as opposed to one merely not counted. */
const REJECTED = Symbol("rejected");
/** How a scan failure or a skipped session's reason is told in a warning. */
const FAILURE_REASON = {
	codePattern: /^[A-Z][A-Z0-9_]*$/,
	unknownReason: "no error code",
	lockHeld: "USAGE_LOCK_HELD"
};
/** The reason a warning gives for `error`: its code when that is a plain identifier, else a fixed word. */
function failureReason(error) {
	const code = errorCode(error);
	return code !== void 0 && FAILURE_REASON.codePattern.test(code) ? code : FAILURE_REASON.unknownReason;
}
function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function routeOf(value) {
	if (!isObject(value) || typeof value.provider !== "string" || value.provider === "" || typeof value.model !== "string") return void 0;
	return {
		provider: value.provider,
		model: value.model
	};
}
/**
* A DSH token-usage value, or `undefined` when there is none. Its buckets
* are checked by the caller, so a usage object with a missing required
* bucket is counted as invalid rather than passed over.
*/
function usageOf(value) {
	return isObject(value) ? value : void 0;
}
/** The last raw usage chunk of a compact stream (dsh-llm `lastAssistantStreamChunk(stream, 'usage')`). */
function lastStreamUsage(stream) {
	if (!Array.isArray(stream)) return void 0;
	for (let at = stream.length - 1; at >= 0; at--) {
		const record$1 = stream[at];
		if (!isObject(record$1) || record$1.type !== HOST_STREAM.rawRecord || !isObject(record$1.chunk)) continue;
		if (record$1.chunk.type === HOST_STREAM.usageChunk) return usageOf(record$1.chunk.usage);
	}
}
function isTurnStep(data) {
	return typeof data.turn === "number" && typeof data.step === "number";
}
/**
* Whether `value` is a finite, non-negative epoch-millisecond time. A stored
* log carries whatever an earlier DSH wrote, so an event can have `null`
* (which compares below every number) or another value no day bucket can
* name; such an event is skipped rather than put in a 1970 bucket.
*/
function isEventTime(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
/**
* The UTC date of an event time, 'YYYY-MM-DD', or `undefined` when the time
* is no date a day bucket can name. The fold rejects such a sample whole, so
* the daily sums always add up to the model totals.
*/
function utcDay(time) {
	if (!isEventTime(time)) return void 0;
	const date = new Date(time);
	if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) return void 0;
	return date.toISOString().slice(0, 10);
}
/**
* Folds DSH session logs into per-provider, per-model totals of the usage
* before `trackingStartedAt` (PRE-FOLD). Pure: no clock, no I/O. Logs are
* added one at a time, so a scan never holds more than one in memory.
*
* Counted events:
* - `assistant/message`: its `usage`, else the last usage chunk of its
*   stream; route from `message.source`, else the latest `request/context`.
* - `assistant/attempt`: the last usage chunk of its stream; route from the
*   latest `request/context`.
* - `compaction/summary`: its `usage` and its own route.
* Every other event type is ignored, so an unknown type never fails a scan.
*
* Only events strictly before `trackingStartedAt` count: one at the instant
* belongs to the window entries (PRE-STRADDLE). The first
* `inheritedEventCount` events of a fork are its parent's and are counted
* there; a `request/context` among them still sets the route of the child's
* own events, because DSH logs it only when the route changes.
*/
var PreTrackingFolder = class {
	totals = Object.fromEntries(USAGE_TRACKED_PROVIDERS.map((provider) => [provider, {}]));
	days = Object.fromEntries(USAGE_TRACKED_PROVIDERS.map((provider) => [provider, {}]));
	unattributed = 0;
	invalid = 0;
	constructor(trackingStartedAt) {
		this.trackingStartedAt = trackingStartedAt;
	}
	/** Fold one session's complete log. */
	add(log) {
		const inherited = Math.max(0, log.inheritedEventCount);
		let context;
		let slot;
		for (const [index, event] of log.events.entries()) {
			const own = index >= inherited && isEventTime(event.time) && event.time < this.trackingStartedAt;
			if (event.type === HOST_EVENT.requestContext) context = routeOf(event.data) ?? context;
			else if (event.type === HOST_EVENT.retryStarted) {
				if (slot !== void 0 && isObject(event.data) && slot.turn === event.data.turn && slot.step === event.data.step) slot = void 0;
			} else if (event.type === HOST_EVENT.compactionSummary) {
				if (own && isObject(event.data)) this.count(routeOf(event.data), usageOf(event.data.usage), event.time);
			} else {
				const sample = this.sampleOf(event, context);
				if (sample !== void 0) slot = this.place(slot, sample, own);
			}
		}
	}
	/** The totals so far: the daily sums, and their sum per model. */
	result() {
		const days = Object.fromEntries(USAGE_TRACKED_PROVIDERS.map((provider) => [provider, structuredClone(pruneDays(this.days[provider]))]));
		return {
			totals: Object.fromEntries(USAGE_TRACKED_PROVIDERS.map((provider) => [provider, modelsOfDays(days[provider])])),
			days,
			unattributed: this.unattributed,
			invalid: this.invalid
		};
	}
	/** The usage sample of an assistant settlement, with its slot, route and event time; `undefined` for any other event or none. */
	sampleOf(event, context) {
		if (event.type !== HOST_EVENT.assistantMessage && event.type !== HOST_EVENT.assistantAttempt) return void 0;
		const data = event.data;
		if (!isObject(data) || !isTurnStep(data)) return void 0;
		const isMessage = event.type === HOST_EVENT.assistantMessage;
		const usage = (isMessage ? usageOf(data.usage) : void 0) ?? lastStreamUsage(data.stream);
		if (usage === void 0) return void 0;
		const route = routeOf(isMessage && isObject(data.message) ? data.message.source : void 0) ?? context;
		return {
			turn: data.turn,
			step: data.step,
			usage,
			at: event.time,
			...route === void 0 ? {} : { route }
		};
	}
	/**
	* dsh-token-meter's `tokenUsage` rule: a sample in the same (turn,
	* step) slot as the previous one replaces it, so its counts are taken
	* out again before the new ones are added. A replaced sample that was not
	* counted here (inherited, at or after the start, unattributed or
	* rejected) has nothing to take out. A sample that is not counted itself
	* replaces nothing: at or after the tracking start it belongs to the
	* window entries, which count every request on its own, so the earlier
	* sample stays in this total. A rejected sample is skipped whole,
	* as if it were not logged: the slot and the sample it would replace stay
	*.
	* @returns the slot held after the sample.
	*/
	place(previous, sample, own) {
		if (!own) return {
			turn: sample.turn,
			step: sample.step
		};
		const replaced = previous?.turn === sample.turn && previous.step === sample.step ? previous.counted : void 0;
		if (replaced !== void 0) this.removeCounted(replaced);
		const counted = this.count(sample.route, sample.usage, sample.at);
		if (counted === REJECTED) {
			if (replaced !== void 0) this.addCounted(replaced);
			return previous;
		}
		return {
			turn: sample.turn,
			step: sample.step,
			...counted === void 0 ? {} : { counted }
		};
	}
	/** Add one sample to its provider's daily and model totals; `undefined` when it was not added, {@link REJECTED} when it was rejected whole. */
	count(route, usage, at) {
		if (usage === void 0) return void 0;
		const counts = usageCounts(usage);
		if (!validCounts(counts)) {
			this.invalid++;
			return REJECTED;
		}
		if (emptyCounts(counts)) return void 0;
		if (route === void 0) {
			this.unattributed++;
			return;
		}
		if (!isTrackedProvider(route.provider)) return void 0;
		const day = utcDay(at);
		if (day === void 0) {
			this.invalid++;
			return REJECTED;
		}
		const model = servedModel(route.model);
		const models = this.totals[route.provider];
		const dayModels = this.days[route.provider][day] ?? {};
		if (overflows(models, model, counts) || overflows(dayModels, model, counts)) {
			this.invalid++;
			return REJECTED;
		}
		addModel(models, model, counts);
		addModel(this.days[route.provider][day] ??= {}, model, counts);
		return {
			provider: route.provider,
			model,
			day,
			counts
		};
	}
	/** Put one counted sample back, into its day and into its provider's total. */
	addCounted(counted) {
		addModel(this.totals[counted.provider], counted.model, counted.counts);
		addModel(this.days[counted.provider][counted.day] ??= {}, counted.model, counted.counts);
	}
	/** Take one counted sample out again, dropping the day when its last model leaves. */
	removeCounted(counted) {
		addModel(this.totals[counted.provider], counted.model, negate(counted.counts));
		const day = this.days[counted.provider][counted.day];
		if (day === void 0) return;
		addModel(day, counted.model, negate(counted.counts));
		const kept = pruneModels(day);
		if (Object.keys(kept).length === 0) delete this.days[counted.provider][counted.day];
		else this.days[counted.provider][counted.day] = kept;
	}
};
/** The days with their empty models and their empty days dropped. */
function pruneDays(days) {
	const kept = {};
	for (const [day, models] of Object.entries(days)) {
		const sums = pruneModels(models);
		if (Object.keys(sums).length > 0) kept[day] = sums;
	}
	return kept;
}
/**
* `work`, or a rejection with the abort reason as soon as `signal` aborts.
* `readSession` takes no signal on either host, so without this an aborted
* scan would keep waiting for a read it no longer uses; the read itself is
* left to finish and its result is dropped.
*/
function untilAborted(work, signal) {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			reject(signal.reason);
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}
function negate(counts) {
	return Object.fromEntries(Object.entries(counts).map(([bucket, value]) => [bucket, -value]));
}
/**
* The one-time scan and its stored totals.
*
* - A scan starts when `sessionQuery` is attached and some tracked provider
*   that was never cleared has no total for this tracking start. It reads
*   every session, folds them, and only then writes, one atomic file per
*   provider. A session that cannot be read is skipped with a warning
*  . A scan that fails or is cut short writes nothing, so the next
*   startup scans again up to the same `trackingStartedAt` (PRE-ONCE).
* - Each file is written under the provider's lock after re-reading
*   `meta.json`: a clear writes `clearedAt` before it purges under that
*   lock, so a total is never written after its clear, and one written just
*   before is removed by the purge (PRE-CLEAR).
* - Once every total is stored, no session is read again.
*/
var PreTracking = class {
	dir;
	fs;
	now;
	warn;
	lockStaleMs;
	startedAt;
	/** The scan of the attachment that is current, if one is; a newer attachment aborts the older one's. */
	attached;
	queue = Promise.resolve();
	constructor(options) {
		this.dir = options.dir ?? dshHomePath(...USAGE_DIR_SEGMENTS);
		this.fs = options.fs ?? nodeUsageFileSystem;
		this.now = options.now ?? Date.now;
		this.warn = options.onWarn ?? (() => void 0);
		this.lockStaleMs = options.lockStaleMs ?? USAGE_LOCK_STALE_MS;
		this.startedAt = options.trackingStartedAt;
	}
	/**
	* The session history became available: run the one-time scan in the
	* background if a total is missing. Never throws; failures are warnings.
	* @returns detach: aborts a running scan (one still reading writes
	*   nothing) and makes the history unavailable again. Its promise resolves
	*   once the scan has stopped, or after the shutdown bound with a warning
	*  : a session read cannot be cancelled on the host and the final
	*   writes wait for locks, so an unbounded wait could hang shutdown.
	*/
	attach(query) {
		this.attached?.abort();
		const controller = new AbortController();
		this.attached = controller;
		this.queue = this.queue.then(() => this.scan(query, controller.signal)).catch((error) => {
			if (!controller.signal.aborted) this.warn(`earlier usage history could not be computed; retried at the next startup (${failureReason(error)})`);
		});
		return async () => {
			controller.abort();
			if (this.attached === controller) this.attached = void 0;
			const bound = sleep$1(USAGE_SHUTDOWN_LOCK_WAITS * usageLockWaitMs(this.lockStaleMs));
			try {
				if (!await Promise.race([this.settled().then(() => true), bound.then(() => false)])) this.warn("earlier usage history scan did not stop in time; it is retried at the next startup if it wrote nothing");
			} finally {
				bound.cancel();
			}
		};
	}
	/** Resolves when no scan is running or queued. */
	async settled() {
		for (let queue = this.queue;; queue = this.queue) {
			await queue;
			if (queue === this.queue) return;
		}
	}
	/**
	* The before-tracking block of `provider`. Reads only `meta.json` and the
	* provider's `pre-tracking.json`; never the session history (PRE-ONCE).
	*/
	async status(provider) {
		const meta = await readUsageMeta(this.fs, this.dir).catch(() => void 0);
		if (meta?.clearedAt[provider] !== void 0) return { state: "cleared" };
		const total = await this.readTotal(provider).catch(() => void 0);
		if (total !== void 0 && (meta === void 0 || total.trackingStartedAt === meta.trackingStartedAt)) return {
			state: "stored",
			total
		};
		return this.attached === void 0 ? { state: "unavailable" } : { state: "not-computed" };
	}
	path(provider) {
		return join(this.dir, provider, USAGE_FILES.preTracking);
	}
	/** The stored total, or `undefined` when there is none or it is invalid. */
	async readTotal(provider) {
		const text = await readOptional(this.fs, this.path(provider));
		if (text === void 0) return void 0;
		try {
			return parsePreTracking(parseJsonText(text));
		} catch {
			return;
		}
	}
	/**
	* The providers still needing a total: tracked, never cleared, and with
	* no valid total folded up to this tracking start. A total for another
	* start (meta.json was recreated) does not count, so it is replaced.
	*/
	async missing(meta) {
		const missing = [];
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (meta.clearedAt[provider] !== void 0) continue;
			const total = await this.readTotal(provider);
			if (total?.v !== 2 || total.trackingStartedAt !== meta.trackingStartedAt) missing.push(provider);
		}
		return missing;
	}
	async scan(query, signal) {
		const trackingStartedAt = await this.startedAt();
		if (trackingStartedAt === void 0 || signal.aborted) return;
		const meta = await readUsageMeta(this.fs, this.dir);
		if (meta === void 0 || meta.trackingStartedAt !== trackingStartedAt) return;
		if ((await this.missing(meta)).length === 0) return;
		const fold = new PreTrackingFolder(trackingStartedAt);
		for (const record$1 of await untilAborted(query.listSessions(signal), signal)) {
			signal.throwIfAborted();
			const log = await this.readOrSkip(query, record$1.header.id, signal);
			if (log !== void 0) fold.add(log);
		}
		signal.throwIfAborted();
		const result = fold.result();
		if (result.unattributed > 0) this.warn(`earlier usage history: ${result.unattributed} usage record(s) name no provider and are in no total`);
		if (result.invalid > 0) this.warn(`earlier usage history: ${result.invalid} invalid usage record(s) were skipped`);
		for (const provider of USAGE_TRACKED_PROVIDERS) await this.store(provider, {
			v: 2,
			trackingStartedAt,
			days: result.days[provider],
			models: result.totals[provider]
		});
	}
	/**
	* One session's log, or `undefined` when it cannot be read: an
	* unreadable or corrupt session is skipped with one warning, and the scan
	* goes on. Failing the scan instead would fail every startup again on the
	* same file, so no total would ever be stored. The warning names the
	* session and the error's code only: DSH's message can quote the log or
	* its path. The id is JSON-quoted, as it comes from the stored header and
	* could hold a line break. An abort is not a read failure and still
	* stops the scan.
	*/
	async readOrSkip(query, sessionId, signal) {
		try {
			return await untilAborted(query.readSession(sessionId), signal);
		} catch (error) {
			signal.throwIfAborted();
			this.warn(`earlier usage history: session ${JSON.stringify(sessionId)} could not be read (${failureReason(error)}) and was skipped; its usage is in no total`);
			return;
		}
	}
	/** Write one provider's total under its lock, unless it was cleared or stored meanwhile (another process). */
	async store(provider, total) {
		const release = await usageLock(this.fs, this.dir, provider, this.now, this.lockStaleMs).acquire(usageLockWaitMs(this.lockStaleMs));
		if (release === void 0) throw Object.assign(/* @__PURE__ */ new Error(`the ${provider} usage lock is held`), { code: FAILURE_REASON.lockHeld });
		try {
			const meta = await readUsageMeta(this.fs, this.dir);
			if (meta === void 0 || meta.trackingStartedAt !== total.trackingStartedAt || meta.clearedAt[provider] !== void 0) return;
			const stored = await this.readTotal(provider);
			if (stored?.v === 2 && stored.trackingStartedAt === total.trackingStartedAt) return;
			const file = {
				v: total.v,
				trackingStartedAt: total.trackingStartedAt,
				days: total.days
			};
			await writeAtomic(this.fs, this.path(provider), `${JSON.stringify(file, null, 2)}\n`);
		} finally {
			await release();
		}
	}
};

//#endregion
//#region src/providers/grok.ts
const GROK_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const GROK_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
const GROK_API_URL = "https://api.x.ai/v1/responses";
const GROK_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const GROK_CALLBACK_PATH = "/callback";
const GROK_CONTEXT_WINDOW = 256e3;
const GROK_DEFAULT_MAX_TOKENS = 32e3;
/** Refresh when the access token has less than this much life left. */
const GROK_PREEMPT_MS = 2 * 6e4;
/** Body fields xAI uses to name a delay or reset. */
const GROK_RESET_FIELDS = [
	"retry_after",
	"retry_after_seconds",
	"resets_at",
	"reset_at"
];
/**
* Reads the reset instant of the xAI window that rejected a request.
*
* Body only. xAI serves the OpenAI-compatible `x-ratelimit-reset-*` family,
* whose values are rollover durations (`6m0s`) present on every response, one
* per bucket — on a 429 the earliest of them is usually a bucket with room
* (`0s` for the request bucket while the token bucket is the one exhausted),
* which would burn the whole retry budget in seconds. They reach the operator
* through `rateLimitDiagnostics` instead.
*/
const grokRateLimitReset = (_response, body, now) => resetFromFields(jsonBody(body), GROK_RESET_FIELDS, now);
/** A discovered URL must be https on x.ai or a subdomain; anything else is a hostile document. */
function assertXaiEndpoint(url, field) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`grok OIDC discovery returned an invalid ${field}`);
	}
	if (parsed.protocol !== "https:" || parsed.hostname !== "x.ai" && !parsed.hostname.endsWith(".x.ai")) throw new Error(`grok OIDC discovery returned a non-x.ai ${field}: ${url}`);
	return url;
}
let discoveryCache;
/**
* Resolve the xAI OIDC endpoints (cached after the first fetch).
* @returns validated authorization and token endpoints.
*/
async function grokDiscovery() {
	if (discoveryCache !== void 0) return discoveryCache;
	const response = await proxiedFetch(GROK_DISCOVERY_URL);
	if (!response.ok) throw await oauthEndpointError(response, "grok OIDC discovery");
	const document = await response.json();
	if (typeof document.authorization_endpoint !== "string" || typeof document.token_endpoint !== "string") throw new Error("grok OIDC discovery document is missing endpoints");
	discoveryCache = {
		authorizationEndpoint: assertXaiEndpoint(document.authorization_endpoint, "authorization_endpoint"),
		tokenEndpoint: assertXaiEndpoint(document.token_endpoint, "token_endpoint")
	};
	return discoveryCache;
}
/**
* Build the grok flow facts for the OAuth flow engine (async because the
* authorize URL comes from OIDC discovery).
* @returns the flow spec for one attempt.
*/
async function grokFlow() {
	const discovery = await grokDiscovery();
	return {
		callbackPath: GROK_CALLBACK_PATH,
		listen: {
			host: "127.0.0.1",
			ports: [56121]
		},
		buildAuthorizeUrl({ redirectUri, state, pkce, nonce }) {
			const params = new URLSearchParams({
				response_type: "code",
				client_id: GROK_CLIENT_ID,
				redirect_uri: redirectUri,
				scope: GROK_SCOPE,
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				state,
				nonce,
				plan: "generic",
				referrer: "dsh-plugin-subscriptions"
			});
			return `${discovery.authorizationEndpoint}?${params.toString()}`;
		}
	};
}
/**
* Display names for the numeric `tier` claim xAI stamps on OAuth access
* tokens (the `prod_auth.SubscriptionTier` proto enum; the mapping mirrors
* grok-build's `jwt_tier_claim`). Unknown values fall through to the raw
* number so a future tier still shows something.
*/
const GROK_TIER_NAMES = {
	0: "Free",
	1: "SuperGrok",
	2: "X Basic",
	3: "X Premium",
	4: "X Premium+",
	5: "SuperGrok Heavy",
	6: "SuperGrok Lite",
	7: "SuperGrok Plus"
};
/**
* The subscription tier encoded in a grok access token's `tier` claim (no
* verification — same trust posture as the other claim reads).
* @param accessToken - the stored access token.
* @returns the display tier name, or undefined when the claim is absent.
*/
function grokTierName(accessToken) {
	const tier = decodeJwtPayload(accessToken)?.tier;
	if (typeof tier !== "number" || !Number.isInteger(tier)) return void 0;
	return GROK_TIER_NAMES[tier] ?? String(tier);
}
/** Pick a display account from an id token's claims. */
function grokAccount(idToken) {
	const payload = idToken === void 0 ? void 0 : decodeJwtPayload(idToken);
	const claim = payload?.email ?? payload?.preferred_username ?? payload?.name ?? payload?.sub;
	return typeof claim === "string" && claim.length > 0 ? claim : void 0;
}
/** Build a session from a token response. */
function grokSession(tokens, tokenEndpoint, fallbackRefreshToken) {
	if (typeof tokens.access_token !== "string" || tokens.access_token.length === 0) throw new Error("grok token endpoint returned no access token");
	const refreshToken = tokens.refresh_token ?? fallbackRefreshToken;
	if (refreshToken === void 0) throw new Error("grok token endpoint returned no refresh token");
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) throw new Error("grok token endpoint returned no usable expiry");
	const account = grokAccount(tokens.id_token);
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1e3,
		tokenEndpoint,
		...typeof tokens.scope === "string" ? { scopes: tokens.scope } : {},
		...account === void 0 ? {} : { account }
	};
}
/**
* Exchange an authorization code for a grok session (form-encoded grant that
* echoes the PKCE challenge as well as the verifier, per the xAI flow).
* A 403 here means the X plan lacks the API OAuth entitlement.
* @param code - the authorization code from the callback.
* @param verifier - the PKCE verifier minted for the attempt.
* @param redirectUri - the attempt's redirect URI.
* @param challenge - the PKCE challenge sent at authorize time.
* @returns the session to store.
*/
async function exchangeGrokCode(code, verifier, redirectUri, challenge) {
	const discovery = await grokDiscovery();
	const response = await proxiedFetch(discovery.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: GROK_CLIENT_ID,
			code,
			redirect_uri: redirectUri,
			code_verifier: verifier,
			code_challenge: challenge,
			code_challenge_method: "S256"
		}).toString()
	});
	if (response.status === 403) throw new OAuthEndpointError("grok token endpoint refused the exchange (HTTP 403): your X plan does not include the API OAuth entitlement; an X Premium or xAI subscription with API access is required", 403);
	if (!response.ok) throw await oauthEndpointError(response, "grok");
	return grokSession(await response.json(), discovery.tokenEndpoint);
}
/**
* Refresh a grok session (form-encoded grant).
* @param session - the stored session.
* @returns the fresh session to store.
*/
async function refreshGrok(session) {
	const response = await proxiedFetch(session.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: GROK_CLIENT_ID,
			refresh_token: session.refreshToken
		}).toString()
	});
	if (!response.ok) throw await oauthEndpointError(response, "grok");
	const next = grokSession(await response.json(), session.tokenEndpoint, session.refreshToken);
	return {
		...next,
		...session.account === void 0 ? {} : { account: session.account },
		...next.scopes === void 0 && session.scopes !== void 0 ? { scopes: session.scopes } : {}
	};
}
/**
* Whether a grok refresh failure means the login is permanently gone.
* @param error - the thrown refresh error.
* @returns true when re-login is the only fix.
*/
function isGrokPermanentRefreshError(error) {
	return error instanceof OAuthEndpointError && error.oauthCode === "invalid_grant";
}
/**
* The Grok Build CLI chat proxy's billing endpoint (the source of the CLI's
* `/usage` "Usage limit" panel; see xai-org/grok-build
* `extensions/billing.rs`). Forwards to the backend `GetGrokCreditsConfig`.
*/
const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
/** RFC3339 timestamp → epoch ms, or undefined when absent/unparsable. */
function grokResetsAt(value) {
	if (typeof value !== "string" || value.length === 0) return void 0;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/**
* Fetch the grok subscription usage from the Grok Build CLI chat proxy. The
* newer credits config carries a ready-made percentage plus the current
* (typically weekly) period; the legacy shape carries cent-valued
* `monthlyLimit`/`used`, from which the percentage is derived.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation from the RPC transport.
* @returns the mapped usage snapshot.
*/
async function fetchGrokUsage(session, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(GROK_BILLING_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"x-xai-token-auth": "xai-grok-cli",
			"accept": "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "grok billing");
	const payload = await response.json();
	const config = typeof payload.config === "object" && payload.config !== null ? payload.config : {};
	const windows = [];
	if (config.currentPeriod || typeof config.creditUsagePercent === "number" && Number.isFinite(config.creditUsagePercent)) {
		const kind = config.currentPeriod?.type === "USAGE_PERIOD_TYPE_WEEKLY" ? "weekly" : "other";
		const resetsAt = grokResetsAt(config.currentPeriod?.end);
		const usedPercent = typeof config.creditUsagePercent === "number" && Number.isFinite(config.creditUsagePercent) ? config.creditUsagePercent : 0;
		const start = grokResetsAt(config.currentPeriod?.start);
		windows.push({
			kind,
			usedPercent,
			...start !== void 0 && resetsAt !== void 0 && resetsAt > start ? { durationMs: resetsAt - start } : {},
			...resetsAt === void 0 ? {} : { resetsAt }
		});
	} else if (typeof config.monthlyLimit?.val === "number" && config.monthlyLimit.val > 0) {
		const used = typeof config.used?.val === "number" ? config.used.val : 0;
		const resetsAt = grokResetsAt(config.billingPeriodEnd);
		windows.push({
			kind: "other",
			usedPercent: used / config.monthlyLimit.val * 100,
			...resetsAt === void 0 ? {} : { resetsAt }
		});
	}
	const plan = typeof payload.subscriptionTier === "string" && payload.subscriptionTier.length > 0 ? payload.subscriptionTier : grokTierName(session.accessToken);
	return {
		supported: true,
		windows,
		...plan === void 0 ? {} : { plan }
	};
}
const GROK_MODELS_URL = "https://api.x.ai/v1/models";
/**
* Input modalities for one grok model: chat models (grok-4 family) accept
* images; code and embedding models are text-only.
*/
function grokModalities(id) {
	return /code|embed/i.test(id) ? ["text"] : ["text", "image"];
}
/**
* The Grok Build CLI chat proxy's model catalog — the only grok endpoint that
* advertises reasoning capability. The `api.x.ai/v1/models` and
* `/v1/language-models` payloads carry pricing, context, and aliases only, so
* effort metadata must come from here (the same source the official CLI's
* picker uses).
*/
const GROK_CLI_MODELS_URL = "https://cli-chat-proxy.grok.com/v1/models";
/**
* Strength rank of the well-known effort ids, weakest first. The harness
* treats `LlmModelReasoningInfo.efforts` as weakest-to-strongest (the order
* the claude/codex catalogs already use), so effort pickers that place
* levels by array position need it; the CLI catalog lists levels
* strongest-first. A Map (not an object literal) so an unknown id can never
* hit an `Object.prototype` key such as `constructor`.
*/
const EFFORT_STRENGTH = new Map([
	["off", 0],
	["minimal", 1],
	["low", 2],
	["medium", 3],
	["high", 4],
	["xhigh", 5],
	["max", 6]
]);
/** Rank of one effort id; unknown ids sort after every known tier. */
function effortStrength(id) {
	return EFFORT_STRENGTH.get(id) ?? Number.MAX_SAFE_INTEGER;
}
/** Map one CLI catalog entry's reasoning fields, or undefined when unsupported. */
function grokCliReasoning(entry) {
	if (entry.supports_reasoning_effort !== true) return void 0;
	const efforts = (entry.reasoning_efforts ?? []).filter((level) => typeof level.value === "string" && level.value.length > 0).map((level) => ({
		id: ReasoningEffortId(level.value),
		name: typeof level.label === "string" && level.label.length > 0 ? level.label : level.value,
		...typeof level.description === "string" && level.description.length > 0 ? { description: level.description } : {}
	})).sort((left, right) => effortStrength(left.id) - effortStrength(right.id));
	if (efforts.length === 0) return void 0;
	const defaultEffort = typeof entry.reasoning_effort === "string" && efforts.some((effort) => effort.id === ReasoningEffortId(entry.reasoning_effort)) ? ReasoningEffortId(entry.reasoning_effort) : void 0;
	return {
		efforts,
		...defaultEffort === void 0 ? {} : { defaultEffort }
	};
}
/** Selectable context-window tiers from one CLI catalog entry, ascending; [] when it offers no choice. */
function grokCliContextWindows(entry) {
	if (!Array.isArray(entry.context_windows)) return [];
	const valid = entry.context_windows.filter((option) => Number.isSafeInteger(option) && option > 0);
	if (valid.length === 0) return [];
	if (typeof entry.context_window === "number" && Number.isSafeInteger(entry.context_window) && entry.context_window > 0) valid.push(entry.context_window);
	const options = [...new Set(valid)].sort((left, right) => left - right);
	return options.length > 1 ? options : [];
}
/**
* Fetch the CLI catalog and index its per-model metadata by model id.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation (pool-assembly timeout).
* @returns model id → contributed metadata.
*/
async function fetchGrokCliCatalog(session, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(GROK_CLI_MODELS_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"x-xai-token-auth": "xai-grok-cli",
			"accept": "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "grok CLI catalog");
	const payload = await response.json();
	if (!Array.isArray(payload.data)) throw new Error("grok CLI catalog returned no data array");
	const catalog = /* @__PURE__ */ new Map();
	for (const entry of payload.data) {
		if (typeof entry.id !== "string" || entry.id.length === 0) continue;
		const reasoning = grokCliReasoning(entry);
		const windowOptions = grokCliContextWindows(entry);
		catalog.set(entry.id, {
			...typeof entry.name === "string" && entry.name.length > 0 ? { name: entry.name } : {},
			...typeof entry.description === "string" && entry.description.length > 0 ? { description: entry.description } : {},
			...typeof entry.context_window === "number" && entry.context_window > 0 ? { contextWindow: entry.context_window } : {},
			...windowOptions.length === 0 ? {} : { contextWindowOptions: windowOptions },
			...reasoning === void 0 ? {} : { reasoning }
		});
	}
	return catalog;
}
/**
* The /v1/models list also serves generation models that cannot chat
* (grok-imagine-image*, grok-imagine-video*) and embedding models; the picker
* must not offer them. Heuristic over the id substring, verified against the
* live catalog (grok-build-0.1 and the grok-4 family pass).
*/
function isChatModel(id) {
	return !/imagine|image-|video|embed/i.test(id);
}
/**
* CLI-contributed fields carried forward from a previously discovered model.
* @param prior - the last-known entry for this id, if any.
* @returns enrichment to apply when the live CLI catalog cannot contribute.
*/
function grokPriorMeta(prior) {
	if (prior === void 0) return {};
	return {
		...prior.name.length > 0 ? { name: prior.name } : {},
		...prior.description === void 0 ? {} : { description: prior.description },
		...prior.contextWindow === void 0 ? {} : { contextWindow: prior.contextWindow },
		...prior.contextWindowOptions === void 0 ? {} : { contextWindowOptions: [...prior.contextWindowOptions] },
		...prior.reasoning === void 0 ? {} : { reasoning: prior.reasoning }
	};
}
/**
* Fetch the live grok model list, enriched with the CLI catalog's per-model
* metadata (display name, context window, reasoning efforts). The api.x.ai
* list stays authoritative for which models exist; the CLI catalog is
* enrichment only, so its failure degrades to a plain list instead of taking
* discovery down. When enrichment is missing, last-known capability metadata
* is carried forward so a transient CLI outage cannot strip efforts a
* session already selected.
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param onWarn - warning sink for a failed CLI catalog fetch.
* @param previous - last-known catalog used to keep enrichment when the CLI
*   catalog is down or omits a model.
* @param signal - caller cancellation (pool-assembly timeout).
* @returns discovered chat models in endpoint order.
*/
async function fetchGrokModels(session, fetchFn = proxiedFetch, onWarn, previous, signal) {
	const previousById = previous === void 0 || previous.length === 0 ? void 0 : new Map(previous.map((model) => [model.id, model]));
	const [response, cliCatalog] = await Promise.all([fetchFn(GROK_MODELS_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"accept": "application/json",
			...attributionHeaders()
		},
		...signal === void 0 ? {} : { signal }
	}), fetchGrokCliCatalog(session, fetchFn, signal).catch((error) => {
		if (isDiscoveryAborted(error, signal)) throw error;
		onWarn?.(previousById === void 0 ? `grok CLI catalog fetch failed; reasoning efforts are unavailable (${errorChain(error)})` : `grok CLI catalog fetch failed; keeping last-known reasoning efforts (${errorChain(error)})`);
	})]);
	if (!response.ok) throw await oauthEndpointError(response, "grok models");
	const payload = await response.json();
	if (!Array.isArray(payload.data)) throw new Error("grok models endpoint returned no data array");
	const seen = /* @__PURE__ */ new Set();
	const discovered = [];
	for (const entry of payload.data) {
		if (typeof entry.id !== "string" || entry.id.length === 0 || seen.has(entry.id)) continue;
		if (!isChatModel(entry.id)) continue;
		seen.add(entry.id);
		const cli = cliCatalog?.get(entry.id);
		discovered.push({
			id: entry.id,
			name: entry.id,
			...cli ?? grokPriorMeta(previousById?.get(entry.id))
		});
	}
	if (discovered.length === 0) throw new Error("grok models endpoint returned an empty catalog");
	return discovered;
}
/**
* Build one xAI Responses request body (exported for tests, like
* {@link codexRequestBody}). The tool trio renders only when tools exist:
* A reported xAI 400 invalid-argument on tool-less calls motivated omitting
* tool controls when no tools are supplied. Keep this endpoint-specific
* compatibility measure separate from assumptions about other backends.
*/
function grokRequestBody(options, resolved) {
	return {
		model: options.model,
		...resolved.instructions === void 0 ? {} : { instructions: resolved.instructions },
		input: resolved.input,
		...options.tools !== void 0 && options.tools.length > 0 ? {
			tools: toResponsesTools(options.tools),
			tool_choice: "auto",
			parallel_tool_calls: true
		} : {},
		...options.maxTokens !== void 0 ? { max_output_tokens: options.maxTokens } : {},
		...options.reasoningEffort !== void 0 ? { reasoning: { effort: String(options.reasoningEffort) } } : {},
		...options.sessionId !== void 0 ? { prompt_cache_key: String(options.sessionId) } : {},
		store: false,
		stream: true
	};
}
/** Advertised default window, largest selectable tier, and tiers for one resolved model. */
function grokContextBounds(discovered, configured) {
	const fallback = discovered?.contextWindow ?? configured?.contextWindow ?? GROK_CONTEXT_WINDOW;
	const options = discovered?.contextWindowOptions ?? [];
	return {
		default: fallback,
		max: Math.max(fallback, ...options),
		...options.length === 0 ? {} : { options: [...options] }
	};
}
/** Grok wire adapter: one instance serves the `grok` provider route. */
var GrokAdapter = class extends LlmAdapter {
	catalog;
	/** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
	accountCatalogs = /* @__PURE__ */ new Map();
	accountCatalogsInvalidated = false;
	invalidatedAccounts = /* @__PURE__ */ new Set();
	/** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
	catalogOwner;
	constructor(options) {
		super();
		this.options = options;
		this.catalog = new ModelCatalogCache(options.catalogStore, void 0, options.onCatalogChanged);
	}
	/** Discovery fetcher: resolves the session through the refresh-aware path. */
	async fetchCatalog(account, signal) {
		const lastKnown = account === void 0 || account === await this.options.tokens.defaultAccount() ? this.catalog.lastKnown() : this.accountCatalogs.get(account)?.lastKnown();
		return fetchGrokModels(await this.options.tokens.session(account), this.options.fetchFn, this.options.onWarn, lastKnown, signal);
	}
	/** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
	clearAccountCatalog(account) {
		if (account === void 0) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else this.invalidatedAccounts.add(account);
		if (account === void 0) {
			for (const cache of this.accountCatalogs.values()) cache.invalidate();
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (account === void 0 || this.catalogOwner === account || this.catalogOwner === void 0) {
			this.catalogOwner = void 0;
			this.catalog.invalidate();
		}
	}
	/** Default and secondary accounts each seed their own persisted catalog. */
	async catalogFor(account) {
		const defaultKey = await this.options.tokens.defaultAccount();
		const key = account ?? defaultKey;
		if (key === void 0 || key === defaultKey) {
			if (this.catalogOwner !== void 0 && this.catalogOwner !== defaultKey) this.catalog.invalidate();
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === void 0) {
			cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), void 0, this.options.onCatalogChanged);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) cache.invalidate();
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}
	listed(provider, discovered) {
		return discovered.map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			...model.description === void 0 ? {} : { description: model.description },
			inputModalities: grokModalities(model.id)
		}));
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "Grok (Subscription)"
		};
	}
	providerRetryPolicy(provider) {
		return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `grok: provider "${provider}" retryPolicy`);
	}
	staticModels(provider) {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? grokModalities(model.id)
		}));
	}
	async listModels(provider) {
		const own = await this.listOwnModels(provider, void 0, void 0, true);
		const pool = this.options.pool?.();
		if (pool === void 0) return own;
		const extra = await pool.modelsForProvider(provider);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}
	/** The provider's own catalog: union of every account, or one account when named. */
	async listOwnModels(provider, account, signal, preferCached = false) {
		if (account === void 0) {
			const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
			if (accounts.length === 0) return [];
			return unionAccountCatalogs(accounts, (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached), {
				timeoutMs: DISCOVERY_TIMEOUT_MS,
				...signal === void 0 ? {} : { signal }
			});
		}
		if (!await this.options.tokens.hasSession(account)) return [];
		if (!this.options.discovery) return this.staticModels(provider);
		const catalog = await this.catalogFor(account);
		try {
			return this.listed(provider, await catalog.get(() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)), preferCached));
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) throw error;
			if (isMissingOrInvalidCredential(error)) return [];
			this.options.onWarn?.(`grok model discovery failed; using the built-in catalog (${errorChain(error)})`);
			return this.staticModels(provider);
		}
	}
	/**
	* The discovered entry for one model. Resolved through the cache's
	* stale-while-revalidate path: capability metadata must stay stable across
	* a long conversation — a session that selected a reasoning effort calls
	* this on EVERY step, and forgetting the efforts just because the TTL
	* lapsed mid-turn would fail the call with UNSUPPORTED_REASONING_EFFORT
	* before provider I/O.
	*/
	async discovered(model, account) {
		if (!this.options.discovery) return void 0;
		return discoverAcrossAccounts(account === void 0 ? (await this.options.tokens.list()).map((entry) => entry.key) : [account], async (account$1) => {
			return (await (await this.catalogFor(account$1)).resolve(() => this.fetchCatalog(account$1)))?.find((entry) => entry.id === model);
		});
	}
	/**
	* The advertised default window, the largest selectable tier, and the tiers
	* themselves for one model (optionally scoped to one account). The tiers
	* come from the live CLI catalog; an absent list means the advertised
	* default is the only choice, so a user override can only shrink the budget
	* in that case.
	*/
	async contextLimits(model, account) {
		return grokContextBounds(await this.discovered(model, account), this.options.models.find((entry) => entry.id === model));
	}
	async resolveModel(provider, model) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(provider, model)) return pool.resolveModel(provider, model);
		return this.resolveOwnModel(provider, model);
	}
	/** Capability resolution of the provider's own models (the pool resolves members here). */
	async resolveOwnModel(provider, model, account) {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const bounds = grokContextBounds(discovered, configured);
		const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), discovered?.reasoning);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...discovered?.description === void 0 ? {} : { description: discovered.description },
			inputModalities: configured?.inputModalities ?? grokModalities(model),
			context: { contextWindow: Math.min(this.options.contextWindowOf?.(model) ?? bounds.default, bounds.max) },
			defaultMaxTokens: configured?.maxTokens ?? GROK_DEFAULT_MAX_TOKENS,
			...reasoning === void 0 ? {} : { reasoning }
		};
	}
	async *stream(options) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(options.provider, options.model)) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}
	/** Pool seam: stream through one specific account instead of the default. */
	streamAccount(options, account) {
		return this.streamCore(options, account);
	}
	async *streamCore(options, account) {
		const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
		try {
			let session = await this.options.tokens.session(account);
			let response = await this.request(options, session, watchdog.signal);
			if (response.status === 401) {
				session = await this.options.tokens.session(account, true);
				response = await this.request(options, session, watchdog.signal);
			}
			if (!response.ok) throw await httpLlmError(response, "grok API", {
				rateLimitReset: grokRateLimitReset,
				...this.options.onWarn === void 0 ? {} : { onWarn: this.options.onWarn }
			});
			if (response.body === null) throw new LlmError("grok API returned no response body", EMPTY_RESPONSE_CODE);
			yield* streamResponses(response.body, () => {
				watchdog.pulse();
			});
		} catch (error) {
			throw mapFetchFailure("grok API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}
	async request(options, session, signal) {
		const body = grokRequestBody(options, toResponsesInput(await resolveImages(options.messages, this.options.resolveAttachments?.(), signal), options.system));
		return proxiedFetch(GROK_API_URL, {
			method: "POST",
			headers: {
				"authorization": `Bearer ${session.accessToken}`,
				"accept": "text/event-stream",
				"content-type": "application/json",
				...attributionHeaders()
			},
			body: JSON.stringify(body),
			signal
		});
	}
};

//#endregion
//#region src/translate/chat-completions.ts
/** Flatten a tool result's content to plain text for a `tool` message. */
function toolResultText(block) {
	return block.content.map((part) => part.type === "text" ? part.text : "").join("");
}
/**
* Convert harness messages into chat completions `messages`. System-role
* messages become one leading `system` message; an explicit `system` argument
* wins over them when both exist. Reasoning blocks are not replayed (matching
* the Responses translator). Images must arrive pre-resolved; an unresolved
* ImageBlock is skipped because its bytes are unreachable here. A user message
* carrying only text collapses to a plain string body (some endpoints still
* reject content-part arrays); tool results become separate `tool` messages.
* @param messages - ordered conversation messages with resolved images.
* @param system - explicit system prompt, which takes precedence.
* @returns the wire `messages` array.
*/
function toChatMessages(messages, system) {
	const out = [];
	const systemTexts = [];
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			for (const block of message.content) if (block.type === "text") systemTexts.push(block.text);
			continue;
		}
		if (message.role === "tool") {
			const callId = message.toolCallId ?? message.tool_call_id ?? (message.source?.kind === "tool" ? String(message.source.callId) : void 0);
			if (callId === void 0) throw new LlmError("tool result has no call id", "INVALID_REQUEST");
			out.push({
				role: "tool",
				tool_call_id: callId,
				content: message.content.map((block) => block.type === "text" ? block.text : "").join("")
			});
			continue;
		}
		if (message.role === "developer") {
			const content = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
			if (content.length > 0) out.push({
				role: "developer",
				content
			});
			continue;
		}
		if (message.role === "user") {
			let texts$1 = [];
			let parts = [];
			const flushUser = () => {
				if (parts.length > 0) {
					if (texts$1.length > 0) parts.unshift({
						type: "text",
						text: texts$1.join("\n")
					});
					out.push({
						role: "user",
						content: parts
					});
				} else if (texts$1.length > 0) out.push({
					role: "user",
					content: texts$1.join("\n")
				});
				texts$1 = [];
				parts = [];
			};
			for (const block of message.content) switch (block.type) {
				case "text":
					if (parts.length > 0) parts.push({
						type: "text",
						text: block.text
					});
					else texts$1.push(block.text);
					break;
				case "image":
					if ("dataBase64" in block) parts.push({
						type: "image_url",
						image_url: { url: `data:${block.mediaType};base64,${block.dataBase64}` }
					});
					break;
				case "tool-result":
					flushUser();
					out.push({
						role: "tool",
						tool_call_id: String(block.toolCallId),
						content: toolResultText(block)
					});
					break;
				default: break;
			}
			flushUser();
			continue;
		}
		const texts = [];
		const toolCalls = [];
		for (const block of message.content) switch (block.type) {
			case "text":
				texts.push(block.text);
				break;
			case "tool-call":
				toolCalls.push({
					id: String(block.id),
					type: "function",
					function: {
						name: block.name,
						arguments: block.arguments
					}
				});
				break;
			default: break;
		}
		if (texts.length === 0 && toolCalls.length === 0) continue;
		out.push({
			role: "assistant",
			content: texts.join("\n"),
			...toolCalls.length > 0 ? { tool_calls: toolCalls } : {}
		});
	}
	const systemText = system ?? (systemTexts.length > 0 ? systemTexts.join("\n\n") : void 0);
	if (systemText !== void 0) out.unshift({
		role: "system",
		content: systemText
	});
	return out;
}
/**
* Minimal, non-mutating parameter schema hygiene for Chat Completions gateways:
* strip top-level JSON Schema meta-keywords (`$schema`, `$id`) and default a
* missing root `type` to `'object'` so strict backends (Gemini/Claude via
* Copilot) do not reject valid tool definitions.
*/
function sanitizeChatToolParameters(parameters) {
	const hasMeta = "$schema" in parameters || "$id" in parameters;
	const missingType = parameters.type === void 0;
	if (!hasMeta && !missingType) return parameters;
	const sanitized = {};
	for (const [key, value] of Object.entries(parameters)) {
		if (key === "$schema" || key === "$id") continue;
		sanitized[key] = value;
	}
	if (sanitized.type === void 0) sanitized.type = "object";
	return sanitized;
}
/**
* Map harness tool schemas to chat completions function tools.
* @param tools - tool schemas from the request.
* @returns the wire `tools` array.
*/
function toChatTools(tools) {
	return tools.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: sanitizeChatToolParameters(tool.parameters)
		}
	}));
}
/**
* Map chat completions usage to disjoint harness counts (cached input is
* subtracted out of `inputTokens` and reported as `cacheReadTokens`).
* @param usage - wire usage from the terminal chunk.
* @returns harness token usage.
*/
function mapChatCompletionsUsage(usage) {
	const cached = usage.prompt_tokens_details?.cached_tokens;
	const reasoning = usage.completion_tokens_details?.reasoning_tokens;
	return {
		inputTokens: usage.prompt_tokens - (cached ?? 0),
		outputTokens: usage.completion_tokens,
		...cached !== void 0 ? { cacheReadTokens: cached } : {},
		...reasoning !== void 0 ? { reasoningTokens: reasoning } : {}
	};
}
/** Assemble the final ContentBlock for one open block. */
function closeBlock(block) {
	switch (block.kind) {
		case "text": return {
			type: "text",
			text: block.text
		};
		case "reasoning": return {
			type: "reasoning",
			text: block.text
		};
		case "tool-call": return {
			type: "tool-call",
			id: ToolCallId(block.callId),
			name: block.name ?? "",
			arguments: block.text
		};
	}
}
/**
* Push-model chat completions SSE translator: feed each parsed chunk object
* to {@link push} and collect the emitted harness StreamChunks. The terminal
* `finish_reason` chunk closes every block but only ARMS the finish chunk —
* usage must precede the terminal finish, and where usage lives differs by
* upstream: OpenAI-style streams send a trailing usage-only chunk
* (stream_options.include_usage), while Copilot's Gemini models attach a
* (zero) usage object to EVERY chunk and fold the real usage into the
* finish chunk itself. A chunk therefore never early-returns on `usage`
* alone: its deltas are always processed, and the terminal pair is drained
* when the finish is armed and usage arrived (or when a usage-only chunk
* follows an armed finish). `flush()` emits whatever remains when the
* stream's `[DONE]` (or EOF) arrives.
*/
var ChatCompletionsStreamTranslator = class {
	/** Text/reasoning blocks keyed by kind; tool calls keyed by their wire index. */
	blocks = /* @__PURE__ */ new Map();
	order = [];
	nextIndex = 0;
	sawToolCall = false;
	pendingUsage;
	armedFinish;
	/** Set once the terminal finish chunk was emitted. */
	terminated = false;
	open(key, kind, chunks, callId = "", name$1) {
		const block = {
			index: this.nextIndex++,
			kind,
			text: "",
			callId,
			...name$1 === void 0 ? {} : { name: name$1 }
		};
		this.blocks.set(key, block);
		this.order.push(block);
		chunks.push({
			type: "block-start",
			index: block.index,
			blockType: kind
		});
		return block;
	}
	close(key, chunks) {
		const block = this.blocks.get(key);
		if (block === void 0) return;
		this.blocks.delete(key);
		chunks.push({
			type: "block-end",
			index: block.index,
			block: closeBlock(block)
		});
	}
	closeAll(chunks) {
		for (const key of [...this.blocks.keys()]) this.close(key, chunks);
	}
	/** Build the terminal finish chunk for one wire finish reason. */
	finishChunk(finishReason) {
		if (this.order.length === 0) return {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "model returned a completed response with no content",
					code: EMPTY_RESPONSE_CODE
				}
			}
		};
		switch (finishReason) {
			case "tool_calls": return {
				type: "finish",
				reason: { kind: "tool-calls" }
			};
			case "length": return {
				type: "finish",
				reason: { kind: "max-tokens" }
			};
			case "content_filter": return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "the response was blocked by the provider content filter",
						code: "CONTENT_FILTER"
					}
				}
			};
			default: return {
				type: "finish",
				reason: { kind: this.sawToolCall ? "tool-calls" : "stop" }
			};
		}
	}
	/** Usage, then the armed finish: the only order the harness accepts. */
	drainTerminal(chunks) {
		if (this.pendingUsage !== void 0) {
			chunks.push({
				type: "usage",
				usage: mapChatCompletionsUsage(this.pendingUsage)
			});
			this.pendingUsage = void 0;
		}
		if (this.armedFinish !== void 0) {
			chunks.push(this.armedFinish);
			this.armedFinish = void 0;
			this.terminated = true;
		}
	}
	/**
	* Process one parsed chat-completion chunk.
	* @param event - the parsed chunk object.
	* @returns the StreamChunks this event produced (possibly none).
	*/
	push(event) {
		if (this.terminated) return [];
		const chunks = [];
		const usage = event.usage;
		const hasUsage = usage !== void 0 && usage !== null;
		if (hasUsage) this.pendingUsage = usage;
		const choice = event.choices?.[0];
		const delta = choice?.delta;
		if (delta !== void 0) {
			if (typeof delta.content === "string" && delta.content.length > 0) {
				const block = this.blocks.get("content") ?? this.open("content", "text", chunks);
				block.text += delta.content;
				chunks.push({
					type: "text-delta",
					index: block.index,
					text: delta.content
				});
			}
			const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning_text === "string" ? delta.reasoning_text : void 0;
			if (reasoning !== void 0 && reasoning.length > 0) {
				const block = this.blocks.get("reasoning") ?? this.open("reasoning", "reasoning", chunks);
				block.text += reasoning;
				chunks.push({
					type: "reasoning-delta",
					index: block.index,
					text: reasoning
				});
			}
			for (const call of delta.tool_calls ?? []) {
				const key = `call:${String(call.index ?? 0)}`;
				let block = this.blocks.get(key);
				if (block === void 0) {
					this.sawToolCall = true;
					block = this.open(key, "tool-call", chunks, call.id ?? "", call.function?.name);
					chunks.push({
						type: "tool-call-delta",
						index: block.index,
						id: ToolCallId(block.callId),
						...block.name === void 0 ? {} : { name: block.name },
						argumentsDelta: ""
					});
				}
				if (call.function?.arguments !== void 0 && call.function.arguments.length > 0) {
					block.text += call.function.arguments;
					chunks.push({
						type: "tool-call-delta",
						index: block.index,
						id: ToolCallId(block.callId),
						argumentsDelta: call.function.arguments
					});
				}
			}
		}
		if (choice?.finish_reason !== void 0 && choice.finish_reason !== null) {
			this.closeAll(chunks);
			if (this.armedFinish === void 0) this.armedFinish = this.finishChunk(choice.finish_reason);
		}
		if (hasUsage && (this.armedFinish !== void 0 || choice === void 0)) this.drainTerminal(chunks);
		return chunks;
	}
	/**
	* Emit whatever the stream left pending (`[DONE]` or EOF without a final
	* usage chunk). Safe to call repeatedly.
	* @returns the remaining terminal chunks.
	*/
	flush() {
		const chunks = [];
		this.drainTerminal(chunks);
		return chunks;
	}
};
/**
* Consume a chat completions SSE byte stream and yield harness StreamChunks.
* @param stream - raw response body.
* @param onActivity - transport-activity callback for the idle watchdog.
* @returns the chunk stream; throws when the stream ends before any finish chunk.
*/
async function* streamChatCompletions(stream, onActivity) {
	const translator = new ChatCompletionsStreamTranslator();
	for await (const sseEvent of parseSse(stream, onActivity)) {
		if (sseEvent.data === "[DONE]") {
			yield* translator.flush();
			return;
		}
		let event;
		try {
			event = JSON.parse(sseEvent.data);
		} catch {
			throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, "MALFORMED_RESPONSE");
		}
		yield* translator.push(event);
		if (translator.terminated) return;
	}
	yield* translator.flush();
	if (!translator.terminated) throw new LlmError("chat completions SSE stream ended before a finish chunk", "STREAM_CLOSED");
}

//#endregion
//#region src/translate/copilot-gemini-schema.ts
const MAX_REF_DEPTH = 32;
const SCALAR_TYPES = new Set([
	"object",
	"array",
	"string",
	"integer",
	"number",
	"boolean"
]);
const NUMERIC_TYPES = new Set(["integer", "number"]);
function isRecord$2(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Whether a Copilot model identifier targets a Gemini model (bare `gemini-*`
* or vendor-prefixed `google/gemini-*`, case-insensitive).
* @param model - wire model identifier.
* @returns true when the model is a Gemini model.
*/
function isCopilotGeminiModel(model) {
	const trimmed = model.trim();
	const slash = trimmed.lastIndexOf("/");
	return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase().startsWith("gemini");
}
/** Whether a raw schema node represents solely JSON Schema `null`. */
function isNullSchema(value) {
	if (!isRecord$2(value)) return false;
	if (value.type === "null") return true;
	if (Array.isArray(value.type) && value.type.length === 1 && value.type[0] === "null") return true;
	if (value.const === null && value.type === void 0 && value.anyOf === void 0 && value.oneOf === void 0) return true;
	return false;
}
/** Resolve a local JSON Pointer (`#/...`) against `root`, or return undefined. */
function lookupLocalRef(root, ref) {
	if (!ref.startsWith("#/")) return void 0;
	let current$2 = root;
	for (const segment of ref.slice(2).split("/")) {
		const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
		if (!isRecord$2(current$2) || !Object.hasOwn(current$2, key)) return void 0;
		current$2 = current$2[key];
	}
	return isRecord$2(current$2) ? current$2 : void 0;
}
const SUBSCHEMA_MAP_KEYS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas"
]);
const SUBSCHEMA_LIST_KEYS = new Set([
	"anyOf",
	"oneOf",
	"allOf",
	"prefixItems"
]);
const SUBSCHEMA_SINGLE_KEYS = new Set([
	"items",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"propertyNames",
	"contentSchema"
]);
/**
* Resolve local `$ref` pointers (gracefully dropping cyclic or unresolvable
* refs), coerce boolean subschemas, and strip JSON Schema meta/$defs/x-*
* keywords without altering property names under `properties`.
*/
function preprocessSchema(value, root, refs = /* @__PURE__ */ new Set(), depth = 0) {
	if (value === true) return {};
	if (value === false) return void 0;
	if (!isRecord$2(value)) return void 0;
	if (depth > MAX_REF_DEPTH) return {};
	if (typeof value.$ref === "string") {
		const ref = value.$ref;
		const { $ref: _ignored,...siblings } = value;
		if (!refs.has(ref)) {
			const target = lookupLocalRef(root, ref);
			if (target !== void 0) {
				const nextRefs = new Set(refs);
				nextRefs.add(ref);
				return preprocessSchema({
					...target,
					...siblings
				}, root, nextRefs, depth + 1);
			}
		}
		return preprocessSchema(siblings, root, refs, depth + 1);
	}
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		if (key === "$schema" || key === "$id" || key === "$anchor" || key === "$dynamicRef" || key === "$dynamicAnchor" || key === "$defs" || key === "definitions" || key === "$comment" || key.startsWith("x-")) continue;
		if (key === "properties" && isRecord$2(item)) {
			const props = {};
			for (const [propName, propSchema] of Object.entries(item)) {
				const resolved = preprocessSchema(propSchema, root, refs, depth + 1);
				if (resolved !== void 0) props[propName] = resolved;
			}
			out.properties = props;
			continue;
		}
		if (SUBSCHEMA_MAP_KEYS.has(key)) continue;
		if (key === "items") {
			if (Array.isArray(item)) out.items = item.map((entry) => preprocessSchema(entry, root, refs, depth + 1)).filter((entry) => entry !== void 0);
			else {
				const resolved = preprocessSchema(item, root, refs, depth + 1);
				if (resolved !== void 0) out.items = resolved;
			}
			continue;
		}
		if (SUBSCHEMA_LIST_KEYS.has(key) && Array.isArray(item)) {
			out[key] = item.map((entry) => preprocessSchema(entry, root, refs, depth + 1)).filter((entry) => entry !== void 0);
			continue;
		}
		if (SUBSCHEMA_SINGLE_KEYS.has(key)) continue;
		out[key] = item;
	}
	return out;
}
/** Append an extra hint sentence to a description without duplicating it. */
function appendDescription(existing, note) {
	const base = typeof existing === "string" ? existing.trim() : "";
	if (base.length === 0) return note;
	if (base.includes(note)) return base;
	return `${base} ${note}`;
}
/** Deduplicate string lists in insertion order. */
function uniqueStrings(values) {
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const value of values) if (typeof value === "string" && !seen.has(value)) {
		seen.add(value);
		out.push(value);
	}
	return out;
}
/** Merge `extra` into `target` for `allOf` intersections. */
function absorbIntersection(target, extra) {
	const { properties, required,...rest } = extra;
	for (const [key, value] of Object.entries(rest)) if (target[key] === void 0) target[key] = value;
	if (isRecord$2(properties)) {
		const mergedProps = isRecord$2(target.properties) ? { ...target.properties } : {};
		for (const [name$1, prop] of Object.entries(properties)) if (!Object.hasOwn(mergedProps, name$1)) mergedProps[name$1] = prop;
		else if (isRecord$2(mergedProps[name$1]) && isRecord$2(prop)) {
			const combined = { ...mergedProps[name$1] };
			absorbIntersection(combined, prop);
			mergedProps[name$1] = combined;
		}
		target.properties = mergedProps;
	}
	if (Array.isArray(required)) {
		const next = uniqueStrings([...Array.isArray(target.required) ? target.required : [], ...required]);
		if (next.length > 0) target.required = next;
	}
}
/** Expand a JSON Schema `type: [...]` array into single-type branches. */
function expandTypeArray(node, types) {
	const branches = [];
	const seen = /* @__PURE__ */ new Set();
	for (const rawType of types) {
		if (!SCALAR_TYPES.has(rawType) || seen.has(rawType)) continue;
		seen.add(rawType);
		const branch = { type: rawType };
		if (rawType === "object") {
			if (isRecord$2(node.properties)) branch.properties = node.properties;
			if (Array.isArray(node.required)) branch.required = node.required;
		} else if (rawType === "array") {
			if (node.items !== void 0) branch.items = node.items;
			if (typeof node.minItems === "number") branch.minItems = node.minItems;
			if (typeof node.maxItems === "number") branch.maxItems = node.maxItems;
		} else if (rawType === "string") {
			if (Array.isArray(node.enum)) {
				const strings = uniqueStrings(node.enum);
				if (strings.length > 0) branch.enum = strings;
			}
			if (typeof node.minLength === "number") branch.minLength = node.minLength;
			if (typeof node.maxLength === "number") branch.maxLength = node.maxLength;
			if (typeof node.pattern === "string") branch.pattern = node.pattern;
		} else if (rawType === "integer" || rawType === "number") {
			if (typeof node.minimum === "number") branch.minimum = node.minimum;
			if (typeof node.maximum === "number") branch.maximum = node.maximum;
		}
		branches.push(normalizeNode(branch, false));
	}
	return branches;
}
/** Merge two normalized schemas of the same scalar type into one widened schema. */
function mergeSameTypeGroup(typeKey, branches) {
	if (branches.length === 1) return { ...branches[0] };
	const description = branches.map((b) => b.description).find((d) => typeof d === "string" && d.length > 0);
	const title = branches.map((b) => b.title).find((t) => typeof t === "string" && t.length > 0);
	const nullable = branches.some((b) => b.nullable === true);
	if (typeKey === "object") {
		const properties = {};
		for (const branch of branches) {
			if (!isRecord$2(branch.properties)) continue;
			for (const [name$1, prop] of Object.entries(branch.properties)) {
				if (!isRecord$2(prop)) continue;
				if (!Object.hasOwn(properties, name$1)) properties[name$1] = prop;
				else if (isRecord$2(properties[name$1]) && JSON.stringify(properties[name$1]) !== JSON.stringify(prop)) properties[name$1] = mergeUnionBranches([properties[name$1], prop], false, false);
			}
		}
		const requiredSets = branches.map((branch) => new Set(Array.isArray(branch.required) ? uniqueStrings(branch.required) : []));
		const sharedRequired = [...requiredSets[0] ?? []].filter((name$1) => Object.hasOwn(properties, name$1) && requiredSets.every((set) => set.has(name$1)));
		return {
			type: "object",
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description },
			properties,
			...sharedRequired.length > 0 ? { required: sharedRequired } : {},
			...nullable ? { nullable: true } : {}
		};
	}
	if (typeKey === "array") {
		const items = mergeUnionBranches(branches.map((branch) => isRecord$2(branch.items) ? branch.items : { type: "string" }), false, false);
		return {
			type: "array",
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description },
			items,
			...nullable ? { nullable: true } : {}
		};
	}
	if (typeKey === "string") {
		const enumValues = branches.every((b) => Array.isArray(b.enum) && b.enum.length > 0) ? uniqueStrings(branches.flatMap((b) => Array.isArray(b.enum) ? b.enum : [])) : [];
		return {
			type: "string",
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description },
			...enumValues.length > 0 ? { enum: enumValues } : {},
			...nullable ? { nullable: true } : {}
		};
	}
	if (typeKey === "numeric") {
		const allInteger = branches.every((b) => b.type === "integer");
		const minimums = branches.map((b) => b.minimum).filter((v) => typeof v === "number");
		const maximums = branches.map((b) => b.maximum).filter((v) => typeof v === "number");
		return {
			type: allInteger ? "integer" : "number",
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description },
			...minimums.length === branches.length ? { minimum: Math.min(...minimums) } : {},
			...maximums.length === branches.length ? { maximum: Math.max(...maximums) } : {},
			...nullable ? { nullable: true } : {}
		};
	}
	return {
		type: typeKey,
		...title === void 0 ? {} : { title },
		...description === void 0 ? {} : { description },
		...nullable ? { nullable: true } : {}
	};
}
/**
* Merge normalized non-null union branches into the narrowest Gemini-accepted
* representation:
* - Root unions always collapse into one `object` schema.
* - Single branch unwraps directly (preserving `nullable: true`).
* - Same-type / numeric branches fold into one widened schema (eliminating
*   disjoint object `anyOf` and overlapping scalar `anyOf` 400s).
* - Multi-type unions keep at most one branch per canonical type under `anyOf`
*   with no sibling `type` or `nullable`.
*/
function mergeUnionBranches(branches, nullable, isRoot, annotations) {
	const flat = [];
	for (const branch of branches) if (Array.isArray(branch.anyOf)) {
		for (const inner of branch.anyOf) if (isRecord$2(inner)) flat.push(inner);
	} else flat.push(branch);
	if (isRoot) {
		const objectBranches = flat.filter((b) => b.type === "object");
		const merged = objectBranches.length > 0 ? mergeSameTypeGroup("object", objectBranches) : {
			type: "object",
			properties: {}
		};
		delete merged.nullable;
		if (annotations?.title !== void 0 && merged.title === void 0) merged.title = annotations.title;
		if (annotations?.description !== void 0 && merged.description === void 0) merged.description = annotations.description;
		return merged;
	}
	if (flat.length === 0) return {
		type: "string",
		...annotations?.title === void 0 ? {} : { title: annotations.title },
		...annotations?.description === void 0 ? {} : { description: annotations.description },
		...nullable ? { nullable: true } : {}
	};
	const groups = /* @__PURE__ */ new Map();
	for (const branch of flat) {
		const rawType = typeof branch.type === "string" ? branch.type : void 0;
		if (rawType === void 0 || !SCALAR_TYPES.has(rawType)) return {
			type: "string",
			...annotations?.title === void 0 ? {} : { title: annotations.title },
			...annotations?.description === void 0 ? {} : { description: annotations.description },
			...nullable ? { nullable: true } : {}
		};
		const groupKey = NUMERIC_TYPES.has(rawType) ? "numeric" : rawType;
		const existing = groups.get(groupKey);
		if (existing === void 0) groups.set(groupKey, [branch]);
		else existing.push(branch);
	}
	const mergedGroups = [...groups.entries()].map(([key, group]) => mergeSameTypeGroup(key, group));
	if (mergedGroups.length === 1) {
		const single = { ...mergedGroups[0] };
		if (nullable) single.nullable = true;
		if (annotations?.title !== void 0) single.title = annotations.title;
		if (annotations?.description !== void 0) single.description = annotations.description;
		return single;
	}
	return {
		...annotations?.title === void 0 ? {} : { title: annotations.title },
		...annotations?.description === void 0 ? {} : { description: annotations.description },
		anyOf: mergedGroups
	};
}
/** Recursively normalize one preprocessed schema node for Copilot Gemini. */
function normalizeNode(input, isRoot) {
	const working = { ...input };
	if (Array.isArray(working.allOf)) {
		const members = working.allOf.filter(isRecord$2);
		delete working.allOf;
		for (const member of members) absorbIntersection(working, normalizeNode(member, false));
	}
	const title = typeof working.title === "string" && working.title.length > 0 ? working.title : void 0;
	let description = typeof working.description === "string" && working.description.length > 0 ? working.description : void 0;
	let nullable = working.nullable === true;
	const tupleItems = Array.isArray(working.prefixItems) ? working.prefixItems.filter(isRecord$2) : Array.isArray(working.items) ? working.items.filter(isRecord$2) : void 0;
	if (tupleItems !== void 0 || working.prefixItems !== void 0) {
		delete working.prefixItems;
		if (!isRecord$2(working.items)) {
			const normalizedTuple = (tupleItems ?? []).map((entry) => normalizeNode(entry, false));
			working.items = normalizedTuple.length > 0 ? mergeUnionBranches(normalizedTuple, false, false) : { type: "string" };
		}
		if (working.type === void 0) working.type = "array";
	}
	if (Object.hasOwn(working, "const")) {
		const constValue = working.const;
		delete working.const;
		if (constValue === null) nullable = true;
		else if (typeof constValue === "string") {
			if (working.type === void 0) working.type = "string";
			working.enum = [constValue];
		} else if (typeof constValue === "number") {
			if (working.type === void 0) working.type = Number.isInteger(constValue) ? "integer" : "number";
			description = appendDescription(description, `Must be ${String(constValue)}.`);
		} else if (typeof constValue === "boolean") {
			if (working.type === void 0) working.type = "boolean";
			description = appendDescription(description, `Must be ${String(constValue)}.`);
		}
	}
	const rawUnion = [...Array.isArray(working.anyOf) ? working.anyOf : [], ...Array.isArray(working.oneOf) ? working.oneOf : []];
	if (rawUnion.length > 0) {
		const nonNullBranches = [];
		for (const branch of rawUnion) if (isNullSchema(branch)) nullable = true;
		else if (isRecord$2(branch)) nonNullBranches.push(normalizeNode(branch, false));
		return mergeUnionBranches(nonNullBranches, nullable, isRoot, {
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description }
		});
	}
	if (Array.isArray(working.type)) {
		const rawTypes = uniqueStrings(working.type);
		if (rawTypes.includes("null")) nullable = true;
		const nonNullTypes = rawTypes.filter((t) => t !== "null" && SCALAR_TYPES.has(t));
		if (nonNullTypes.length === 0) working.type = "string";
		else if (nonNullTypes.length === 1) working.type = nonNullTypes[0];
		else if (nonNullTypes.every((t) => NUMERIC_TYPES.has(t))) working.type = "number";
		else return mergeUnionBranches(expandTypeArray(working, nonNullTypes), nullable, isRoot, {
			...title === void 0 ? {} : { title },
			...description === void 0 ? {} : { description }
		});
	}
	if (working.type === "null") {
		nullable = true;
		working.type = "string";
	}
	let stringEnum;
	if (Array.isArray(working.enum)) {
		const rawEnum = working.enum;
		if (rawEnum.includes(null)) nullable = true;
		const nonNull = rawEnum.filter((value) => value !== null);
		if (working.type === "array") {
			if (nonNull.length > 0 && nonNull.every((v) => typeof v === "string")) {
				const itemsObj = isRecord$2(working.items) ? { ...working.items } : { type: "string" };
				if (itemsObj.type === void 0 || itemsObj.type === "string") {
					itemsObj.type = "string";
					itemsObj.enum = uniqueStrings(nonNull);
					working.items = itemsObj;
				}
			}
		} else if (nonNull.length > 0 && nonNull.every((v) => typeof v === "string") && (working.type === void 0 || working.type === "string")) {
			working.type = "string";
			stringEnum = uniqueStrings(nonNull);
		} else if (nonNull.length > 0) {
			if (working.type === void 0) if (nonNull.every((v) => typeof v === "number" && Number.isInteger(v))) working.type = "integer";
			else if (nonNull.every((v) => typeof v === "number")) working.type = "number";
			else if (nonNull.every((v) => typeof v === "boolean")) working.type = "boolean";
			else working.type = "string";
			const preview = nonNull.map((v) => String(v)).join(", ");
			description = appendDescription(description, `Allowed values: ${preview}.`);
		}
	}
	let resolvedType;
	if (isRoot) resolvedType = "object";
	else if (typeof working.type === "string" && SCALAR_TYPES.has(working.type)) resolvedType = working.type;
	else if (isRecord$2(working.properties)) resolvedType = "object";
	else if (isRecord$2(working.items)) resolvedType = "array";
	else if (typeof working.minimum === "number" || typeof working.maximum === "number") resolvedType = "number";
	else resolvedType = "string";
	const out = { type: resolvedType };
	if (title !== void 0) out.title = title;
	if (description !== void 0) out.description = description;
	if (resolvedType === "object") {
		const properties = {};
		if (isRecord$2(working.properties)) {
			for (const [propName, propSchema] of Object.entries(working.properties)) if (isRecord$2(propSchema)) properties[propName] = normalizeNode(propSchema, false);
		}
		out.properties = properties;
		if (Array.isArray(working.required)) {
			const validRequired = uniqueStrings(working.required).filter((name$1) => Object.hasOwn(properties, name$1));
			if (validRequired.length > 0) out.required = validRequired;
		}
	} else if (resolvedType === "array") {
		out.items = isRecord$2(working.items) ? normalizeNode(working.items, false) : { type: "string" };
		if (typeof working.minItems === "number") out.minItems = working.minItems;
		if (typeof working.maxItems === "number") out.maxItems = working.maxItems;
	} else if (resolvedType === "string") {
		if (stringEnum !== void 0 && stringEnum.length > 0) out.enum = stringEnum;
		if (typeof working.minLength === "number") out.minLength = working.minLength;
		if (typeof working.maxLength === "number") out.maxLength = working.maxLength;
		if (typeof working.pattern === "string") out.pattern = working.pattern;
	} else if (resolvedType === "integer" || resolvedType === "number") {
		if (typeof working.minimum === "number") out.minimum = working.minimum;
		if (typeof working.maximum === "number") out.maximum = working.maximum;
	}
	if (nullable && !isRoot) out.nullable = true;
	return out;
}
/**
* Sanitize one tool's JSON Schema `parameters` object for GitHub Copilot's
* Gemini `/chat/completions` endpoint without mutating the input.
* @param parameters - tool parameter schema.
* @returns a Gemini-compatible object-rooted JSON Schema.
*/
function sanitizeCopilotGeminiSchema(parameters) {
	return normalizeNode(preprocessSchema(parameters, parameters) ?? {}, true);
}
/**
* Sanitize a Chat Completions `tools` array for GitHub Copilot's Gemini models:
* deduplicates tools by function name (keeping the first declaration), ensures
* a non-empty description, and normalizes every `function.parameters` schema.
* Input objects are never mutated.
* @param tools - wire Chat Completions tools produced by `toChatTools`.
* @returns sanitized tools array ready for Copilot Gemini `/chat/completions`.
*/
function sanitizeCopilotGeminiChatTools(tools) {
	const seenNames = /* @__PURE__ */ new Set();
	const out = [];
	for (const tool of tools) {
		const fn = isRecord$2(tool.function) ? tool.function : void 0;
		if (fn === void 0) {
			out.push(tool);
			continue;
		}
		const name$1 = typeof fn.name === "string" ? fn.name : "";
		if (name$1.length > 0) {
			if (seenNames.has(name$1)) continue;
			seenNames.add(name$1);
		}
		const description = typeof fn.description === "string" && fn.description.trim().length > 0 ? fn.description : "No description provided";
		const parameters = isRecord$2(fn.parameters) ? sanitizeCopilotGeminiSchema(fn.parameters) : {
			type: "object",
			properties: {}
		};
		out.push({
			...tool,
			function: {
				...fn,
				description,
				parameters
			}
		});
	}
	return out;
}

//#endregion
//#region src/providers/copilot.ts
/**
* Client id of the VS Code Copilot Chat GitHub App (pi-mono and
* copilot2api-go use the same value): the app is pre-authorized for the
* Copilot internal token exchange, a self-registered OAuth App is not.
*/
const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
const COPILOT_DEVICE_CODE_URL = "https://github.com/login/device/code";
const COPILOT_DEVICE_TOKEN_URL = "https://github.com/login/oauth/access_token";
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const GITHUB_USER_URL = "https://api.github.com/user";
const COPILOT_API_URL = "https://api.githubcopilot.com/chat/completions";
/** Responses endpoint for models whose catalog entry only lists `/responses`. */
const COPILOT_RESPONSES_URL = "https://api.githubcopilot.com/responses";
const COPILOT_MODELS_URL = "https://api.githubcopilot.com/models";
const COPILOT_SCOPE = "read:user";
const COPILOT_CONTEXT_WINDOW = 128e3;
const COPILOT_DEFAULT_MAX_TOKENS = 16e3;
/** Refresh when the Copilot API token has less than this much life left. */
const COPILOT_PREEMPT_MS = 5 * 6e4;
/**
* The VS Code update feed answers a JSON array of version strings, latest
* stable first. The Copilot API rejects requests whose Editor-Version is too
* old with `401 IDE token expired`, so the version is resolved live (cached
* for a day) instead of hardcoded — a stale hardcode bricks every request.
*/
const VSCODE_RELEASES_URL = "https://update.code.visualstudio.com/api/releases/stable";
/** Last-known-good VS Code version when the feed is unreachable. */
const FALLBACK_VSCODE_VERSION = "1.107.0";
const VSCODE_VERSION_TTL_MS = 24 * 36e5;
let vscodeVersionCache;
let vscodeVersionInflight;
/**
* Resolve the VS Code version presented as Editor-Version: the latest stable
* from the update feed, cached for a day, falling back to a pinned version
* when the feed fails. Concurrent resolves coalesce behind one fetch.
* @param fetchFn - fetch implementation (injectable for tests).
* @param forceRefresh - bypass the cache (a 401 `IDE token expired` retry).
* @returns a `major.minor.patch` version string.
*/
async function latestVsCodeVersion(fetchFn = proxiedFetch, forceRefresh = false) {
	if (!forceRefresh && vscodeVersionCache !== void 0 && Date.now() - vscodeVersionCache.at < VSCODE_VERSION_TTL_MS) return vscodeVersionCache.version;
	vscodeVersionInflight ??= (async () => {
		try {
			const response = await fetchFn(VSCODE_RELEASES_URL, { headers: { accept: "application/json" } });
			if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
			const releases = await response.json();
			const version = Array.isArray(releases) ? releases.find((entry) => typeof entry === "string" && /^\d+\.\d+\.\d+$/.test(entry)) : void 0;
			if (version === void 0) throw new Error("no version string in the feed");
			vscodeVersionCache = {
				version,
				at: Date.now()
			};
			return version;
		} catch {
			return vscodeVersionCache?.version ?? FALLBACK_VSCODE_VERSION;
		}
	})().finally(() => {
		vscodeVersionInflight = void 0;
	});
	return vscodeVersionInflight;
}
/**
* The device-flow facts for the auth controller's DeviceFlowManager.
* @returns the flow spec for one attempt.
*/
function copilotDeviceFlow() {
	return {
		clientId: COPILOT_CLIENT_ID,
		scope: COPILOT_SCOPE,
		deviceCodeUrl: COPILOT_DEVICE_CODE_URL,
		tokenUrl: COPILOT_DEVICE_TOKEN_URL
	};
}
/**
* Header set presenting requests as the VS Code Copilot Chat extension; the
* Copilot API rejects traffic without an editor identity.
* @param hasVision - whether the request carries image input.
* @param vscodeVersion - Editor-Version value from {@link latestVsCodeVersion}.
* @returns headers to merge into Copilot API requests.
*/
function copilotHeaders(hasVision = false, vscodeVersion = FALLBACK_VSCODE_VERSION) {
	return {
		"user-agent": "GitHubCopilotChat/0.35.0",
		"editor-version": `vscode/${vscodeVersion}`,
		"editor-plugin-version": "copilot-chat/0.35.0",
		"copilot-integration-id": "vscode-chat",
		"openai-intent": "conversation-edits",
		"x-github-api-version": "2026-06-01",
		...hasVision ? { "copilot-vision-request": "true" } : {}
	};
}
/**
* Exchange a long-lived GitHub OAuth token for a short-lived Copilot API
* token. A 401/403 means the GitHub token is revoked or the account lost its
* Copilot subscription — permanent, re-login required.
* @param githubToken - the GitHub OAuth token from the device flow.
* @param fetchFn - fetch implementation (injectable for tests).
* @returns the Copilot API token and its expiry.
*/
async function exchangeCopilotToken(githubToken, fetchFn = proxiedFetch) {
	const response = await fetchFn(COPILOT_TOKEN_URL, { headers: {
		"authorization": `Bearer ${githubToken}`,
		"accept": "application/json",
		...copilotHeaders(false, await latestVsCodeVersion(fetchFn))
	} });
	if (!response.ok) throw await oauthEndpointError(response, "copilot");
	const wire = await response.json();
	if (typeof wire.token !== "string" || wire.token.length === 0) throw new Error("copilot token endpoint returned no token");
	return {
		accessToken: wire.token,
		expiresAt: typeof wire.expires_at === "number" && wire.expires_at > 0 ? wire.expires_at * 1e3 : Date.now() + 25 * 6e4
	};
}
/**
* Complete a device-flow login: exchange the GitHub token for a Copilot API
* token and read the GitHub login name for the status display.
* @param githubToken - the GitHub OAuth token the device flow released.
* @param fetchFn - fetch implementation (injectable for tests).
* @returns the session to store.
*/
async function completeCopilotLogin(githubToken, fetchFn = proxiedFetch) {
	const pair = await exchangeCopilotToken(githubToken, fetchFn);
	let account;
	try {
		const response = await fetchFn(GITHUB_USER_URL, { headers: {
			"authorization": `Bearer ${githubToken}`,
			"accept": "application/json",
			"user-agent": "GitHubCopilotChat/0.35.0"
		} });
		if (response.ok) {
			const profile = await response.json();
			if (typeof profile.login === "string" && profile.login.length > 0) account = profile.login;
		}
	} catch {}
	return {
		accessToken: pair.accessToken,
		refreshToken: githubToken,
		expiresAt: pair.expiresAt,
		...account === void 0 ? {} : { account }
	};
}
/**
* Refresh a copilot session: re-exchange the long-lived GitHub token for a
* fresh Copilot API token.
* @param session - the stored session.
* @param fetchFn - fetch implementation (injectable for tests).
* @returns the fresh session to store.
*/
async function refreshCopilot(session, fetchFn = proxiedFetch) {
	const pair = await exchangeCopilotToken(session.refreshToken, fetchFn);
	return {
		accessToken: pair.accessToken,
		refreshToken: session.refreshToken,
		expiresAt: pair.expiresAt,
		...session.account === void 0 ? {} : { account: session.account }
	};
}
/**
* Whether a copilot refresh failure means the login is permanently gone.
* @param error - the thrown refresh error.
* @returns true when re-login is the only fix (GitHub token revoked or the subscription lost).
*/
function isCopilotPermanentRefreshError(error) {
	return error instanceof OAuthEndpointError && (error.status === 401 || error.status === 403);
}
/** Display name for one Copilot wire reasoning-effort value. */
function copilotEffortName(effort) {
	return effort === "xhigh" ? "Extra High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
/**
* Map a catalog entry's `supports.reasoning_effort` array into selectable
* efforts. The endpoint discloses no default effort, so none is claimed
* (absence preserves the provider's own default). Duplicates and non-string
* entries are dropped: the harness rejects duplicate effort ids outright.
*/
function copilotReasoning(entry) {
	const wire = entry.capabilities?.supports?.reasoning_effort;
	if (!Array.isArray(wire)) return void 0;
	const seen = /* @__PURE__ */ new Set();
	const efforts = [];
	for (const value of wire) {
		if (typeof value !== "string" || value.length === 0 || seen.has(value)) continue;
		seen.add(value);
		efforts.push({
			id: ReasoningEffortId(value),
			name: copilotEffortName(value)
		});
	}
	return efforts.length > 0 ? { efforts } : void 0;
}
/**
* Fetch the live Copilot model list. Models hidden from the picker or
* disabled by policy are excluded, as are models able to speak neither
* protocol this adapter knows: an entry listing `/chat/completions` speaks
* the chat wire, one listing only `/responses` (the newer GPT families,
* e.g. gpt-5.6) speaks the Responses wire, and the choice is recorded on the
* discovered entry so requests pick the matching endpoint; an entry listing
* BOTH endpoints additionally records `/responses` availability, which
* {@link copilotRequestWire} uses to reroute tools+effort requests. Vision
* support from the catalog becomes the model's input modalities, and a
* non-empty `supports.reasoning_effort` array becomes the model's selectable
* reasoning efforts (the endpoint discloses no default, so none is claimed).
* @param session - the stored session (used as-is; never refreshed here).
* @param fetchFn - fetch implementation (injectable for tests).
* @param signal - caller cancellation (pool-assembly timeout).
* @returns discovered chat models in endpoint order.
*/
async function fetchCopilotModels(session, fetchFn = proxiedFetch, signal) {
	const response = await fetchFn(COPILOT_MODELS_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"accept": "application/json",
			...copilotHeaders(false, await latestVsCodeVersion(fetchFn))
		},
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw await oauthEndpointError(response, "copilot models");
	const payload = await response.json();
	if (!Array.isArray(payload.data)) throw new Error("copilot models endpoint returned no data array");
	const seen = /* @__PURE__ */ new Set();
	const discovered = [];
	for (const entry of payload.data) {
		if (typeof entry.id !== "string" || entry.id.length === 0 || seen.has(entry.id)) continue;
		if (entry.model_picker_enabled !== true || entry.policy?.state === "disabled") continue;
		let wire;
		let responsesSupported = false;
		if (Array.isArray(entry.supported_endpoints)) {
			responsesSupported = entry.supported_endpoints.includes("/responses");
			if (entry.supported_endpoints.includes("/chat/completions")) wire = "chat-completions";
			else if (responsesSupported) wire = "responses";
			else continue;
		}
		seen.add(entry.id);
		const reasoning = copilotReasoning(entry);
		const maxOutputTokens = entry.capabilities?.limits?.max_output_tokens;
		discovered.push({
			id: entry.id,
			name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id,
			...typeof entry.capabilities?.limits?.max_context_window_tokens === "number" && entry.capabilities.limits.max_context_window_tokens > 0 ? { contextWindow: entry.capabilities.limits.max_context_window_tokens } : {},
			...typeof maxOutputTokens === "number" && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {},
			inputModalities: entry.capabilities?.supports?.vision === true ? ["text", "image"] : ["text"],
			...reasoning === void 0 ? {} : { reasoning },
			...wire === void 0 ? {} : { copilotWire: wire },
			...responsesSupported ? { copilotResponses: true } : {}
		});
	}
	if (discovered.length === 0) throw new Error("copilot models endpoint returned an empty catalog");
	return discovered;
}
/**
* The wire protocol for one model: the discovered catalog entry's recorded
* choice, defaulting to chat completions for unknown models (static-catalog
* and no-discovery configurations, and models listing both endpoints).
* @param entry - the discovered catalog entry, when known.
* @returns the protocol the request for this model must speak.
*/
function copilotWireFor(entry) {
	return entry?.copilotWire === "responses" ? "responses" : "chat-completions";
}
/**
* The upstream protocol for ONE REQUEST: the model's default wire, except
* that a dual-protocol model defaulting to chat completions must reroute to
* Responses when the request combines function tools with a reasoning effort
* — Copilot rejects exactly that combination on /chat/completions with
* HTTP 400 invalid_request_body ("Function tools with reasoning_effort are
* not supported … use /v1/responses or set reasoning_effort to 'none'",
* observed on gpt-5.4) while /responses serves it. Effort 'none' stays on
* the chat wire (the API allows the combination there), and models not
* listing /responses never reroute.
* @param entry - the discovered catalog entry, when known.
* @param options - the harness generate options (tools + effort only).
* @returns the protocol the request for this model must speak.
*/
function copilotRequestWire(entry, options) {
	const wire = copilotWireFor(entry);
	if (wire !== "chat-completions") return wire;
	if (entry?.copilotResponses !== true) return wire;
	if (options.tools === void 0 || options.tools.length === 0) return wire;
	if (options.reasoningEffort === void 0 || options.reasoningEffort === "none") return wire;
	return "responses";
}
const COPILOT_CHAT_CALL_ID_MAX_LENGTH = 40;
const COPILOT_RESPONSES_CALL_ID_MAX_LENGTH = 64;
const COPILOT_CALL_ID_PREFIX = "call_";
const COPILOT_CALL_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
/** Text marking a repaired tool output as an unknown outcome; the model must verify before retrying. */
const COPILOT_UNKNOWN_TOOL_OUTCOME = "The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";
/**
* The output cap for one Copilot model: configuration may lower the default,
* but never exceeds a server-advertised `max_output_tokens` ceiling; the
* built-in constant is the last resort.
*/
function copilotMaxTokens(configured, discovered) {
	const outputLimit = discovered?.maxOutputTokens;
	const preferred = configured?.maxTokens ?? outputLimit ?? COPILOT_DEFAULT_MAX_TOKENS;
	return outputLimit === void 0 ? preferred : Math.min(preferred, outputLimit);
}
/** Whether any block (including nested legacy `tool-result` blocks) carries an image. */
function hasImageBlock(blocks) {
	return blocks.some((block) => block.type === "image" || block.type === "tool-result" && hasImageBlock(block.content));
}
/** Whether any message in the request carries image input (top-level or inside tool results). */
function hasVisionBlocks(messages) {
	return messages.some((message) => hasImageBlock(message.content));
}
/**
* Request-local, prefix-stable, collision-safe tool-call ID normalizer.
* Already-valid IDs matching `^[a-zA-Z0-9_-]+$` within `maxLength` are kept
* verbatim when unused (preserving prompt-cache prefixes for all-valid
* histories). Invalid, empty, overlong, or colliding IDs receive deterministic
* SHA-256-derived wire IDs without altering any earlier assignment.
*/
function createCopilotCallIdNormalizer(maxLength) {
	const mapping = /* @__PURE__ */ new Map();
	const used = /* @__PURE__ */ new Set();
	const hashLength = maxLength - 5;
	return (rawId) => {
		const existing = mapping.get(rawId);
		if (existing !== void 0) return existing;
		if (rawId.length > 0 && rawId.length <= maxLength && COPILOT_CALL_ID_PATTERN.test(rawId) && !used.has(rawId)) {
			mapping.set(rawId, rawId);
			used.add(rawId);
			return rawId;
		}
		let attempt = 0;
		let candidate;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) hash.update(String(attempt)).update("\0");
			candidate = `${COPILOT_CALL_ID_PREFIX}${hash.update(rawId).digest("hex").slice(0, hashLength)}`;
			attempt += 1;
		} while (used.has(candidate));
		mapping.set(rawId, candidate);
		used.add(candidate);
		return candidate;
	};
}
/**
* Ensure a Chat Completions tool call's `function.arguments` is a valid JSON
* object string. Valid JSON object strings are returned verbatim to preserve
* prompt-cache bytes; empty, whitespace, malformed, or non-object payloads
* degrade to `'{}'` so Copilot's Gemini/Claude bridges never fail JSON parsing.
*/
function normalizeChatToolArguments(raw) {
	if (typeof raw !== "string") return "{}";
	const trimmed = raw.trim();
	if (trimmed.length === 0) return "{}";
	try {
		const parsed = JSON.parse(trimmed);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return raw;
	} catch {}
	return "{}";
}
/** Drop empty/whitespace-only text parts from a content-part array without mutating it. */
function filterNonEmptyContentParts(parts) {
	return parts.filter((part) => {
		if (typeof part !== "object" || part === null) return false;
		const record$1 = part;
		if (record$1.type === "text") return typeof record$1.text === "string" && record$1.text.trim().length > 0;
		return true;
	});
}
/**
* Request-local sanitization and reconciliation for Copilot `/chat/completions`
* messages. Durable history and the pure `toChatMessages` translator stay
* unchanged; this boundary repair ensures cross-provider histories (e.g.
* Codex → Copilot Gemini/Claude) satisfy Copilot gateway invariants:
* 1. Drop empty-text-only `assistant` (no `tool_calls`) and `user` messages
*    (e.g. silent `{ type: 'text', text: '' }` blocks from Responses).
* 2. Downgrade `developer` messages to `user` so non-OpenAI Copilot models do
*    not reject them on hosts that do not strip them upstream.
* 3. Normalize `tool_calls[].function.arguments` to valid JSON object strings.
* 4. Normalize `tool_call_id`s (`^[a-zA-Z0-9_-]+$`, ≤40 chars) deterministically
*    and prefix-stably without collisions.
* 5. Regroup every `role: 'tool'` answering an `assistant.tool_calls` batch
*    immediately after that assistant message, deferring spliced non-`tool`
*    messages (e.g. `goal` / `model-selection` context injections) until after
*    the contiguous `tool` run; synthesize unknown-outcome `role: 'tool'`
*    messages for missing call IDs and drop orphan/duplicate `role: 'tool'`
*    messages.
* @param messages - translated Chat Completions wire messages.
* @returns sanitized wire messages ready for Copilot `/chat/completions`.
*/
function sanitizeCopilotChatMessages(messages) {
	const normalizeId = createCopilotCallIdNormalizer(COPILOT_CHAT_CALL_ID_MAX_LENGTH);
	const cleaned = [];
	for (const message of messages) {
		const role = message.role;
		if (role === "system") {
			cleaned.push(message);
			continue;
		}
		if (role === "user" || role === "developer") {
			const content = message.content;
			let nextContent;
			if (typeof content === "string") {
				if (content.trim().length === 0) continue;
				nextContent = content;
			} else if (Array.isArray(content)) {
				const filtered = filterNonEmptyContentParts(content);
				if (filtered.length === 0) continue;
				nextContent = filtered.length === content.length ? content : filtered;
			} else continue;
			if (role === "user" && nextContent === content) cleaned.push(message);
			else cleaned.push({
				...message,
				role: "user",
				content: nextContent
			});
			continue;
		}
		if (role === "tool") {
			if (typeof message.tool_call_id !== "string") continue;
			const nextId = normalizeId(message.tool_call_id);
			cleaned.push(nextId === message.tool_call_id ? message : {
				...message,
				tool_call_id: nextId
			});
			continue;
		}
		if (role === "assistant") {
			const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : void 0;
			if (rawCalls === void 0 || rawCalls.length === 0) {
				const content = message.content;
				if (typeof content === "string") {
					if (content.trim().length === 0) continue;
					cleaned.push(message);
				} else if (Array.isArray(content)) {
					const filtered = filterNonEmptyContentParts(content);
					if (filtered.length === 0) continue;
					cleaned.push(filtered.length === content.length ? message : {
						...message,
						content: filtered
					});
				}
				continue;
			}
			let callsChanged = false;
			const normalizedCalls = rawCalls.map((call) => {
				const nextId = normalizeId(typeof call.id === "string" ? call.id : "");
				const fn = typeof call.function === "object" && call.function !== null ? call.function : void 0;
				const nextArgs = fn === void 0 ? void 0 : normalizeChatToolArguments(fn.arguments);
				const idChanged = nextId !== call.id;
				const argsChanged = fn !== void 0 && nextArgs !== fn.arguments;
				if (!idChanged && !argsChanged) return call;
				callsChanged = true;
				return {
					...call,
					id: nextId,
					...fn === void 0 ? {} : { function: argsChanged ? {
						...fn,
						arguments: nextArgs
					} : fn }
				};
			});
			cleaned.push(callsChanged ? {
				...message,
				tool_calls: normalizedCalls
			} : message);
			continue;
		}
		cleaned.push(message);
	}
	const out = [];
	let index = 0;
	while (index < cleaned.length) {
		const current$2 = cleaned[index];
		if (current$2.role === "tool") {
			index += 1;
			continue;
		}
		const toolCalls = current$2.role === "assistant" && Array.isArray(current$2.tool_calls) ? current$2.tool_calls : void 0;
		if (toolCalls === void 0 || toolCalls.length === 0) {
			out.push(current$2);
			index += 1;
			continue;
		}
		out.push(current$2);
		const expectedOrder = [];
		const expectedSet = /* @__PURE__ */ new Set();
		for (const call of toolCalls) if (typeof call.id === "string" && !expectedSet.has(call.id)) {
			expectedSet.add(call.id);
			expectedOrder.push(call.id);
		}
		const matchedTools = [];
		const answered = /* @__PURE__ */ new Set();
		const deferred = [];
		index += 1;
		while (index < cleaned.length && cleaned[index].role !== "assistant") {
			const next = cleaned[index];
			if (next.role === "tool") {
				const id = typeof next.tool_call_id === "string" ? next.tool_call_id : void 0;
				if (id !== void 0 && expectedSet.has(id) && !answered.has(id)) {
					answered.add(id);
					matchedTools.push(next);
				}
			} else deferred.push(next);
			index += 1;
		}
		out.push(...matchedTools);
		for (const id of expectedOrder) if (!answered.has(id)) out.push({
			role: "tool",
			tool_call_id: id,
			content: COPILOT_UNKNOWN_TOOL_OUTCOME
		});
		out.push(...deferred);
	}
	return out;
}
/**
* Request-local normalization and tool-call reconciliation for Copilot
* `/responses` input items: bounds/sanitizes `call_id`s (`^[a-zA-Z0-9_-]+$`,
* ≤64 chars, prefix-stable and collision-safe), inserts an unknown-outcome
* `function_call_output` immediately after any `function_call` missing one,
* and drops orphan or duplicate `function_call_output` items.
* @param input - translated Responses input items.
* @returns sanitized and balanced Responses input items.
*/
function sanitizeCopilotResponsesInput(input) {
	const normalizeId = createCopilotCallIdNormalizer(COPILOT_RESPONSES_CALL_ID_MAX_LENGTH);
	const normalized = input.map((item) => {
		if ((item.type === "function_call" || item.type === "function_call_output") && typeof item.call_id === "string") {
			const nextId = normalizeId(item.call_id);
			return nextId === item.call_id ? item : {
				...item,
				call_id: nextId
			};
		}
		return item;
	});
	const calls = /* @__PURE__ */ new Set();
	const outputs = /* @__PURE__ */ new Set();
	let hasDuplicateOutput = false;
	for (const item of normalized) if (item.type === "function_call" && typeof item.call_id === "string") calls.add(item.call_id);
	else if (item.type === "function_call_output" && typeof item.call_id === "string") {
		if (outputs.has(item.call_id)) hasDuplicateOutput = true;
		outputs.add(item.call_id);
	}
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (missing.size === 0 && !hasDuplicateOutput && [...outputs].every((callId) => calls.has(callId))) return normalized;
	const balanced = [];
	const emittedOutputs = /* @__PURE__ */ new Set();
	for (const item of normalized) {
		if (item.type === "function_call_output") {
			if (typeof item.call_id !== "string" || !calls.has(item.call_id) || emittedOutputs.has(item.call_id)) continue;
			emittedOutputs.add(item.call_id);
			balanced.push(item);
			continue;
		}
		balanced.push(item);
		if (item.type === "function_call" && typeof item.call_id === "string" && missing.delete(item.call_id)) {
			emittedOutputs.add(item.call_id);
			balanced.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: COPILOT_UNKNOWN_TOOL_OUTCOME
			});
		}
	}
	return balanced;
}
/**
* The chat completions request body for one generation. The output cap rides
* `max_completion_tokens` — the newer OpenAI-family models on Copilot reject
* the legacy `max_tokens` parameter outright (HTTP 400 "Unsupported
* parameter"), and the rest of the catalog accepts the new spelling.
* @param options - the harness generate options.
* @param messages - translated wire messages (images pre-resolved).
* @returns the JSON body.
*/
function copilotChatRequestBody(options, messages) {
	const tools = options.tools !== void 0 && options.tools.length > 0 ? isCopilotGeminiModel(options.model) ? sanitizeCopilotGeminiChatTools(toChatTools(options.tools)) : toChatTools(options.tools) : void 0;
	return {
		model: options.model,
		messages: sanitizeCopilotChatMessages(messages),
		...tools !== void 0 && tools.length > 0 ? {
			tools,
			tool_choice: "auto"
		} : {},
		...options.maxTokens !== void 0 ? { max_completion_tokens: options.maxTokens } : {},
		...options.reasoningEffort !== void 0 ? { reasoning_effort: String(options.reasoningEffort) } : {},
		stream: true,
		stream_options: { include_usage: true }
	};
}
/**
* The Responses request body for one generation (the wire the `/responses`-
* only model families speak). Usage arrives on `response.completed`.
* @param options - the harness generate options.
* @param resolved - translated instructions + input (images pre-resolved).
* @returns the JSON body.
*/
function copilotResponsesRequestBody(options, resolved) {
	return {
		model: options.model,
		...resolved.instructions !== void 0 ? { instructions: resolved.instructions } : {},
		input: sanitizeCopilotResponsesInput(resolved.input),
		...options.tools !== void 0 && options.tools.length > 0 ? {
			tools: toResponsesTools(options.tools, { strict: false }),
			tool_choice: "auto"
		} : {},
		...options.maxTokens !== void 0 ? { max_output_tokens: options.maxTokens } : {},
		...options.reasoningEffort !== void 0 ? { reasoning: { effort: String(options.reasoningEffort) } } : {},
		include: ["reasoning.encrypted_content"],
		stream: true
	};
}
/**
* The replayable form of one completed reasoning item: the COMPLETE item as
* the gateway delivered it on `response.output_item.done` — its ORIGINAL id
* (captured before the stable-key rewrite), summary parts, status, and the
* encrypted payload. A reasoning item's `id` and `summary` are not optional
* in the Responses input schema, so an item missing its id or its blob is
* not replayable and degrades to the no-replay path instead of risking an
* invalid input item.
*/
function completedReasoningItem(item) {
	if (typeof item.encrypted_content !== "string" || item.encrypted_content.length === 0) return void 0;
	if (typeof item.id !== "string" || item.id.length === 0) return void 0;
	return {
		type: "reasoning",
		id: item.id,
		...Array.isArray(item.summary) ? { summary: item.summary } : {},
		...typeof item.status === "string" && item.status.length > 0 ? { status: item.status } : {},
		encrypted_content: item.encrypted_content
	};
}
/**
* Rewrite Copilot's Responses-gateway item ids into stable per-item keys.
* Unlike chatgpt.com's Responses backend, the Copilot gateway mints a FRESH
* opaque `item.id`/`item_id` on every event of one response (the `added`,
* each delta, and the `done` all differ), which defeats id-keyed block
* assembly in the shared translator: text fragments would each open their
* own block, `done` would synthesize duplicates, and a function call whose
* arguments arrive whole only on `done` (the deltas carry empty strings)
* would close empty. The stable key derives from the event's `output_index`
* — the item's position in the response's output array, which survives the
* gateway's per-event id churn even when two items' events interleave on
* the wire (parallel tool calls do exactly that). Events without an
* `output_index` fall back to the key of the last `output_item.added`, which
* is only correct while one item's events stay contiguous — the pre-
* interleaving behavior, kept for gateways that omit the field; with no
* `added` seen yet they key to `copilot-item-0` as before. Function-call
* identity additionally rides the gateway-stable `call_id`.
*/
var CopilotResponsesItemNormalizer = class {
	adds = 0;
	lastKey = "copilot-item-0";
	/** Call ids and completed reasoning items collected for the open response. */
	capturedCallIds = [];
	capturedReasoning = [];
	/**
	* @param onCaptured - fired at each `response.completed` that produced BOTH
	*   function calls and completed reasoning items, receiving the response's
	*   call ids and replayable reasoning items so the adapter can replay them
	*   on the next request.
	*/
	constructor(onCaptured) {
		this.onCaptured = onCaptured;
	}
	/**
	* [2026-08-23]-[a single arrival-order ordinal mis-buckets every event after
	* a second item's `added`, mangling interleaved parallel tool calls;
	* output_index is the only correlator the gateway keeps stable]-[changes
	* keys only for streams that carry output_index; no-index streams keep the
	* old last-added-key behavior byte for byte]
	*/
	keyFor(event) {
		return event.output_index !== void 0 ? `copilot-item-${String(event.output_index)}` : this.lastKey;
	}
	/**
	* Rewrite one parsed Responses event.
	* @param event - the event as parsed off the wire.
	* @returns the event with a stable item key.
	*/
	push(event) {
		if (event.type === "response.output_item.added") {
			this.adds += 1;
			const key = event.output_index !== void 0 ? `copilot-item-${String(event.output_index)}` : `copilot-item-${String(this.adds)}`;
			this.lastKey = key;
			const item = event.item;
			if (item?.type === "function_call" && typeof item.call_id === "string" && item.call_id.length > 0) this.capturedCallIds.push(item.call_id);
			return item === void 0 ? event : {
				...event,
				item: {
					...item,
					id: key
				}
			};
		}
		if (event.type === "response.output_item.done") {
			const item = event.item;
			if (item?.type === "reasoning") {
				const captured = completedReasoningItem(item);
				if (captured !== void 0) this.capturedReasoning.push(captured);
			}
			return item === void 0 ? event : {
				...event,
				item: {
					...item,
					id: this.keyFor(event)
				}
			};
		}
		if (event.type === "response.completed") {
			if (this.capturedCallIds.length > 0 && this.capturedReasoning.length > 0) this.onCaptured?.(this.capturedCallIds, this.capturedReasoning);
			this.capturedCallIds = [];
			this.capturedReasoning = [];
			return event;
		}
		if (event.item_id === void 0) return event;
		return {
			...event,
			item_id: this.keyFor(event)
		};
	}
};
/** Copilot wire adapter: one instance serves the `copilot` provider route. */
var CopilotAdapter = class CopilotAdapter extends LlmAdapter {
	catalog;
	/** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
	accountCatalogs = /* @__PURE__ */ new Map();
	accountCatalogsInvalidated = false;
	invalidatedAccounts = /* @__PURE__ */ new Set();
	/** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
	catalogOwner;
	/**
	* [2026-08-23]-[a reasoning model continuing a tool chain must get its
	* reasoning back or it restarts from scratch every tool round trip; the
	* items live in ADAPTER memory because dsh-llm's reasoning ContentBlock is
	* a closed shape that cannot carry them through the harness]-[entries are
	* namespaced per ACCOUNT × CONVERSATION × MODEL, idle out via a sliding
	* TTL, and the whole store is dropped on auth transitions, so replay
	* degrades to the old behavior instead of leaking across contexts]
	*/
	replayByScope = /* @__PURE__ */ new Map();
	/** Call-id entries kept per scope; see {@link captureReasoning}. */
	static REPLAY_CALL_LIMIT = 64;
	/** Conversation scopes kept at once; bounds memory when many sessions interleave. */
	static REPLAY_SCOPE_LIMIT = 32;
	/** How long a captured entry stays replayable; tool round trips take minutes, not hours. */
	static REPLAY_TTL_MS = 30 * 6e4;
	constructor(options) {
		super();
		this.options = options;
		this.catalog = new ModelCatalogCache(options.catalogStore, void 0, options.onCatalogChanged);
	}
	/** Discovery fetcher: resolves the session through the refresh-aware path. */
	async fetchCatalog(account, signal) {
		return fetchCopilotModels(await this.options.tokens.session(account), this.options.fetchFn, signal);
	}
	/** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
	clearAccountCatalog(account) {
		if (account === void 0) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else this.invalidatedAccounts.add(account);
		if (account === void 0) {
			for (const cache of this.accountCatalogs.values()) cache.invalidate();
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (account === void 0 || this.catalogOwner === account || this.catalogOwner === void 0) {
			this.catalogOwner = void 0;
			this.catalog.invalidate();
		}
	}
	/** Default and secondary accounts each seed their own persisted catalog. */
	async catalogFor(account) {
		const defaultKey = await this.options.tokens.defaultAccount();
		const key = account ?? defaultKey;
		if (key === void 0 || key === defaultKey) {
			if (this.catalogOwner !== void 0 && this.catalogOwner !== defaultKey) this.catalog.invalidate();
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === void 0) {
			cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), void 0, this.options.onCatalogChanged);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) cache.invalidate();
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "GitHub Copilot"
		};
	}
	providerRetryPolicy(provider) {
		return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `copilot: provider "${provider}" retryPolicy`);
	}
	staticModels(provider) {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? ["text"]
		}));
	}
	async listModels(provider) {
		const own = await this.listOwnModels(provider, void 0, void 0, true);
		const pool = this.options.pool?.();
		if (pool === void 0) return own;
		const extra = await pool.modelsForProvider(provider);
		const seen = new Set(own.map((model) => model.id));
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}
	/** The provider's own catalog: union of every account, or one account when named. */
	async listOwnModels(provider, account, signal, preferCached = false) {
		if (account === void 0) {
			const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
			if (accounts.length === 0) return [];
			return unionAccountCatalogs(accounts, (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached), {
				timeoutMs: DISCOVERY_TIMEOUT_MS,
				...signal === void 0 ? {} : { signal }
			});
		}
		if (!await this.options.tokens.hasSession(account)) return [];
		if (!this.options.discovery) return this.staticModels(provider);
		const catalog = await this.catalogFor(account);
		try {
			return (await catalog.get(() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)), preferCached)).map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				...model.description === void 0 ? {} : { description: model.description },
				...model.inputModalities === void 0 ? {} : { inputModalities: model.inputModalities }
			}));
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) throw error;
			if (isMissingOrInvalidCredential(error)) return [];
			this.options.onWarn?.(`copilot model discovery failed; using the built-in catalog (${errorChain(error)})`);
			return this.staticModels(provider);
		}
	}
	/**
	* The discovered entry for one model. Resolved through the cache's
	* stale-while-revalidate path: capability metadata must stay stable across
	* a long conversation — a mid-turn refetch must neither block nor fail the
	* call before provider I/O.
	*/
	async discovered(model) {
		if (!this.options.discovery) return void 0;
		return discoverAcrossAccounts((await this.options.tokens.list()).map((entry) => entry.key), async (account) => {
			return (await (await this.catalogFor(account)).resolve(() => this.fetchCatalog(account)))?.find((entry) => entry.id === model);
		});
	}
	/**
	* [2026-08-23]-[a manually configured responses-only model combined with
	* `discovery:false` left discovered() undefined, so copilotRequestWire
	* silently defaulted to /chat/completions and the request 404/400'd at the
	* gateway; an explicit config wire must win over catalog inference]-[config
	* `models[].wire` now routes the request even without discovery]
	*/
	configuredWireEntry(model) {
		const configured = this.options.models.find((entry) => entry.id === model);
		return configured?.wire === void 0 ? void 0 : {
			id: configured.id,
			name: configured.name ?? configured.id,
			copilotWire: configured.wire
		};
	}
	/**
	* The replay scope isolating one ACCOUNT × CONVERSATION × MODEL. The
	* account identity is the session's long-lived GitHub token (stable across
	* Copilot-token refreshes, different per GitHub login); the conversation is
	* the loop-stamped `sessionId`, falling back to the first message's id
	* when a hand-built request carries no session stamp. Identity-free
	* requests have no replay scope; the model separates
	* wire families. A call id captured in one scope is invisible to every
	* other scope, so reused ids cannot leak reasoning across accounts,
	* conversations, or models.
	*/
	replayScope(tokenKey, options) {
		const conversation = options.sessionId !== void 0 ? `session:${String(options.sessionId)}` : options.messages[0]?.id !== void 0 ? `anchor:${String(options.messages[0].id)}` : void 0;
		if (conversation === void 0) return void 0;
		return `${tokenKey}\u0000${conversation}\u0000${options.model}`;
	}
	/**
	* Store one response's completed reasoning items behind every call id it
	* produced, inside one replay scope. Retention: a CONSUMED entry is kept —
	* every later round of the same conversation replays ALL its earlier
	* function_calls — until it idles out of the TTL (see {@link replayFor})
	* or the per-scope entry cap evicts it oldest-first. All calls of one
	* response share ONE entry object: toResponsesInput dedupes replays by
	* array reference, so parallel calls replay the items once instead of once
	* per call.
	*/
	captureReasoning(scope, callIds, items) {
		if (scope === void 0) return;
		let entries = this.replayByScope.get(scope);
		if (entries === void 0) {
			entries = /* @__PURE__ */ new Map();
			this.replayByScope.set(scope, entries);
		} else {
			this.replayByScope.delete(scope);
			this.replayByScope.set(scope, entries);
		}
		const now = Date.now();
		for (const [callId, entry$1] of entries) if (now - entry$1.at >= CopilotAdapter.REPLAY_TTL_MS) entries.delete(callId);
		const entry = {
			items: [...items],
			at: now
		};
		for (const callId of callIds) entries.set(callId, entry);
		while (entries.size > CopilotAdapter.REPLAY_CALL_LIMIT) {
			const oldest = entries.keys().next().value;
			if (oldest === void 0) break;
			entries.delete(oldest);
		}
		while (this.replayByScope.size > CopilotAdapter.REPLAY_SCOPE_LIMIT) {
			const oldest = this.replayByScope.keys().next().value;
			if (oldest === void 0) break;
			this.replayByScope.delete(oldest);
		}
	}
	/**
	* The replay items for one call id in one scope, when still fresh. The TTL
	* bounds IDLE time, not total age: a hit refreshes the entry (and its
	* eviction recency), so an ongoing conversation keeps its chain alive
	* while a conversation that stopped asking forgets within the TTL. An
	* absent or aged-out entry answers `undefined` — the no-replay
	* degradation, never an error.
	*/
	replayFor(scope, callId) {
		if (scope === void 0) return void 0;
		const entries = this.replayByScope.get(scope);
		const entry = entries?.get(callId);
		if (entries === void 0 || entry === void 0) return void 0;
		const now = Date.now();
		if (now - entry.at >= CopilotAdapter.REPLAY_TTL_MS) return void 0;
		entry.at = now;
		entries.delete(callId);
		entries.set(callId, entry);
		this.replayByScope.delete(scope);
		this.replayByScope.set(scope, entries);
		return entry.items;
	}
	/**
	* Drop every captured replay entry. Lookup correctness never depends on
	* the call — the scope already carries the account identity — but the host
	* wiring invokes this on every copilot auth transition (login, logout,
	* credential death) so a switched account's memory never holds the
	* previous account's encrypted reasoning at all; conversation teardown is
	* bounded by the TTL and the caps.
	*/
	clearReplayState() {
		this.replayByScope.clear();
	}
	async resolveModel(provider, model) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(provider, model)) return pool.resolveModel(provider, model);
		return this.resolveOwnModel(provider, model);
	}
	/** Capability resolution of the provider's own models (the pool resolves members here). */
	async resolveOwnModel(provider, model) {
		const discovered = await this.discovered(model);
		const configured = this.options.models.find((entry) => entry.id === model);
		const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), discovered?.reasoning);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...discovered?.description === void 0 ? {} : { description: discovered.description },
			inputModalities: discovered?.inputModalities ?? configured?.inputModalities ?? ["text"],
			context: { contextWindow: discovered?.contextWindow ?? configured?.contextWindow ?? COPILOT_CONTEXT_WINDOW },
			defaultMaxTokens: copilotMaxTokens(configured, discovered),
			...reasoning === void 0 ? {} : { reasoning }
		};
	}
	async *stream(options) {
		const pool = this.options.pool?.();
		if (pool !== void 0 && await pool.owns(options.provider, options.model)) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}
	/** Pool seam: stream through one specific account instead of the default. */
	streamAccount(options, account) {
		return this.streamCore(options, account);
	}
	async *streamCore(options, account) {
		const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
		try {
			const configuredWire = this.configuredWireEntry(options.model);
			const discovered = configuredWire === void 0 ? await this.discovered(options.model) : void 0;
			const wire = copilotRequestWire(configuredWire ?? discovered, options);
			const maxOutputTokens = discovered?.maxOutputTokens;
			let session = await this.options.tokens.session(account);
			const scope = this.replayScope(session.refreshToken, options);
			let response = await this.request(options, session, watchdog.signal, wire, scope, maxOutputTokens);
			if (response.status === 401) {
				await latestVsCodeVersion(this.options.fetchFn ?? proxiedFetch, true);
				session = await this.options.tokens.session(account, true);
				response = await this.request(options, session, watchdog.signal, wire, scope, maxOutputTokens);
			}
			if (!response.ok) throw await httpLlmError(response, "copilot API", {
				...this.options.onWarn === void 0 ? {} : { onWarn: this.options.onWarn },
				requestIdHeader: "x-github-request-id"
			});
			if (response.body === null) throw new LlmError("copilot API returned no response body", EMPTY_RESPONSE_CODE);
			const pulse = () => {
				watchdog.pulse();
			};
			if (wire === "responses") {
				const normalizer = new CopilotResponsesItemNormalizer((callIds, items) => {
					this.captureReasoning(scope, callIds, items);
				});
				yield* streamResponses(response.body, pulse, (event) => normalizer.push(event));
			} else yield* streamChatCompletions(response.body, pulse);
		} catch (error) {
			throw mapFetchFailure("copilot API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}
	async request(options, session, signal, wire, replayScopeKey, maxOutputTokens) {
		const messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal);
		const hasVision = hasVisionBlocks(messages);
		const effectiveOptions = maxOutputTokens !== void 0 && options.maxTokens !== void 0 && options.maxTokens > maxOutputTokens ? {
			...options,
			maxTokens: maxOutputTokens
		} : options;
		const body = wire === "responses" ? copilotResponsesRequestBody(effectiveOptions, toResponsesInput(messages, effectiveOptions.system, (callId) => this.replayFor(replayScopeKey, callId))) : copilotChatRequestBody(effectiveOptions, toChatMessages(messages, effectiveOptions.system));
		return proxiedFetch(wire === "responses" ? COPILOT_RESPONSES_URL : COPILOT_API_URL, {
			method: "POST",
			headers: {
				"authorization": `Bearer ${session.accessToken}`,
				"accept": "text/event-stream",
				"content-type": "application/json",
				...copilotHeaders(hasVision, await latestVsCodeVersion(this.options.fetchFn ?? proxiedFetch))
			},
			body: JSON.stringify(body),
			signal
		});
	}
};

//#endregion
//#region src/translate/google-ai-ultra.ts
const REPLAY_KIND = "google-ai-ultra";
const SKIP_SIGNATURE = "skip_thought_signature_validator";
function textBlock(text) {
	return {
		type: "text",
		text: text.toWellFormed()
	};
}
function images(blocks) {
	return blocks.flatMap((block) => block.type === "image" && "dataBase64" in block ? [{
		type: "image",
		mime_type: block.mediaType,
		data: block.dataBase64
	}] : []);
}
function messageText(blocks) {
	return blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n").toWellFormed();
}
function jsonObject(text) {
	try {
		const parsed = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
	} catch {}
}
function hasSchemaRef(value) {
	if (Array.isArray(value)) return value.some(hasSchemaRef);
	if (!value || typeof value !== "object") return false;
	return Object.hasOwn(value, "$ref") || Object.values(value).some(hasSchemaRef);
}
/** Preserve JSON Schema keywords and inline local definitions when possible. */
function googleToolParameters(parameters) {
	const { $schema: _schema,...root } = parameters;
	let remaining = 256;
	function visit(value, seen) {
		if (Array.isArray(value)) return value.map((item) => visit(item, seen));
		if (value === null || typeof value !== "object") return value;
		const { $ref,...siblings } = googleRecord(value);
		let target;
		if (typeof $ref === "string") {
			if (!$ref.startsWith("#/") || seen.includes($ref) || remaining-- <= 0) throw new Error("Unresolved tool schema reference");
			target = $ref.slice(2).split("/").reduce((node, part) => {
				const record$1 = googleRecord(node);
				const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
				return Object.hasOwn(record$1, key) ? record$1[key] : void 0;
			}, root);
			if (target === void 0) throw new Error("Unresolved tool schema reference");
		}
		const fields = Object.fromEntries(Object.entries(siblings).map(([key, item]) => [key, visit(item, seen)]));
		return typeof $ref === "string" ? {
			...googleRecord(visit(target, [...seen, $ref])),
			...fields
		} : fields;
	}
	const { $defs: _defs, definitions: _definitions,...schema } = root;
	try {
		return {
			type: "object",
			properties: {},
			...googleRecord(visit(schema, []))
		};
	} catch {
		return {
			type: "object",
			properties: {},
			...root
		};
	}
}
function buildInput(messages, provider, model, baseSystem) {
	const input = [];
	const system = baseSystem ? [baseSystem] : [];
	const names = /* @__PURE__ */ new Map();
	const result = (id, blocks, isError) => {
		const text = messageText(blocks);
		const media = images(blocks);
		const json = media.length ? void 0 : jsonObject(text);
		const name$1 = names.get(id);
		input.push({
			type: "function_result",
			call_id: id,
			...name$1 ? { name: name$1 } : {},
			result: media.length ? [...text ? [textBlock(text)] : [], ...media] : json && !hasSchemaRef(json) ? json : text,
			...isError ? { is_error: true } : {}
		});
	};
	for (const message of messages) {
		if (message.role === "system" || message.role === "developer") {
			const text = messageText(message.content);
			if (text) system.push(text);
			continue;
		}
		const callId = message.toolCallId ?? message.tool_call_id;
		if (callId && (message.role === "tool" || message.role === "user")) {
			result(callId, message.content, message.isError);
			continue;
		}
		let signed = false;
		const source = message.source;
		const replay = source?.kind === "model" && source.provider === provider && source.model === model ? googleRecord(source.replayState) : {};
		const blocks = googleRecord(replay.response).kind === REPLAY_KIND && Array.isArray(replay.blocks) ? replay.blocks : [];
		for (const [index, block] of message.content.entries()) {
			if (block.type === "tool-result") {
				result(block.toolCallId, block.content, block.isError);
				continue;
			}
			if (message.role === "assistant") {
				const signature = googleRecord(blocks[index]).thoughtSignature;
				if (block.type !== "reasoning" && typeof signature === "string" && signature) {
					input.push({
						type: "thought",
						signature
					});
					signed = true;
				}
				if (block.type === "reasoning") {
					if (typeof signature === "string" && signature) {
						signed = true;
						input.push({
							type: "thought",
							signature,
							...block.text.trim() ? { summary: [textBlock(block.text)] } : {}
						});
					}
				} else if (block.type === "tool-call") {
					if (!signed) input.push({
						type: "thought",
						signature: SKIP_SIGNATURE
					});
					signed = true;
					names.set(block.id, block.name);
					input.push({
						type: "function_call",
						id: block.id,
						name: block.name,
						arguments: jsonObject(block.arguments) ?? {}
					});
				} else if (block.type === "text" && block.text) {
					const previous = input.at(-1);
					if (previous?.type === "model_output") previous.content.push(textBlock(block.text));
					else input.push({
						type: "model_output",
						content: [textBlock(block.text)]
					});
				}
			} else if (message.role === "user") {
				const parts = block.type === "text" ? [textBlock(block.text)] : images([block]);
				if (parts.length) {
					const previous = input.at(-1);
					if (previous?.type === "user_input") previous.content.push(...parts);
					else input.push({
						type: "user_input",
						content: parts
					});
				}
			}
		}
	}
	return {
		input,
		systemInstruction: system.join("\n\n").toWellFormed()
	};
}
function googleInteractionsRequest(options, messages, maxTokens = SINGLE_REQUEST_OUTPUT_CAP) {
	const { input, systemInstruction } = buildInput(messages, options.provider, options.model, options.system);
	const tools = options.tools?.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description.toWellFormed(),
		parameters: googleToolParameters(tool.parameters)
	}));
	return {
		model: bareGoogleModel(options.model),
		store: false,
		stream: true,
		input,
		...systemInstruction ? { system_instruction: systemInstruction } : {},
		...tools?.length ? { tools } : {},
		generation_config: {
			max_output_tokens: Math.min(options.maxTokens ?? maxTokens, maxTokens, SINGLE_REQUEST_OUTPUT_CAP),
			...googleThinkingConfig(options.model, options.reasoningEffort),
			...tools?.length ? { tool_choice: typeof options.toolChoice === "object" ? { allowed_tools: {
				mode: "any",
				tools: [options.toolChoice.name]
			} } : options.toolChoice ?? "auto" } : {},
			...options.stop?.length ? { stop_sequences: options.stop.map((stop) => stop.toWellFormed()) } : {}
		}
	};
}
function googleInteractionsUsage(wire) {
	const count = (key) => typeof wire[key] === "number" && Number.isSafeInteger(wire[key]) && wire[key] >= 0 ? wire[key] : void 0;
	const cached = count("total_cached_tokens");
	const thoughts = count("total_thought_tokens");
	const total = count("total_tokens");
	return {
		inputTokens: Math.max(0, (count("total_input_tokens") ?? 0) - (cached ?? 0)),
		outputTokens: (count("total_output_tokens") ?? 0) + (thoughts ?? 0),
		...cached === void 0 ? {} : { cacheReadTokens: cached },
		...thoughts === void 0 ? {} : { reasoningTokens: thoughts },
		...total === void 0 ? {} : { totalTokens: total }
	};
}
function asText(value) {
	return typeof value === "string" ? value : "";
}
function textParts(value) {
	return Array.isArray(value) ? value.map((item) => asText(googleRecord(item).text)).join("") : "";
}
var GoogleInteractionsStream = class {
	open = /* @__PURE__ */ new Map();
	replay = [];
	interactionId = "";
	status = "";
	sawToolCall = false;
	completed = false;
	constructor(onError) {
		this.onError = onError;
	}
	push(value, eventName) {
		const event = googleRecord(value);
		const interaction = googleRecord(event.interaction);
		const index = typeof event.index === "number" ? event.index : 0;
		switch (event.event_type ?? eventName) {
			case "error": return this.onError(event.error ?? value);
			case "interaction.created":
				this.interactionId = asText(interaction.id);
				return [];
			case "interaction.status_update":
				this.status = asText(event.status);
				return [];
			case "step.start": return this.start(index, googleRecord(event.step));
			case "step.delta": return this.delta(index, googleRecord(event.delta));
			case "step.stop": return this.stop(index);
			case "interaction.completed": {
				const status = asText(interaction.status) || this.status;
				const incompleteReason = googleRecord(interaction.incomplete_details).reason;
				const truncated = [
					"incomplete",
					"budget_exceeded",
					"requires_continuation"
				].includes(status) || status === "requires_action" && (incompleteReason === "budget_exceeded" || incompleteReason === "max_tokens");
				const needsTools = status === "requires_action" || status === "completed" && this.sawToolCall;
				const kind = truncated ? "max-tokens" : needsTools ? "tool-calls" : status === "completed" ? "stop" : void 0;
				if (!kind) return this.onError(interaction.error ?? interaction.errors ?? event.error ?? interaction);
				const chunks = [...this.open.keys()].flatMap((key) => this.stop(key));
				if (interaction.usage && typeof interaction.usage === "object") chunks.push({
					type: "usage",
					usage: googleInteractionsUsage(googleRecord(interaction.usage))
				});
				const id = asText(interaction.id) || this.interactionId;
				chunks.push({
					type: "finish",
					reason: { kind },
					replayState: {
						response: {
							kind: REPLAY_KIND,
							version: 1,
							...id ? { interactionId: id } : {}
						},
						blocks: this.replay
					}
				});
				this.completed = true;
				return chunks;
			}
			default: return [];
		}
	}
	start(key, step) {
		const chunks = this.stop(key);
		const index = this.replay.length;
		let block;
		if (step.type === "thought" || step.type === "model_output") block = {
			index,
			type: step.type === "thought" ? "reasoning" : "text",
			signature: asText(step.signature),
			text: textParts(step.type === "thought" ? step.summary : step.content)
		};
		else if (step.type === "function_call") {
			const initial = typeof step.arguments === "string" ? step.arguments : step.arguments && typeof step.arguments === "object" ? JSON.stringify(step.arguments) : "{}";
			block = {
				index,
				type: "tool-call",
				id: ToolCallId(asText(step.id) || "call_" + randomUUID()),
				name: asText(step.name),
				args: "",
				initial
			};
			this.sawToolCall = true;
		} else return chunks;
		this.replay.push({});
		this.open.set(key, block);
		chunks.push({
			type: "block-start",
			index,
			blockType: block.type
		});
		if (block.type === "tool-call") chunks.push({
			type: "tool-call-delta",
			index,
			id: block.id,
			name: block.name,
			argumentsDelta: ""
		});
		else if (block.text) chunks.push({
			type: block.type === "text" ? "text-delta" : "reasoning-delta",
			index,
			text: block.text
		});
		return chunks;
	}
	delta(key, delta) {
		const block = this.open.get(key);
		if (!block) return [];
		const { index } = block;
		if (block.type === "tool-call") {
			const args = asText(delta.arguments);
			if (delta.type !== "arguments_delta" || !args) return [];
			block.args += args;
			return [{
				type: "tool-call-delta",
				index,
				id: block.id,
				argumentsDelta: args
			}];
		}
		if (delta.type === "thought_signature") block.signature += asText(delta.signature);
		const text = delta.type === "text" ? asText(delta.text) : delta.type === "thought_summary" ? asText(googleRecord(delta.content).text) || asText(delta.text) : "";
		if (!text) return [];
		block.text += text;
		return [{
			type: block.type === "text" ? "text-delta" : "reasoning-delta",
			index,
			text
		}];
	}
	stop(key) {
		const block = this.open.get(key);
		if (!block) return [];
		this.open.delete(key);
		const { index } = block;
		const chunks = [];
		let content;
		if (block.type === "tool-call") {
			if (!block.args) {
				block.args = block.initial;
				chunks.push({
					type: "tool-call-delta",
					index,
					id: block.id,
					argumentsDelta: block.args
				});
			}
			content = {
				type: "tool-call",
				id: block.id,
				name: block.name,
				arguments: block.args
			};
		} else {
			content = {
				type: block.type,
				text: block.text
			};
			if (block.signature) this.replay[index] = { thoughtSignature: block.signature };
		}
		chunks.push({
			type: "block-end",
			index,
			block: content
		});
		return chunks;
	}
};

//#endregion
//#region src/providers/google-ai-ultra.ts
function googleInteractionsUrl(baseURL = "https://generativelanguage.googleapis.com/v1beta") {
	const url = new URL(baseURL.trim());
	const localHttp = url.protocol === "http:" && [
		"localhost",
		"127.0.0.1",
		"[::1]"
	].includes(url.hostname);
	if (url.protocol !== "https:" && !localHttp || url.username || url.password) throw new Error("Invalid Google AI Ultra base URL");
	url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v\d+(?:(?:alpha|beta)\d*)?$/i, "") + "/v1beta/interactions:createPerUserQuota";
	url.search = "";
	url.hash = "";
	return url.href;
}
var GoogleRequestError = class extends Error {
	constructor(decision) {
		super(decision.message);
		this.decision = decision;
	}
};
var GoogleAiUltraAdapter = class extends LlmAdapter {
	url;
	cooldowns;
	constructor(options) {
		super();
		this.options = options;
		this.url = googleInteractionsUrl(options.baseURL);
		this.cooldowns = options.cooldowns ?? new GoogleAllowanceCooldowns();
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "Google AI Ultra"
		};
	}
	providerRetryPolicy() {
		return {
			mode: "normal",
			maxRetries: 0,
			retryableCodes: [],
			initialDelayMs: 500,
			maxDelayMs: 1e4,
			jitterRatio: 0
		};
	}
	listModels(provider) {
		return this.listOwnModels(provider);
	}
	async listOwnModels(provider) {
		return this.options.models.map(({ id, name: name$1 }) => ({
			provider,
			id,
			name: name$1 ?? id
		}));
	}
	clearAccountCatalog() {}
	resolveModel(provider, model) {
		return this.resolveOwnModel(provider, model);
	}
	async resolveOwnModel(provider, model) {
		const entry = this.options.models.find((item) => item.id === model);
		if (!entry) throw new LlmError("Unknown Google AI Ultra model: " + model, "NO_ADAPTER");
		const profile = googleThinkingProfile(model);
		const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), profile && {
			efforts: profile.levels.map((level) => ({
				id: ReasoningEffortId(level),
				name: effortDisplayName(level)
			})),
			defaultEffort: ReasoningEffortId(profile.defaultLevel)
		});
		return {
			provider,
			id: model,
			name: entry.name ?? model,
			inputModalities: entry.inputModalities ?? ["text", "image"],
			context: { contextWindow: entry.contextWindow ?? GOOGLE_AI_ULTRA_CONTEXT_WINDOW },
			defaultMaxTokens: Math.min(entry.maxTokens ?? SINGLE_REQUEST_OUTPUT_CAP, SINGLE_REQUEST_OUTPUT_CAP),
			...reasoning ? { reasoning } : {}
		};
	}
	async *stream(options) {
		const account = await this.options.tokens.defaultAccount();
		if (account === void 0) throw new LlmError("Sign in to Google AI Ultra in Settings → Subscriptions.", "MISSING_CREDENTIAL");
		yield* this.streamAccount(options, account);
	}
	async *streamAccount(options, account) {
		const key = await this.options.tokens.resolveAccount(account);
		const active = this.cooldowns.active(key);
		if (active) throw googleAiUltraLlmError(active);
		const info = await this.resolveOwnModel(options.provider, options.model);
		const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
		const signal = watchdog.signal;
		const tokens = this.options.tokens;
		let session;
		let didRefresh = false;
		let rpmRetries = 0;
		let transientRetries = 0;
		try {
			const messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal);
			const body = JSON.stringify(googleInteractionsRequest(options, messages, info.defaultMaxTokens));
			session = await withAbortSignal(() => tokens.session(key), signal);
			for (;;) {
				const cooldown = this.cooldowns.active(key);
				if (cooldown) throw googleAiUltraLlmError(cooldown);
				let emitted = false;
				try {
					watchdog.pulse();
					const response = await (this.options.fetchFn ?? proxiedFetch)(this.url, {
						method: "POST",
						redirect: "error",
						signal,
						body,
						headers: {
							Authorization: "Bearer " + session.accessToken,
							"Content-Type": "application/json",
							Accept: "text/event-stream"
						}
					});
					if (!response.ok) {
						const error = await response.text().catch(() => "");
						throw new GoogleRequestError(classifyGoogleAiUltraError(response.status, error, response.headers));
					}
					if (!response.body) throw new LlmError("Google AI Ultra returned no stream", "EMPTY_RESPONSE");
					const stream = new GoogleInteractionsStream((error) => {
						throw new GoogleRequestError(classifyGoogleAiUltraError(void 0, error, response.headers));
					});
					for await (const frame of parseSse(response.body, () => watchdog.pulse())) {
						if (frame.data.trim() === "[DONE]") continue;
						let payload;
						try {
							payload = JSON.parse(frame.data);
						} catch {
							if (frame.event === "error") throw new GoogleRequestError(classifyGoogleAiUltraError(void 0, frame.data, response.headers));
							throw new LlmError("Google AI Ultra returned a malformed stream event", "TRANSPORT");
						}
						for (const chunk of stream.push(payload, frame.event)) {
							emitted = true;
							yield chunk;
						}
						if (stream.completed) return;
					}
					signal.throwIfAborted();
					throw new LlmError("Google stream ended before interaction.completed", "TRANSPORT");
				} catch (error) {
					signal.throwIfAborted();
					if (!(error instanceof GoogleRequestError)) throw error;
					const { decision } = error;
					this.cooldowns.record(key, decision);
					if (!emitted) {
						if (decision.kind === "unauthorized" && !didRefresh) {
							didRefresh = true;
							session = await withAbortSignal(() => tokens.session(key, true), signal);
							continue;
						}
						let ms;
						if (decision.kind === "rate_limited" && rpmRetries < 2) {
							rpmRetries++;
							ms = (decision.waitSeconds ?? 15) * 1e3 + Math.random() * 2e3;
						} else if (decision.kind === "transient" && transientRetries < 2) ms = 2e3 * 2 ** transientRetries++;
						if (ms !== void 0) {
							watchdog.pause();
							await (this.options.delay ?? ((wait$1, abort) => setTimeout$1(wait$1, void 0, { signal: abort })))(ms, signal);
							continue;
						}
					}
					throw googleAiUltraLlmError(decision);
				}
			}
		} catch (error) {
			if (error instanceof LlmError && !signal.aborted) throw error;
			throw mapFetchFailure("Google AI Ultra", void 0, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}
};

//#endregion
//#region src/tools/x-search.ts
/** Endpoint the search request is posted to. */
const X_SEARCH_URL = "https://api.x.ai/v1/responses";
/** Grok model the search runs on (a catalog model of the grok provider). */
const X_SEARCH_MODEL = "grok-4";
/** xAI caps each handle filter list at ten entries. */
const MAX_HANDLES = 10;
/**
* Validate and assemble the request facts from tool arguments. Throws plain
* Errors for argument problems the schema DSL cannot express (non-empty
* query, handle caps, mutually exclusive filters).
*/
function buildXSearchRequest(args) {
	const query = args.query.trim();
	if (query.length === 0) throw new Error("x_search: query must be a non-empty string");
	const allowed = normalizeHandles(args.allowed_x_handles, "allowed_x_handles");
	const excluded = normalizeHandles(args.excluded_x_handles, "excluded_x_handles");
	if (allowed.length > 0 && excluded.length > 0) throw new Error("x_search: allowed_x_handles and excluded_x_handles cannot be used together");
	const tool = { type: "x_search" };
	if (allowed.length > 0) tool.allowed_x_handles = allowed;
	if (excluded.length > 0) tool.excluded_x_handles = excluded;
	if (args.from_date !== void 0 && args.from_date.trim().length > 0) tool.from_date = args.from_date.trim();
	if (args.to_date !== void 0 && args.to_date.trim().length > 0) tool.to_date = args.to_date.trim();
	if (args.enable_image_understanding === true) tool.enable_image_understanding = true;
	if (args.enable_video_understanding === true) tool.enable_video_understanding = true;
	return {
		query,
		tool
	};
}
/** Strip `@` prefixes, drop blanks, and enforce the provider's handle cap. */
function normalizeHandles(value, field) {
	if (value === void 0) return [];
	const handles = value.map((handle) => handle.trim().replace(/^@+/, "")).filter((handle) => handle.length > 0);
	if (handles.length > MAX_HANDLES) throw new Error(`x_search: ${field} supports at most ${MAX_HANDLES} handles`);
	return handles;
}
function isRecord$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Extract the answer text and citation URLs from a Responses payload: the
* `output_text` shortcut or message output parts for the answer, and both
* top-level `citations` and inline `url_citation` annotations for sources.
*/
function parseXSearchResponse(payload) {
	const body = isRecord$1(payload) ? payload : {};
	let answer = typeof body.output_text === "string" ? body.output_text.trim() : "";
	const citations = [];
	const push = (url) => {
		if (typeof url === "string" && url.length > 0 && !citations.includes(url)) citations.push(url);
	};
	if (Array.isArray(body.citations)) for (const citation of body.citations) push(citation);
	const parts = [];
	if (Array.isArray(body.output)) for (const item of body.output) {
		if (!isRecord$1(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
		for (const part of item.content) {
			if (!isRecord$1(part)) continue;
			if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string" && part.text.trim().length > 0) parts.push(part.text.trim());
			if (Array.isArray(part.annotations)) {
				for (const annotation of part.annotations) if (isRecord$1(annotation) && annotation.type === "url_citation") push(annotation.url);
			}
		}
	}
	if (answer.length === 0) answer = parts.join("\n\n");
	return {
		answer,
		citations
	};
}
/** Bound a call-card title's query. */
function truncate$2(text, max = 60) {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
/**
* Build the `x_search` tool definition.
* @param options - grok session source and fetch implementation.
* @returns the tool to register on `ctx.tools`.
*/
function createXSearchTool(options) {
	return defineTool({
		name: "x_search",
		description: "Search X (Twitter) posts, profiles, and threads using the grok subscription's hosted xAI x_search. Use this for current discussion, reactions, or claims on X rather than general web pages.",
		parameters: {
			query: {
				type: "string",
				required: true,
				description: "What to look up on X."
			},
			allowed_x_handles: {
				type: "array",
				items: { type: "string" },
				description: "X handles to include exclusively (max 10)."
			},
			excluded_x_handles: {
				type: "array",
				items: { type: "string" },
				description: "X handles to exclude (max 10)."
			},
			from_date: {
				type: "string",
				description: "Optional start date in YYYY-MM-DD format."
			},
			to_date: {
				type: "string",
				description: "Optional end date in YYYY-MM-DD format."
			},
			enable_image_understanding: {
				type: "boolean",
				description: "Whether xAI should analyze images attached to matching posts."
			},
			enable_video_understanding: {
				type: "boolean",
				description: "Whether xAI should analyze videos attached to matching posts."
			}
		},
		output: {
			schema: {
				type: "object",
				properties: {
					answer: {
						type: "string",
						required: true
					},
					citations: {
						type: "array",
						items: { type: "string" },
						required: true
					}
				},
				additionalProperties: false
			},
			render: (_args, value) => [{
				type: "text",
				text: value.citations.length > 0 ? `${value.answer}\n\nSources:\n${value.citations.map((citation) => `- ${citation}`).join("\n")}` : value.answer
			}],
			presentationMeta: (_args, value) => ({
				answer: value.answer,
				citations: value.citations
			})
		},
		presentCall: (args) => ({
			card: "generic",
			title: `x_search: ${truncate$2(args.query)}`,
			kind: "search"
		}),
		presentResult: (_args, result) => {
			if (result.isError || !isRecord$1(result.meta)) return void 0;
			return {
				card: "web",
				kind: "search",
				sources: (Array.isArray(result.meta.citations) ? result.meta.citations : []).filter((citation) => typeof citation === "string").map((url) => ({ url })),
				...typeof result.meta.answer === "string" && result.meta.answer.length > 0 ? { answer: result.meta.answer } : {},
				truncated: false
			};
		},
		async execute(args, exec) {
			const request = buildXSearchRequest(args);
			const session = await options.tokens.session();
			const response = await (options.fetchFn ?? proxiedFetch)(X_SEARCH_URL, {
				method: "POST",
				headers: {
					"authorization": `Bearer ${session.accessToken}`,
					"content-type": "application/json",
					"accept": "application/json"
				},
				body: JSON.stringify({
					model: X_SEARCH_MODEL,
					input: [{
						role: "user",
						content: request.query
					}],
					tools: [request.tool],
					store: false
				}),
				signal: exec.signal
			});
			if (!response.ok) throw await httpLlmError(response, "x_search");
			return parseXSearchResponse(await response.json());
		}
	});
}

//#endregion
//#region src/tools/image-generate.ts
/** Endpoint the codex generation request is posted to. */
const IMAGE_GENERATE_URL = "https://chatgpt.com/backend-api/codex/images/generations";
const IMAGE_EDIT_URL = "https://chatgpt.com/backend-api/codex/images/edits";
/** The image model the codex subscription endpoint serves. */
const IMAGE_GENERATE_MODEL = "gpt-image-2";
/** Endpoint the grok generation request is posted to. */
const GROK_IMAGE_GENERATE_URL = "https://api.x.ai/v1/images/generations";
const GROK_IMAGE_EDIT_URL = "https://api.x.ai/v1/images/edits";
/** The image model the grok subscription endpoint serves. */
const GROK_IMAGE_GENERATE_MODEL = "grok-imagine-image-2.0";
/** Resolve references before any upstream request; never silently generate on invalid edits. */
async function resolveReferenceImages(refs, attachments, signal) {
	if (refs === void 0) return void 0;
	if (!Array.isArray(refs) || refs.length < 1 || refs.length > 5) throw new Error("image_generate: referenceImages must contain 1–5 complete image references; omit only for a new image");
	if (attachments === void 0) throw new Error("image_generate: editing requires the DSH attachment service");
	const seen = /* @__PURE__ */ new Set();
	let totalBytes = 0;
	const urls = [];
	for (const ref of refs) {
		signal.throwIfAborted();
		if (ref === null || typeof ref !== "object" || typeof ref.attachmentId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) || ![
			"image/png",
			"image/jpeg",
			"image/webp",
			"image/gif"
		].includes(ref.mediaType) || ![
			ref.bytes,
			ref.width,
			ref.height
		].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("image_generate: invalid referenceImages entry; copy a complete image reference or call read_image for a local file. Do not omit references to retry an edit.");
		if (seen.has(ref.attachmentId)) throw new Error("image_generate: referenceImages contains duplicate images");
		seen.add(ref.attachmentId);
		if (refs.length > attachments.imageLimits.maxImagesPerMessage || ref.bytes > attachments.imageLimits.maxImageBytes || totalBytes + ref.bytes > attachments.imageLimits.maxMessageImageBytes) throw new Error("image_generate: referenceImages exceed DSH image limits");
		const stored = await attachments.readImage(imageRefFromValue(ref), signal);
		totalBytes += stored.data.byteLength;
		if (totalBytes > attachments.imageLimits.maxMessageImageBytes) throw new Error("image_generate: referenceImages exceed DSH image limits");
		urls.push(`data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString("base64")}`);
	}
	return urls;
}
/**
* Assemble the codex request body from tool arguments (hand-checks the
* non-empty prompt the schema DSL cannot express).
*/
function buildImageGenerateBody(args) {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) throw new Error("image_generate: prompt must be a non-empty string");
	return {
		prompt,
		model: IMAGE_GENERATE_MODEL,
		...args.size === void 0 ? {} : { size: args.size },
		...args.quality === void 0 ? {} : { quality: args.quality }
	};
}
/** The codex `size` values mapped onto grok aspect ratios. */
const GROK_ASPECT_RATIOS = {
	"1024x1024": "1:1",
	"1024x1536": "2:3",
	"1536x1024": "3:2",
	"auto": "auto"
};
/**
* Assemble the grok request body from the same tool arguments: `size` maps
* onto the nearest `aspect_ratio`, and `quality` folds into grok's low/medium
* pair (`high` → `medium`, `auto` → provider default).
*/
function buildGrokImageGenerateBody(args) {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) throw new Error("image_generate: prompt must be a non-empty string");
	const quality = args.quality === "low" ? "low" : args.quality === "medium" || args.quality === "high" ? "medium" : void 0;
	return {
		prompt,
		model: GROK_IMAGE_GENERATE_MODEL,
		response_format: "b64_json",
		...args.size === void 0 ? {} : { aspect_ratio: GROK_ASPECT_RATIOS[args.size] },
		...quality === void 0 ? {} : { quality }
	};
}
/**
* Parse the generations response into decodable images. Throws when the
* payload carries no usable `b64_json` entries.
*/
function parseImageGenerateResponse(payload) {
	const body = typeof payload === "object" && payload !== null ? payload : {};
	const entries = Array.isArray(body.data) ? body.data : [];
	const images$1 = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const record$1 = entry;
		if (typeof record$1.b64_json !== "string" || record$1.b64_json.length === 0) continue;
		images$1.push({
			data: Buffer.from(record$1.b64_json, "base64"),
			...typeof record$1.revised_prompt === "string" && record$1.revised_prompt.length > 0 ? { revisedPrompt: record$1.revised_prompt } : {}
		});
	}
	if (images$1.length === 0) throw new Error("image_generate: the response carried no image data");
	return images$1;
}
/** Directory the generated image files are written to. */
function imagesDirectory() {
	return dshHomePath("plugins", "subscriptions", "images");
}
/**
* Sniff a generated image's media type from its magic bytes (codex serves
* PNG; grok's format is undocumented, so trust the bytes). Unrecognized data
* defaults to PNG, matching the historical behavior.
*/
function sniffImageMediaType(data) {
	if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
	if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	return "image/png";
}
/** File extension for one sniffed media type. */
const MEDIA_TYPE_EXTENSIONS = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp"
};
/** Timestamped, collision-safe file name for one generated image. */
function imageFileName(index, mediaType) {
	return `image-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}-${index}.${MEDIA_TYPE_EXTENSIONS[mediaType]}`;
}
/** Bound a call-card title's prompt. */
function truncate$1(text, max = 60) {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
/**
* Non-throwing image-capability check for the calling route (read_image's
* gate, softened: a generated image that cannot enter history degrades to the
* text-only result instead of failing the call). Resolves the session's
* latest routed provider/model and answers whether the exact route declares
* image input; any resolution failure means "no".
*/
async function routeDeclaresImageInput(resolveLlm, exec) {
	const llm$1 = resolveLlm?.();
	const routed = exec.agent?.session.requestHeader()?.config;
	const provider = routed?.provider ?? exec.agent?.options.provider;
	const model = routed?.model ?? exec.agent?.options.model;
	if (llm$1 === void 0 || provider === void 0 || model === void 0) return false;
	try {
		return (await llm$1.resolveModelInfo(provider, model, exec.signal)).inputModalities?.includes("image") === true;
	} catch {
		return false;
	}
}
/** Re-brand one canonical image entry into the attachment reference an ImageBlock carries. */
function imageRefFromValue(image) {
	return {
		attachmentId: AttachmentId(image.attachmentId),
		mediaType: image.mediaType,
		bytes: image.bytes,
		width: image.width,
		height: image.height,
		...image.name === void 0 ? {} : { name: image.name },
		...image.originalDimensions === void 0 ? {} : { originalDimensions: image.originalDimensions }
	};
}
/** Project the canonical value into the model-facing text + image blocks. */
function imageGenerateContent(value) {
	return [imageGenerateText(value), ...(value.images ?? []).map((image) => ({
		type: "image",
		attachment: imageRefFromValue(image)
	}))];
}
/** The text summary of one generation, shared by the model content and the UI card. */
function imageGenerateText(value) {
	return {
		type: "text",
		text: `Saved ${value.paths.length} image(s):\n${value.paths.map((path) => `- ${path}`).join("\n")}` + (value.images?.length ? `\n\nImage references (for image_generate.referenceImages): ${JSON.stringify(value.images)}` : "") + (value.revisedPrompt === void 0 ? "" : `\n\nRevised prompt: ${value.revisedPrompt}`)
	};
}
/**
* Build the `image_generate` tool definition.
* @param options - codex session source, fetch implementation, and image directory.
* @returns the tool to register on `ctx.tools`.
*/
function createImageGenerateTool(options) {
	const imagePool = options.imagePool ?? new ImageAccountPool();
	return defineTool({
		name: "image_generate",
		description: "Generate an image with the ChatGPT subscription (gpt-image-2) or the Grok subscription (grok-imagine-image-2.0) and save it as an image file. The `provider` parameter picks the preferred provider (default gpt); when the preferred one is logged out the other serves as fallback. Within the selected provider, image requests use available subscription accounts; quota or authentication rejection can switch accounts without changing providers. Returns the saved file paths; on image-capable models the image itself is attached. To edit or use existing images as references, pass referenceImages copied from the image reference text or structured tool results (read_image.image or image_generate.images). Select only the images the user intends, in prompt order. For local files, call read_image first. Omit referenceImages only for a new image. If an edit reference fails, fix it and retry; never omit it to substitute text-to-image generation.",
		parameters: {
			referenceImages: {
				type: "array",
				description: "Optional 1–5 ordered complete DSH image references to edit or use as source images. Not file paths or URLs. Omit only for new images.",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						attachmentId: {
							type: "string",
							required: true
						},
						mediaType: {
							type: "string",
							enum: [
								"image/png",
								"image/jpeg",
								"image/webp",
								"image/gif"
							],
							required: true
						},
						bytes: {
							type: "integer",
							required: true
						},
						width: {
							type: "integer",
							required: true
						},
						height: {
							type: "integer",
							required: true
						},
						name: { type: "string" },
						originalDimensions: {
							type: "object",
							additionalProperties: false,
							properties: {
								width: {
									type: "integer",
									required: true
								},
								height: {
									type: "integer",
									required: true
								}
							}
						}
					}
				}
			},
			prompt: {
				type: "string",
				required: true,
				description: "What the image should show."
			},
			size: {
				type: "string",
				enum: [
					"1024x1024",
					"1024x1536",
					"1536x1024",
					"auto"
				],
				description: "Image dimensions; omit for the provider default."
			},
			quality: {
				type: "string",
				enum: [
					"low",
					"medium",
					"high",
					"auto"
				],
				description: "Rendering quality; omit for the provider default."
			},
			provider: {
				type: "string",
				enum: ["gpt", "grok"],
				description: "Preferred provider (default gpt); the other one serves as fallback when the preferred is logged out."
			}
		},
		output: {
			schema: {
				type: "object",
				properties: {
					paths: {
						type: "array",
						items: { type: "string" },
						required: true
					},
					images: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								attachmentId: {
									type: "string",
									required: true
								},
								mediaType: {
									type: "string",
									enum: [
										"image/png",
										"image/jpeg",
										"image/webp",
										"image/gif"
									],
									required: true
								},
								bytes: {
									type: "integer",
									required: true
								},
								width: {
									type: "integer",
									required: true
								},
								height: {
									type: "integer",
									required: true
								},
								name: { type: "string" }
							}
						}
					},
					revisedPrompt: { type: "string" }
				},
				additionalProperties: false
			},
			render: (_args, value) => imageGenerateContent(value)
		},
		presentCall: (args) => ({
			card: "generic",
			title: `image_generate${args.referenceImages === void 0 ? "" : ` (edit, ${args.referenceImages.length} images)`}: ${truncate$1(args.prompt)}`
		}),
		presentResult: (_args, result) => ({
			card: "generic",
			content: result.content.filter((block) => block.type === "text")
		}),
		async execute(args, exec) {
			const fetchFn = options.fetchFn ?? proxiedFetch;
			buildImageGenerateBody(args);
			const references = await resolveReferenceImages(args.referenceImages, options.resolveAttachments?.(), exec.signal);
			const preferGrok = args.provider === "grok";
			const createdAt = exec.agent?.session.header?.createdAt;
			const codexEnabled = options.providerEnabled?.("codex", createdAt) !== false;
			const grokEnabled = options.providerEnabled?.("grok", createdAt) !== false;
			const codexReady = codexEnabled && options.codexTokens !== void 0 && (await options.codexTokens.list()).length > 0;
			const grokReady = grokEnabled && options.grokTokens !== void 0 && (await options.grokTokens.list()).length > 0;
			const useGrok = preferGrok ? grokReady : grokReady && !codexReady;
			const useCodex = !useGrok && codexReady;
			let response;
			if (useCodex && options.codexTokens !== void 0) response = await imagePool.request({
				provider: "codex",
				tokens: options.codexTokens,
				signal: exec.signal,
				owner: exec.agent?.session,
				rateLimitReset: codexRateLimitReset,
				send: (session) => fetchFn(references === void 0 ? IMAGE_GENERATE_URL : IMAGE_EDIT_URL, {
					method: "POST",
					headers: {
						"authorization": `Bearer ${session.accessToken}`,
						"chatgpt-account-id": session.accountId,
						"originator": "codex_cli_rs",
						"content-type": "application/json",
						"accept": "application/json"
					},
					body: JSON.stringify({
						...buildImageGenerateBody(args),
						...references === void 0 ? {} : { images: references.map((image_url) => ({ image_url })) }
					}),
					signal: exec.signal
				})
			});
			else if (useGrok && options.grokTokens !== void 0) response = await imagePool.request({
				provider: "grok",
				tokens: options.grokTokens,
				signal: exec.signal,
				owner: exec.agent?.session,
				rateLimitReset: grokRateLimitReset,
				send: (session) => fetchFn(references === void 0 ? GROK_IMAGE_GENERATE_URL : GROK_IMAGE_EDIT_URL, {
					method: "POST",
					headers: {
						"authorization": `Bearer ${session.accessToken}`,
						"content-type": "application/json",
						"accept": "application/json"
					},
					body: JSON.stringify({
						...buildGrokImageGenerateBody(args),
						...references === void 0 ? {} : references.length === 1 ? { image: {
							type: "image_url",
							url: references[0]
						} } : { images: references.map((url) => ({
							type: "image_url",
							url
						})) }
					}),
					signal: exec.signal
				})
			});
			else {
				if (!codexEnabled && !grokEnabled) throw new Error("image_generate: disabled for this session");
				const codex = codexEnabled ? options.codexTokens : void 0;
				const grok = grokEnabled ? options.grokTokens : void 0;
				const manager = preferGrok ? grok ?? codex : codex ?? grok;
				if (manager === void 0) throw new Error("image_generate: no image provider is configured");
				await manager.session();
				throw new Error("image_generate: no image provider is logged in");
			}
			const images$1 = parseImageGenerateResponse(await response.json());
			const directory = options.imagesDir ?? imagesDirectory();
			await mkdir(directory, { recursive: true });
			const paths = [];
			const mediaTypes = [];
			for (const [index, image] of images$1.entries()) {
				const mediaType = sniffImageMediaType(image.data);
				const path = join(directory, imageFileName(index, mediaType));
				await writeFile(path, image.data);
				paths.push(path);
				mediaTypes.push(mediaType);
			}
			const attachments = options.resolveAttachments?.();
			const imageCapable = attachments !== void 0 && await routeDeclaresImageInput(options.resolveLlm, exec);
			const refs = [];
			if (attachments !== void 0 && imageCapable) for (const [index, image] of images$1.entries()) {
				const ref = await attachments.saveImage({
					data: image.data,
					mediaType: mediaTypes[index],
					name: basename(paths[index])
				});
				refs.push({
					attachmentId: ref.attachmentId,
					mediaType: ref.mediaType,
					bytes: ref.bytes,
					width: ref.width,
					height: ref.height,
					...ref.name === void 0 ? {} : { name: ref.name }
				});
			}
			const revisedPrompt = images$1.find((image) => image.revisedPrompt !== void 0)?.revisedPrompt;
			return {
				paths,
				...refs.length > 0 ? { images: refs } : {},
				...revisedPrompt === void 0 ? {} : { revisedPrompt }
			};
		}
	});
}

//#endregion
//#region src/tools/video-generate.ts
/** Endpoint the generation request is posted to. */
const VIDEO_GENERATE_URL = "https://api.x.ai/v1/videos/generations";
/** The video model the grok subscription endpoint serves. */
const VIDEO_GENERATE_MODEL = "grok-imagine-video-1.5";
/** Polling endpoint for one generation request. */
function videoStatusUrl(requestId) {
	return `https://api.x.ai/v1/videos/${encodeURIComponent(requestId)}`;
}
/** Default delay between two status polls. */
const DEFAULT_POLL_INTERVAL_MS = 3e3;
/** Default overall deadline for one generation (submit → done). */
const DEFAULT_MAX_WAIT_MS = 10 * 6e4;
/** xAI's supported clip length range in seconds. */
const DURATION_RANGE = {
	min: 1,
	max: 15
};
/**
* Assemble the request body from tool arguments (hand-checks the non-empty
* prompt and the duration range the schema DSL cannot express).
*/
function buildVideoGenerateBody(args) {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) throw new Error("video_generate: prompt must be a non-empty string");
	if (args.duration !== void 0 && (!Number.isInteger(args.duration) || args.duration < DURATION_RANGE.min || args.duration > DURATION_RANGE.max)) throw new Error(`video_generate: duration must be an integer between ${String(DURATION_RANGE.min)} and ${String(DURATION_RANGE.max)} seconds`);
	const imageUrl = args.image_url?.trim();
	return {
		prompt,
		model: VIDEO_GENERATE_MODEL,
		...args.duration === void 0 ? {} : { duration: args.duration },
		...args.aspect_ratio === void 0 ? {} : { aspect_ratio: args.aspect_ratio },
		...args.resolution === void 0 ? {} : { resolution: args.resolution },
		...imageUrl === void 0 || imageUrl.length === 0 ? {} : { image: { url: imageUrl } }
	};
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Extract the request id from the submit response. Throws when the payload
* carries none.
*/
function parseVideoStartResponse(payload) {
	const body = isRecord(payload) ? payload : {};
	if (typeof body.request_id !== "string" || body.request_id.length === 0) throw new Error("video_generate: the response carried no request_id");
	return body.request_id;
}
/**
* Decode one poll response. A `done` payload without a video URL and an
* unrecognized status both throw (the poll loop cannot make progress on
* either).
*/
function parseVideoStatusResponse(payload) {
	const body = isRecord(payload) ? payload : {};
	switch (body.status) {
		case "pending": return { status: "pending" };
		case "done": {
			const video = isRecord(body.video) ? body.video : {};
			if (typeof video.url !== "string" || video.url.length === 0) throw new Error("video_generate: the completed response carried no video URL");
			return {
				status: "done",
				url: video.url,
				...typeof video.duration === "number" ? { duration: video.duration } : {}
			};
		}
		case "failed":
		case "expired": {
			const error = isRecord(body.error) ? body.error : {};
			const detail = typeof error.message === "string" && error.message.length > 0 ? error.message : typeof body.error === "string" && body.error.length > 0 ? body.error : void 0;
			return {
				status: body.status,
				...detail === void 0 ? {} : { detail }
			};
		}
		default: throw new Error(`video_generate: unexpected status ${JSON.stringify(body.status)}`);
	}
}
/** Directory the downloaded MP4 files are written to. */
function videosDirectory() {
	return dshHomePath("plugins", "subscriptions", "videos");
}
/** Timestamped, collision-safe file name for one generated video. */
function videoFileName() {
	return `video-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}.mp4`;
}
/** Bound a call-card title's prompt. */
function truncate(text, max = 60) {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
/** Abort-aware sleep between two polls. */
function sleep(ms, signal) {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("video_generate: aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
/**
* Build the `video_generate` tool definition.
* @param options - grok session source, fetch implementation, and video directory.
* @returns the tool to register on `ctx.tools`.
*/
function createVideoGenerateTool(options) {
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
	return defineTool({
		name: "video_generate",
		description: `Generate a short video (1-15 seconds) with the grok subscription (${VIDEO_GENERATE_MODEL}) and save it as an MP4 file. Generation is asynchronous and may take a minute or more; the tool waits for completion and returns the saved file path. Optionally animate a still image by passing image_url (image-to-video).`,
		parameters: {
			prompt: {
				type: "string",
				required: true,
				description: "What the video should show."
			},
			duration: {
				type: "integer",
				description: "Clip length in seconds (1-15); omit for the provider default."
			},
			aspect_ratio: {
				type: "string",
				enum: [
					"16:9",
					"9:16",
					"1:1",
					"4:3",
					"3:4",
					"3:2",
					"2:3"
				],
				description: "Output aspect ratio; omit for the provider default (16:9)."
			},
			resolution: {
				type: "string",
				enum: [
					"480p",
					"720p",
					"1080p"
				],
				description: "Output resolution; omit for the provider default (480p). Higher is slower."
			},
			image_url: {
				type: "string",
				description: "Optional public URL or base64 data URL of a JPEG/PNG/WebP image to animate (image-to-video); the image becomes the starting frame."
			}
		},
		output: {
			schema: {
				type: "object",
				properties: {
					path: {
						type: "string",
						required: true
					},
					url: {
						type: "string",
						required: true
					},
					duration: { type: "number" }
				},
				additionalProperties: false
			},
			render: (_args, value) => [{
				type: "text",
				text: `Saved video to ${value.path}` + (value.duration === void 0 ? "" : ` (${String(value.duration)}s)`) + `\nTemporary provider URL (expires soon): ${value.url}`
			}],
			presentationMeta: (_args, value) => ({
				fileName: basename(value.path),
				...value.duration === void 0 ? {} : { duration: value.duration }
			})
		},
		presentCall: (args) => ({
			card: "generic",
			title: `video_generate: ${truncate(args.prompt)}`
		}),
		async execute(args, exec) {
			const body = buildVideoGenerateBody(args);
			const session = await options.tokens.session();
			const fetchFn = options.fetchFn ?? proxiedFetch;
			const headers = {
				"authorization": `Bearer ${session.accessToken}`,
				"accept": "application/json"
			};
			const submit = await fetchFn(VIDEO_GENERATE_URL, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json"
				},
				body: JSON.stringify(body),
				signal: exec.signal
			});
			if (!submit.ok) throw await httpLlmError(submit, "video_generate");
			const requestId = parseVideoStartResponse(await submit.json());
			const deadline = Date.now() + maxWaitMs;
			let done;
			for (;;) {
				await sleep(pollIntervalMs, exec.signal);
				const poll = await fetchFn(videoStatusUrl(requestId), {
					method: "GET",
					headers,
					signal: exec.signal
				});
				if (!poll.ok) throw await httpLlmError(poll, "video_generate");
				const status = parseVideoStatusResponse(await poll.json());
				if (status.status === "done") {
					done = status;
					break;
				}
				if (status.status === "failed" || status.status === "expired") throw new Error(`video_generate: generation ${status.status} (request ${requestId})` + (status.detail === void 0 ? "" : `: ${status.detail}`));
				if (Date.now() >= deadline) throw new Error(`video_generate: timed out after ${String(maxWaitMs)}ms waiting for request ${requestId}`);
			}
			const download = await fetchFn(done.url, {
				method: "GET",
				signal: exec.signal
			});
			if (!download.ok) throw await httpLlmError(download, "video_generate download");
			const data = Buffer.from(await download.arrayBuffer());
			const directory = options.videosDir ?? videosDirectory();
			await mkdir(directory, { recursive: true });
			const path = join(directory, videoFileName());
			await writeFile(path, data);
			return {
				path,
				url: done.url,
				...done.duration === void 0 ? {} : { duration: done.duration }
			};
		}
	});
}

//#endregion
//#region src/provider-settings.ts
const PROVIDER_TOOLS = {
	codex: ["image_generate", "web_search"],
	claude: [],
	grok: [
		"image_generate",
		"video_generate",
		"x_search"
	],
	copilot: [],
	antigravity: [],
	"google-ai-ultra": []
};
/** Mirrors `PromptCacheTtl` in translate/anthropic.ts; kept here so the client bundle needs no translate import. */
const PROMPT_CACHE_TTLS = ["5m", "1h"];
function validatePreferences(provider, input) {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("settings must be an object");
	const raw = input;
	const result = {};
	const nameOf = (value) => {
		if (typeof value !== "string" || value.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error("display name must be a single line of at most 80 characters");
		return value.trim();
	};
	if (raw.displayName !== void 0) {
		const name$1 = nameOf(raw.displayName);
		if (name$1) result.displayName = name$1;
	}
	if (raw.modelDisplayNames !== void 0) {
		if (!raw.modelDisplayNames || typeof raw.modelDisplayNames !== "object" || Array.isArray(raw.modelDisplayNames)) throw new Error("modelDisplayNames must be a model-to-name map");
		const names = Object.create(null);
		for (const [id, value] of Object.entries(raw.modelDisplayNames)) {
			if (!id.trim()) throw new Error("model display name requires a model id");
			const name$1 = nameOf(value);
			if (name$1) names[id] = name$1;
		}
		if (Object.keys(names).length) result.modelDisplayNames = names;
	}
	if (raw.accounts !== void 0) {
		if (!raw.accounts || typeof raw.accounts !== "object" || Array.isArray(raw.accounts)) throw new Error("accounts must be an account-to-preferences map");
		result.accounts = Object.create(null);
		for (const [key, value] of Object.entries(raw.accounts)) {
			if (!key.trim() || !value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid account preferences");
			const account = value;
			const parsed = {};
			if (account.alias !== void 0) {
				if (typeof account.alias !== "string") throw new Error("account alias must be a string");
				parsed.alias = account.alias.trim();
			}
			for (const field of ["poolEnabled", "independentEntry"]) if (account[field] !== void 0) {
				if (typeof account[field] !== "boolean") throw new Error(`${field} must be a boolean`);
				parsed[field] = account[field];
			}
			if (account.poolModels !== void 0) {
				if (!Array.isArray(account.poolModels) || account.poolModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("poolModels must be an array of model ids");
				parsed.poolModels = [...new Set(account.poolModels)];
			}
			result.accounts[key] = parsed;
		}
	}
	if (raw.visibleModels !== void 0) {
		if (!Array.isArray(raw.visibleModels) || raw.visibleModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("visibleModels must be an array of model ids");
		result.visibleModels = [...new Set(raw.visibleModels)];
	}
	for (const field of ["contextWindow", "defaultMaxTokens"]) {
		const value = raw[field];
		if (value === void 0) continue;
		if (provider !== "codex") throw new Error(`${field} is currently supported only for Codex`);
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} must be a positive safe integer`);
		result[field] = value;
	}
	if (raw.contextWindows !== void 0) {
		if (provider !== "codex" && provider !== "grok") throw new Error("context window overrides are currently supported only for Codex and Grok");
		if (!raw.contextWindows || typeof raw.contextWindows !== "object" || Array.isArray(raw.contextWindows)) throw new Error("contextWindows must be a model-to-token map");
		result.contextWindows = Object.create(null);
		for (const [model, value] of Object.entries(raw.contextWindows)) {
			if (!model.trim() || typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error("context windows must be positive safe integers");
			result.contextWindows[model] = value;
		}
	}
	if (raw.promptCacheTtl !== void 0) {
		if (provider !== "claude") throw new Error("promptCacheTtl is currently supported only for Claude");
		if (!PROMPT_CACHE_TTLS.includes(raw.promptCacheTtl)) throw new Error(`promptCacheTtl must be one of ${PROMPT_CACHE_TTLS.join(", ")}`);
		result.promptCacheTtl = raw.promptCacheTtl;
	}
	if (raw.quotaStrategy !== void 0) {
		if (!isQuotaStrategy(raw.quotaStrategy)) throw new Error("quotaStrategy must be one of wait, same-plan, manual, auto");
		result.quotaStrategy = raw.quotaStrategy;
	}
	for (const key of ["oauthClientId", "oauthClientSecret"]) {
		const value = raw[key];
		if (value === void 0) continue;
		if (provider !== "google-ai-ultra" || typeof value !== "string") throw new Error("Invalid Google AI Ultra OAuth settings");
		if (value.trim()) result[key] = value.trim();
	}
	if (raw.subagentSpeeds !== void 0) {
		if (provider !== "codex") throw new Error("subagent speeds are currently supported only for Codex");
		if (!raw.subagentSpeeds || typeof raw.subagentSpeeds !== "object" || Array.isArray(raw.subagentSpeeds)) throw new Error("subagent speeds must be a model-to-speed map");
		result.subagentSpeeds = Object.create(null);
		for (const [model, tier] of Object.entries(raw.subagentSpeeds)) {
			if (!model.trim() || tier !== "standard" && tier !== "fast") throw new Error("subagent speeds require a model id and either \"standard\" or \"fast\"");
			result.subagentSpeeds[model] = tier;
		}
	}
	if (raw.tools !== void 0) {
		if (!raw.tools || typeof raw.tools !== "object" || Array.isArray(raw.tools)) throw new Error("tools must be an object");
		result.tools = {};
		for (const [tool, enabled] of Object.entries(raw.tools)) {
			if (!PROVIDER_TOOLS[provider].includes(tool) || typeof enabled !== "boolean") throw new Error(`unsupported tool setting: ${provider}/${tool}`);
			result.tools[tool] = enabled;
		}
	}
	return result;
}
function isQuotaStrategy(value) {
	return ["wait", "same-plan", "manual", "auto"].includes(value);
}
/** Durable user preferences, independent of expiring discovery caches. */
var ProviderSettingsStore = class {
	current = {
		providers: {},
		toolHistory: []
	};
	writes = Promise.resolve();
	path;
	constructor(path = dshHomePath("plugins", "subscriptions", "provider-settings.json")) {
		this.path = path;
		try {
			const raw = parseJsonText(readFileSync(path, "utf8"));
			if (!raw.providers || !Array.isArray(raw.toolHistory)) throw new Error("invalid settings document");
			if (isQuotaStrategy(raw.quotaStrategy)) this.current.quotaStrategy = raw.quotaStrategy;
			for (const provider of PROVIDER_IDS) if (Object.hasOwn(raw.providers, provider)) this.current.providers[provider] = validatePreferences(provider, raw.providers[provider]);
			this.current.toolHistory = raw.toolHistory.map((revision) => {
				if (!PROVIDER_IDS.includes(revision.provider) || !Number.isSafeInteger(revision.at) || revision.at < 0) throw new Error("invalid tool history");
				const tools = validatePreferences(revision.provider, { tools: revision.tools }).tools ?? {};
				return {
					at: revision.at,
					provider: revision.provider,
					tools
				};
			}).sort((a, b) => a.at - b.at);
		} catch (error) {
			if (error.code !== "ENOENT") throw new Error(`Cannot read provider settings at ${path}`, { cause: error });
		}
	}
	get(provider) {
		return structuredClone(this.current.providers[provider] ?? {});
	}
	visible(provider, model) {
		const selected = this.current.providers[provider]?.visibleModels;
		return selected === void 0 || selected.includes(model) || provider === "antigravity" && antigravityModelId(model) === model && selected.some((id) => antigravityModelId(id) === model);
	}
	modelName(provider, model, fallback) {
		const names = this.current.providers[provider]?.modelDisplayNames;
		return names && Object.hasOwn(names, model) ? names[model] : fallback;
	}
	contextWindow(provider, model) {
		const windows = this.current.providers[provider]?.contextWindows;
		return windows && Object.hasOwn(windows, model) ? windows[model] : void 0;
	}
	/** Read on every request so saved changes apply to the next subagent request. */
	subagentSpeed(model) {
		const speeds = this.current.providers.codex?.subagentSpeeds;
		return speeds && Object.hasOwn(speeds, model) ? speeds[model] : "standard";
	}
	/** The Settings-page Claude cache TTL; undefined follows the plugin config. Read per request, so no clone. */
	promptCacheTtl() {
		return this.current.providers.claude?.promptCacheTtl;
	}
	/** Creation-time policy survives restarts and never changes an existing session. */
	toolEnabled(provider, tool, createdAt = Date.now()) {
		let enabled = true;
		for (const revision of this.current.toolHistory) {
			if (revision.at > createdAt) break;
			if (revision.provider === provider) enabled = revision.tools[tool] !== false;
		}
		return enabled;
	}
	async persist(next) {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 384 });
			await rename(temporary, this.path);
		} finally {
			await rm(temporary, { force: true });
		}
		this.current = next;
	}
	getQuotaStrategy(fallback = "wait", provider = void 0) {
		if (provider !== void 0) return this.current.providers[provider]?.quotaStrategy ?? this.current.quotaStrategy ?? fallback;
		return this.current.quotaStrategy ?? fallback;
	}
	setQuotaStrategy(strategy) {
		if (!isQuotaStrategy(strategy)) throw new Error("Invalid quota strategy");
		const run = this.writes.then(() => this.persist({ ...this.current, quotaStrategy: strategy }));
		this.writes = run.catch(() => void 0);
		return run;
	}
	setGoogleOAuth(input) {
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const current$2 = next.providers["google-ai-ultra"] ?? {};
			const clientId = input.clientId?.trim();
			const clientSecret = input.clientSecret?.trim();
			if (input.clear || clientId === "" && !clientSecret) {
				delete current$2.oauthClientId;
				delete current$2.oauthClientSecret;
			} else {
				const secret = clientSecret || (clientId === current$2.oauthClientId ? current$2.oauthClientSecret : void 0);
				if (!clientId) throw new Error("Google AI Ultra OAuth settings are missing OAuth Client ID");
				if (!secret) throw new Error("Google AI Ultra OAuth settings are missing OAuth Client Secret");
				current$2.oauthClientId = clientId;
				current$2.oauthClientSecret = secret;
			}
			next.providers["google-ai-ultra"] = current$2;
			await this.persist(next);
		});
		this.writes = run.catch(() => void 0);
		return run;
	}
	set(provider, input) {
		const preferences = validatePreferences(provider, input);
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const before = next.providers[provider]?.tools ?? {};
			if (provider === "google-ai-ultra") {
				const { oauthClientId, oauthClientSecret } = next.providers[provider] ?? {};
				delete preferences.oauthClientId;
				delete preferences.oauthClientSecret;
				if (oauthClientId !== void 0) preferences.oauthClientId = oauthClientId;
				if (oauthClientSecret !== void 0) preferences.oauthClientSecret = oauthClientSecret;
			}
			next.providers[provider] = preferences;
			if (PROVIDER_TOOLS[provider].some((tool) => before[tool] !== false !== (preferences.tools?.[tool] !== false))) next.toolHistory.push({
				at: Date.now(),
				provider,
				tools: preferences.tools ?? {}
			});
			await this.persist(next);
		});
		this.writes = run.catch(() => void 0);
		return run;
	}
};

//#endregion
//#region src/model-speeds.ts
/** Per-model composer preferences; publish changes only after the atomic save. */
var ModelSpeeds = class {
	current = /* @__PURE__ */ new Map();
	writes = Promise.resolve();
	constructor(path = dshHomePath("plugins", "subscriptions", "model-speeds.json")) {
		this.path = path;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected model-to-speed map");
			for (const [model, tier] of Object.entries(raw)) {
				if (!model.trim() || tier !== "standard" && tier !== "fast") throw new Error("invalid model speed");
				this.current.set(model, tier);
			}
		} catch (error) {
			if (error.code !== "ENOENT") throw new Error(`Cannot read model speeds at ${path}`, { cause: error });
		}
	}
	get(model) {
		return this.current.get(model);
	}
	set(model, tier) {
		const run = this.writes.then(async () => {
			const next = new Map(this.current).set(model, tier);
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
			try {
				await writeFile(temporary, JSON.stringify(Object.fromEntries(next), null, 2), { mode: 384 });
				await rename(temporary, this.path);
			} finally {
				await rm(temporary, { force: true });
			}
			this.current = next;
		});
		this.writes = run.catch(() => void 0);
		return run;
	}
};

//#endregion
//#region src/index.ts
const name = "dsh-plugin-subscriptions";
const inject = ["llm"];
/** Default maximum provider idle time while one stream read is outstanding. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 3e5;
/** Bound on one pool quota poll — member selection must not hang on a usage endpoint. */
const POOL_USAGE_TIMEOUT_MS = DISCOVERY_TIMEOUT_MS;
const providerIdSchema = z.union([
	"antigravity",
	"codex",
	"claude",
	"grok",
	"copilot",
	"google-ai-ultra"
]);
const modelEntrySchema = z.object({
	id: z.string().required(),
	name: z.string(),
	contextWindow: z.number().step(1).min(1),
	maxTokens: z.number().step(1).min(1),
	inputModalities: z.union([z.array(z.union(["text", "image"])).min(1)]),
	wire: z.union(["chat-completions", "responses"])
});
const poolMemberSchema = z.object({
	provider: providerIdSchema.required(),
	account: z.string(),
	model: z.string().required()
});
const Config = z.object({
	providers: z.array(providerIdSchema).default([
		"codex",
		"claude",
		"grok",
		"copilot",
		"antigravity",
		"google-ai-ultra"
	]),
	codexClientVersion: z.string(),
	streamIdleTimeoutMs: z.number().min(1).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	claudePromptCacheTtl: z.union(["5m", "1h"]).default(DEFAULT_PROMPT_CACHE_TTL),
	claudeDeferTools: z.array(z.string()).default([]),
	rateLimit: z.object({
		strategy: z.union([
			z.const("wait").i18n({ zh: "固定默认账号 · 等待恢复", en: "Pin default account · wait on limit" }),
			z.const("same-plan").i18n({ zh: "仅同套餐账号自动切换", en: "Auto-switch within same plan" }),
			z.const("manual").i18n({ zh: "固定默认账号 · 耗尽停止", en: "Pin default account · stop on limit" }),
			z.const("auto").i18n({ zh: "池内全部自动切换（可能消耗 Pro）", en: "Auto-switch all pooled accounts (may use Pro)" })
		]).default("wait").i18n({
			zh: "默认账号池路由策略（各服务商可在订阅管理中单独覆盖）：wait 固定默认账号并等待恢复；same-plan 仅在同套餐已入池账号间自动切换；manual 固定默认账号，耗尽即停止；auto 在已入池账号间自动切换，Codex 按 Plus → Pro Lite → Pro → 其他套餐的顺序使用套餐额度。",
			en: "Default pool routing policy (overridable per provider): wait pins the default account and waits on limits; same-plan auto-switches within the same plan; manual stops on limits until you switch manually; auto switches across pooled accounts, using included Codex quota in this order: Plus → Pro Lite → Pro → other plans."
		}),
		wait: z.boolean().default(true),
		maxWaitMs: z.number().min(1).default(DEFAULT_RATE_LIMIT_MAX_WAIT_MS)
	}),
	models: z.object({
		codex: z.array(modelEntrySchema),
		claude: z.array(modelEntrySchema),
		grok: z.array(modelEntrySchema),
		copilot: z.array(modelEntrySchema),
		antigravity: z.array(modelEntrySchema),
		"google-ai-ultra": z.union([z.array(modelEntrySchema)])
	}),
	antigravity: z.object({
		clientId: z.string(),
		clientSecret: z.string().role("secret"),
		baseURL: z.string(),
		userAgent: z.string(),
		onboard: z.boolean().default(true)
	}),
	googleAiUltra: z.object({
		clientId: z.string(),
		clientSecret: z.string().role("secret"),
		baseURL: z.string()
	}),
	pool: z.object({
		enabled: z.boolean().default(true),
		strategy: z.union([
			"priority",
			"quota_aware",
			"quota_normalized"
		]).default("quota_aware"),
		switchMargin: z.number().min(1).default(2),
		autoAccounts: z.boolean().default(true),
		autoFamilies: z.boolean(),
		families: z.dict(z.array(poolMemberSchema)),
		tiers: z.dict(z.array(poolMemberSchema))
	})
});
/** Built-in catalogs used when the config does not override a provider's models. */
const DEFAULT_MODELS = {
	codex: [
		{
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex"
		},
		{
			id: "gpt-5.1-codex-mini",
			name: "GPT-5.1 Codex Mini"
		},
		{
			id: "gpt-5.1",
			name: "GPT-5.1"
		}
	],
	claude: [
		{
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			maxTokens: 128e3,
			contextWindow: 1e6
		},
		{
			id: "claude-opus-5",
			name: "Claude Opus 5",
			maxTokens: 128e3,
			contextWindow: 1e6
		},
		{
			id: "claude-sonnet-5",
			name: "Claude Sonnet 5",
			maxTokens: 128e3,
			contextWindow: 1e6
		},
		{
			id: "claude-fable-5",
			name: "Claude Fable 5",
			maxTokens: 128e3,
			contextWindow: 1e6
		},
		{
			id: "claude-haiku-4-5-20251001",
			name: "Claude Haiku 4.5",
			maxTokens: 64e3
		}
	],
	grok: [
		{
			id: "grok-4",
			name: "Grok 4"
		},
		{
			id: "grok-4-fast-reasoning",
			name: "Grok 4 Fast Reasoning"
		},
		{
			id: "grok-code-fast-1",
			name: "Grok Code Fast 1"
		}
	],
	copilot: [
		{
			id: "gpt-4.1",
			name: "GPT-4.1",
			inputModalities: ["text", "image"]
		},
		{
			id: "gpt-4o",
			name: "GPT-4o",
			inputModalities: ["text", "image"]
		},
		{
			id: "claude-sonnet-4.5",
			name: "Claude Sonnet 4.5",
			inputModalities: ["text", "image"]
		},
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			inputModalities: ["text", "image"]
		}
	],
	antigravity: [
		{ id: "gemini-3-flash", name: "Gemini 3 Flash", inputModalities: ["text", "image"] },
		{ id: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro High", inputModalities: ["text", "image"] }
	],
	"google-ai-ultra": GOOGLE_AI_ULTRA_MODELS
};
/** Validate and detach the model catalog for every provider. */
function resolveCatalog(models) {
	const resolve = (provider) => {
		const configured = models?.[provider];
		return validateModels(configured !== void 0 && (provider === "google-ai-ultra" || configured.length > 0) ? configured : DEFAULT_MODELS[provider], `${name}: models.${provider}`);
	};
	return {
		codex: resolve("codex"),
		claude: resolve("claude"),
		grok: resolve("grok"),
		copilot: resolve("copilot"),
		antigravity: resolve("antigravity").filter(model => isGeminiModelId(model.id)),
		"google-ai-ultra": resolve("google-ai-ultra")
	};
}
/** The display account of a stored session, for the status endpoint. */
function accountOf(provider, session) {
	if (session === void 0) return void 0;
	switch (provider) {
		case "codex": {
			const codex = session;
			return codex.emailAddress ?? codexProfileClaims(codex.idToken).emailAddress ?? codex.accountId;
		}
		case "claude": return session.emailAddress;
		case "grok": return session.account;
		case "antigravity":
		case "copilot": return session.account;
		case "google-ai-ultra": return session.account ?? session.name;
	}
}
async function poolAccountLabel(pool, accountTokens, preferences, sessionId, provider, model) {
	const key = pool?.lastPoolAccount(sessionId, provider, model);
	if (!key) return null;
	try {
		const accounts = await accountTokens.get(provider)?.list();
		const entry = accounts?.find(account => account.key === key);
		if (!entry) return null;
		const alias = preferences.get(provider).accounts?.[key]?.alias?.trim();
		if (alias) return alias;
		const email = accountOf(provider, entry.session);
		return typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
	} catch {
		return null;
	}
}
/** The plan name a stored session carries, when the provider told us. */
function planOf(provider, session) {
	switch (provider) {
		case "codex": return session.planType;
		case "claude": return session.subscriptionType;
		case "grok": return grokTierName(session.accessToken);
		case "antigravity": return session.plan;
		case "google-ai-ultra": return session.plan;
		case "copilot": return;
	}
}
async function poolAccountPlans(provider, accounts, memberKeys, usage, timeoutMs = POOL_USAGE_TIMEOUT_MS) {
	const selected = accounts.filter(({ key }) => memberKeys.has(key));
	return new Map(await Promise.all(selected.map(async ({ key, session }) => {
		let plan = normalizePlanName(planOf(provider, session));
		// Antigravity's login tier can be missing or stale. Prefer the same
		// cached quota snapshot as Settings, without querying non-members.
		if (usage && (provider === "antigravity" || plan === void 0)) {
			try {
				const snapshot = await withTimeout(() => usage.snapshotFor(provider, key), timeoutMs);
				const reported = normalizePlanName(snapshot?.plan);
				// Credits alone produce the generic display label "Antigravity", not a tier.
				if (provider !== "antigravity" || reported !== "antigravity") plan = reported ?? plan;
			} catch { /* Retain a known login tier; never match two unknown plans. */ }
		}
		return [key, plan];
	})));
}
function normalizePlanName(plan) {
	if (typeof plan !== "string") return void 0;
	const trimmed = plan.replace(/\s*·\s*\d+(?:\.\d+)?\s*credits$/i, "").trim().toLowerCase();
	return !trimmed || /^(unknown|none|n\/a)$/i.test(trimmed) ? void 0 : trimmed;
}
/**
* Auth operations behind the `/subscriptions-auth` RPC channel: start/complete
* OAuth attempts in the background, feed pasted codes, cancel, log out, and
* answer usage lookups.
*
* @internal Exported for tests only; not part of the plugin's public surface.
*/
var SubscriptionsAuthController = class {
	/** Last login failure per provider, surfaced as `detail` until the next success. */
	lastError = /* @__PURE__ */ new Map();
	/**
	* Logins per provider whose attempt has left its flow manager (the code
	* arrived, or the device poll settled) but whose token exchange + persist
	* is still running. In that window the flow manager says busy=false while
	* no session exists yet (loggedIn=false); the Settings page polls only
	* while busy, so without counting it the card would stop at "not logged
	* in" one tick before the session lands and never refresh on its own. A
	* count rather than a set: a superseded attempt finishing late must not
	* clear the window of the attempt that replaced it.
	*/
	finalizing = /* @__PURE__ */ new Map();
	beginFinalizing(provider) {
		this.finalizing.set(provider, (this.finalizing.get(provider) ?? 0) + 1);
	}
	endFinalizing(provider) {
		const left = (this.finalizing.get(provider) ?? 1) - 1;
		if (left <= 0) this.finalizing.delete(provider);
		else this.finalizing.set(provider, left);
	}
	/** In-flight OAuth completions, one per provider at most. */
	completions = /* @__PURE__ */ new Map();
	/**
	* Per-provider claim counter. Everything that takes ownership of a
	* provider's session — starting a login, importing Claude Code credentials,
	* cancelling, logging out — bumps it, and a session write carrying an older
	* number has been superseded and is dropped.
	*
	* The counter is what makes a late OAuth completion safe: an attempt leaves
	* `OAuthFlowManager`'s pending map the moment its callback delivers the
	* code, while the token exchange that follows can still run for seconds. For
	* that whole window `pending(provider)?.cancel()` is a no-op, so ownership
	* cannot be read off the flow manager.
	*/
	claims = /* @__PURE__ */ new Map();
	constructor(flows, deviceFlows, onAuthChanged, resolveAttachments, usageFetchers = {}, readClaudeCreds = readClaudeCodeCredentials, poolUsage = void 0, googleCredentials = () => resolveGoogleAiUltraCredentials(), clientVersions = {}, resetRedemption, onUsageForced, googleCooldowns, antigravityConfig = {}) {
		this.antigravityConfig = antigravityConfig;
		this.flows = flows;
		this.deviceFlows = deviceFlows;
		this.onAuthChanged = onAuthChanged;
		this.resolveAttachments = resolveAttachments;
		this.usageFetchers = usageFetchers;
		this.readClaudeCreds = readClaudeCreds;
		this.poolUsage = poolUsage;
		this.googleCredentials = googleCredentials;
		this.clientVersions = clientVersions;
		this.resetRedemption = resetRedemption;
		this.onUsageForced = onUsageForced;
		this.googleCooldowns = googleCooldowns;
	}
	prepareReset(account, signal) {
		if (!this.resetRedemption) throw new BadRequest("Reset redemption unavailable");
		return this.resetRedemption.prepare(account, AbortSignal.any([signal, AbortSignal.timeout(2e4)]));
	}
	async consumeReset(account, ticket, signal) {
		if (!this.resetRedemption) throw new BadRequest("Reset redemption unavailable");
		await this.resetRedemption.redeem(account, ticket, AbortSignal.any([signal, AbortSignal.timeout(2e4)]));
	}
	usage(provider, account, signal, force = false) {
		if (force) this.onUsageForced?.(provider, account);
		const fetcher = this.usageFetchers[provider];
		if (fetcher === void 0) return Promise.resolve({ supported: false });
		if (this.poolUsage === void 0) return fetcher(account, signal).then((snapshot) => {
			const fetchedAt = Date.now();
			return {
				...snapshot,
				fetchedAt,
				staleAt: fetchedAt + 5 * 6e4
			};
		});
		return this.poolUsage.displaySnapshotFor(provider, account, force);
	}
	async readImage(ref, signal) {
		const attachments = this.resolveAttachments();
		if (attachments === void 0) throw new Error("no attachment service is mounted; generated-image bytes are unavailable");
		const stored = await attachments.readImage(ref, signal);
		return {
			mediaType: stored.ref.mediaType,
			dataBase64: Buffer.from(stored.data).toString("base64")
		};
	}
	async readVideo(name$1, signal) {
		return {
			mediaType: "video/mp4",
			dataBase64: (await readFile(join(videosDirectory(), name$1), { signal })).toString("base64")
		};
	}
	async status(provider) {
		const entries = await listAccounts(provider);
		const detail = this.lastError.get(provider);
		const clientVersion = await this.clientVersions[provider]?.();
		return {
			busy: this.flows.isBusy(provider) || this.deviceFlows.isBusy(provider) || this.finalizing.has(provider),
			accounts: entries.map(({ key, session }, index) => {
				const account = accountOf(provider, session);
				const plan = planOf(provider, session);
				return {
					key,
					isDefault: index === 0,
					expiresAt: session.expiresAt,
					...account === void 0 ? {} : { account },
					...plan === void 0 ? {} : { plan }
				};
			}),
			...detail === void 0 ? {} : { detail },
			...clientVersion === void 0 ? {} : { clientVersion }
		};
	}
	async login(provider, method) {
		if (provider === "claude" && method !== "oauth") {
			const imported = this.readClaudeCreds();
			if (imported !== void 0) {
				this.claim("claude");
				this.flows.pending("claude")?.cancel();
				const session = {
					...imported,
					keychainBound: true
				};
				await this.persist("claude", session);
				this.lastError.delete("claude");
				this.onAuthChanged("claude", accountKeyOf("claude", session));
				return { authorizeUrl: "" };
			}
			if (method === "keychain") throw new Error("no Claude Code credentials found; run `claude` and log in first, or choose the browser flow");
			const attempt$1 = await this.flows.start("claude", claudeFlow);
			this.completions.set("claude", this.complete("claude", attempt$1, this.claim("claude")));
			return { authorizeUrl: attempt$1.authorizeUrl };
		}
		if (provider === "claude") {
			const attempt$1 = await this.flows.start("claude", claudeFlow);
			this.completions.set("claude", this.complete("claude", attempt$1, this.claim("claude")));
			return { authorizeUrl: attempt$1.authorizeUrl };
		}
		if (provider === "copilot") {
			const attempt$1 = await this.deviceFlows.start(provider, copilotDeviceFlow());
			this.beginFinalizing(provider);
			this.completeDevice(provider, attempt$1);
			return {
				authorizeUrl: attempt$1.verificationUrl,
				userCode: attempt$1.userCode
			};
		}
		let googleCredentials;
		if (provider === "google-ai-ultra") try {
			googleCredentials = this.googleCredentials();
		} catch (error) {
			throw new BadRequest(redactGoogleAiUltraOAuthError(error instanceof Error ? error.message : String(error)));
		}
		const spec = provider === "antigravity" ? antigravityFlow(resolveAntigravityOAuthConfig(this.antigravityConfig)) : provider === "grok" ? await grokFlow() : googleCredentials ? googleAiUltraFlow(googleCredentials) : codexFlow;
		const attempt = await this.flows.start(provider, spec);
		this.beginFinalizing(provider);
		this.completions.set(provider, this.complete(provider, attempt, this.claim(provider), googleCredentials));
		return { authorizeUrl: attempt.authorizeUrl };
	}
	/**
	* Take ownership of a provider's session, superseding every older claim.
	* @param provider - the provider route.
	* @returns the claim number a later write checks itself against.
	*/
	claim(provider) {
		const next = (this.claims.get(provider) ?? 0) + 1;
		this.claims.set(provider, next);
		return next;
	}
	/**
	* Drive one attempt to a stored session; records failures for the status
	* endpoint. The exchange runs unsupervised — the attempt is gone from the
	* flow manager as soon as its code arrives — so the result is stored only
	* while `claim` still owns the provider's session.
	*/
	async complete(provider, attempt, claim, googleCredentials) {
		try {
			const code = await attempt.waitCode();
			const session = await this.exchange(provider, code, attempt, googleCredentials);
			if (this.claims.get(provider) !== claim) return;
			await this.persist(provider, session);
			this.lastError.delete(provider);
			const account = accountKeyOf(provider, session);
			if (provider === "google-ai-ultra") this.googleCooldowns?.clear(account);
			this.onAuthChanged(provider, account);
		} catch (error) {
			if (this.claims.get(provider) !== claim) return;
			if (!(error instanceof Error && error.message === "login cancelled")) {
				const detail = errorChain(error);
				this.lastError.set(provider, googleCredentials ? redactGoogleAiUltraOAuthError(detail, googleCredentials.clientSecret) : detail);
			}
		} finally {
			this.endFinalizing(provider);
		}
	}
	/** Drive one device-flow attempt to a stored session (the copilot path of {@link complete}). */
	async completeDevice(provider, attempt) {
		try {
			const session = await completeCopilotLogin(await attempt.waitToken());
			await this.persist(provider, session);
			this.lastError.delete(provider);
			this.onAuthChanged(provider, accountKeyOf(provider, session));
		} catch (error) {
			if (!(error instanceof Error && error.message === "login cancelled")) this.lastError.set(provider, errorChain(error));
		} finally {
			this.endFinalizing(provider);
		}
	}
	/** Token exchange for one OAuth code; `protected` so tests can stand in for the provider endpoint. */
	exchange(provider, code, attempt, googleCredentials) {
		switch (provider) {
			case "codex": return exchangeCodexCode(code, attempt.pkce.verifier, attempt.redirectUri);
			case "claude": return exchangeClaudeCode(code, attempt.pkce.verifier, attempt.redirectUri, attempt.state);
			case "grok": return exchangeGrokCode(code, attempt.pkce.verifier, attempt.redirectUri, attempt.pkce.challenge);
			case "copilot": return Promise.reject(/* @__PURE__ */ new Error("copilot uses the device flow; no authorization code to exchange"));
			case "antigravity": return exchangeAntigravityCode(code, attempt.pkce.verifier, attempt.redirectUri, resolveAntigravityOAuthConfig(this.antigravityConfig), this.antigravityConfig);
			case "google-ai-ultra": return exchangeGoogleAiUltraCode(code, attempt, googleCredentials ?? this.googleCredentials());
		}
	}
	persist(provider, session) {
		return saveAccountSession(provider, accountKeyOf(provider, session), session);
	}
	/**
	* Settle once no OAuth completion is running for a provider.
	*
	* @internal Exported for tests only: a login's token exchange outlives the
	* `login()` call that started it, and a test asserting on what it stored
	* would otherwise have to guess at a timeout.
	*/
	async settled(provider) {
		await this.completions.get(provider);
	}
	manual(provider, input) {
		const attempt = this.flows.pending(provider);
		if (attempt === void 0) return Promise.reject(/* @__PURE__ */ new Error(`no ${provider} login attempt is in progress`));
		attempt.manual(input);
		return Promise.resolve();
	}
	cancel(provider) {
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		return Promise.resolve();
	}
	async logout(provider, account, revoke = false) {
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		let warning;
		if (provider === "google-ai-ultra") {
			account = await resolveAccountKey(provider, account);
			const session = await getAccountSession(provider, account);
			if (session) {
				if (revoke) try {
					await revokeGoogleAiUltraToken(session.refreshToken);
				} catch (error) {
					warning = error instanceof Error ? error.message : "Google could not revoke the grant.";
				}
				await deleteAccountSession(provider, account, void 0, (current$2) => "dpopKey" in current$2 && current$2.dpopKey.d === session.dpopKey.d);
			}
			this.googleCooldowns?.clear(account);
		} else await deleteAccountSession(provider, account);
		this.lastError.delete(provider);
		this.onAuthChanged(provider, account);
		return warning;
	}
	async setDefault(provider, account) {
		await setDefaultAccount(provider, account);
		this.onAuthChanged(provider, account);
	}
};
/** How long the Settings status waits on a CLI version refresh before showing the last one. */
const STATUS_VERSION_WAIT_MS = 1e3;
/**
* Read the CLI version a route presents for the Settings page. The first
* lookup is awaited (bounded by its own 5s deadline) so a slow registry is
* not misreported as a fallback; a later refresh is waited on only briefly,
* because the whole page waits on `status`, and the last result shows.
*/
function presentedVersion(cache, waitMs = STATUS_VERSION_WAIT_MS) {
	return async () => {
		if (cache.current() === void 0) {
			await cache.resolve();
			return cache.current();
		}
		let timer;
		await Promise.race([cache.resolve(), new Promise((resolve) => {
			timer = setTimeout(resolve, waitMs);
		})]).finally(() => {
			clearTimeout(timer);
		});
		return cache.current();
	};
}
function apply(ctx, config) {
	const previousAttemptTimeout = ensureConnectAttemptTimeout();
	ctx.effect(() => () => {
		restoreConnectAttemptTimeout(previousAttemptTimeout);
	}, "dsh-plugin-subscriptions: connect attempt timeout");
	const preferences = new ProviderSettingsStore();
	const getQuotaStrategy = (provider = void 0) => preferences.getQuotaStrategy(config.rateLimit?.strategy, provider);
	const codexVersion = new CodexClientVersionCache();
	const claudeVersion = new ClaudeCliVersionCache();
	const providers = [...new Set(config.providers ?? [...PROVIDER_IDS])];
	const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) throw new Error(`${name}: streamIdleTimeoutMs must be a positive finite number`);
	// API Keys use a separate credential grant and routes; OAuth profiles are unaffected.
	ctx.inject(["llm", "credentials"], (scope) => {
		const store = new ApiKeyStore(scope.credentials);
		const fetchFn = (url, options) => {
			const host = new URL(url).hostname;
			return host === "localhost" || host === "[::1]" || host.startsWith("127.") && /^127(?:\.\d{1,3}){3}$/.test(host)
				? dispatchFetch(url, options) : proxiedFetch(url, options);
		};
		installApiKeyAdapters(scope, store, { fetchFn, attachments: () => scope.get("attachments"), idleMs: streamIdleTimeoutMs });
		installApiKeyRpc(scope, store, { fetchFn });
	});
	const claudePromptCacheTtl = config.claudePromptCacheTtl ?? DEFAULT_PROMPT_CACHE_TTL;
	if (claudePromptCacheTtl !== "5m" && claudePromptCacheTtl !== "1h") throw new Error(`${name}: claudePromptCacheTtl must be '5m' or '1h'`);
	const claudeDeferTools = config.claudeDeferTools ?? [];
	if (!Array.isArray(claudeDeferTools) || claudeDeferTools.some((pattern) => typeof pattern !== "string" || pattern.length === 0 || pattern !== pattern.trim())) throw new Error(`${name}: claudeDeferTools must be an array of non-empty strings without surrounding whitespace`);
	const rateLimit = resolveRateLimitWait(config.rateLimit, `${name}: rateLimit`);
	const catalog = resolveCatalog(config.models);
	const overridden = new Set(PROVIDER_IDS.filter((provider) => (config.models?.[provider]?.length ?? 0) > 0));
	const flows = new OAuthFlowManager();
	const deviceFlows = new DeviceFlowManager();
	const onWarn = (message) => {
		ctx.logger.warn(`dsh-plugin-subscriptions: ${message}`);
	};
	const resolveAttachments = () => ctx.get("attachments");
	const resolveHostPathMapper = () => {
		const fs = ctx.get("fs");
		const map = fs?.processPathFromHostPath;
		return typeof map === "function" ? (hostPath) => map.call(fs, hostPath) : void 0;
	};
	const handles = /* @__PURE__ */ new Map();
	const adapters = /* @__PURE__ */ new Map();
	const accountTokens = /* @__PURE__ */ new Map();
	let poolHealth;
	let poolUsage;
	let poolAdapter;
	const imagePool = new ImageAccountPool({
		enabled: config.pool?.enabled !== false && (config.pool?.autoAccounts ?? config.pool?.autoFamilies ?? true),
		onWarn
	});
	const catalogChanged = () => {
		poolAdapter?.invalidate();
		for (const [route, handle] of handles) handle.replace([route]);
	};
	const authChanged = (provider, account) => {
		if (provider === "codex" || provider === "grok") imagePool.clear(provider, account);
		if (provider === "copilot") copilotAdapter?.clearReplayState();
		adapters.get(provider)?.clearAccountCatalog(account);
		poolHealth?.clear(provider, account);
		poolUsage?.invalidate(provider, account);
		poolAdapter?.clearSticky(provider);
		poolAdapter?.invalidate();
		for (const [route, handle] of handles) handle.replace([route]);
	};
	loadModelDefaults();
	let codexTokens;
	let claudeTokens;
	let grokTokens;
	const usageFetchers = {};
	const modelSpeeds = new ModelSpeeds();
	const speedBySession = /* @__PURE__ */ new Map();
	const speedBySessionModel = /* @__PURE__ */ new Map();
	const selectedSpeed = (sessionId, model) => {
		if (model !== void 0) model = parseAccountModelId(model)?.model ?? tryParsePoolModelId(model) ?? model;
		const explicit = (model === void 0 ? void 0 : speedBySessionModel.get(sessionId)?.get(model)) ?? speedBySession.get(sessionId);
		if (explicit !== void 0) return explicit;
		const agent$1 = ctx.get("agents")?.get(sessionId);
		if (model !== void 0 && agent$1?.session.header.origin === "subagent") return preferences.subagentSpeed(parseAccountModelId(model)?.model ?? tryParsePoolModelId(model) ?? model);
		return model === void 0 ? "standard" : modelSpeeds.get(model) ?? "standard";
	};
	let codexAdapter;
	let grokAdapter;
	let copilotAdapter;
	const memberAdapters = /* @__PURE__ */ new Map();
	const usageStore = new WindowStore({ onWarn });
	ctx.effect(() => () => usageStore.dispose(), "dsh-plugin-subscriptions: usage window store");
	const preTracking = new PreTracking({
		onWarn,
		trackingStartedAt: async () => {
			await usageStore.ready;
			return usageStore.trackingStartedAt;
		}
	});
	ctx.inject(["sessionQuery", "sessionPersistence"], (queryCtx) => {
		queryCtx.effect(() => preTracking.attach(queryCtx.get("sessionQuery")), "dsh-plugin-subscriptions: earlier usage history scan");
	});
	const usageService = new UsageService({
		store: usageStore,
		preTracking
	});
	ctx.effect(() => () => {
		usageService.dispose();
	}, "dsh-plugin-subscriptions: usage service");
	const onRequestEnd = (end) => {
		usageStore.recordRequest(end);
	};
	const googleCooldowns = new GoogleAllowanceCooldowns();
	const googleCredentials = () => resolveGoogleAiUltraCredentials(preferences.get("google-ai-ultra"), config.googleAiUltra);
	const safePreferences = (provider) => {
		const { oauthClientSecret: _secret,...settings } = preferences.get(provider);
		return settings;
	};
	const googleOAuth = () => {
		const settings = preferences.get("google-ai-ultra");
		const { oauthClientId, oauthClientSecret } = settings;
		const view = {
			...oauthClientId ? { oauthClientId } : {},
			oauthClientSecretSet: Boolean(oauthClientSecret)
		};
		try {
			const { source } = resolveGoogleAiUltraCredentials(settings, config.googleAiUltra);
			return {
				...view,
				oauthConfigured: true,
				oauthSource: source
			};
		} catch (error) {
			return {
				...view,
				oauthConfigured: false,
				oauthError: redactGoogleAiUltraOAuthError(error instanceof Error ? error.message : String(error))
			};
		}
	};
	const poolConfig = config.pool;
	const autoAccounts = poolConfig?.autoAccounts ?? poolConfig?.autoFamilies ?? true;
	const register = (provider, adapter) => {
		const route = new AccountPreferencesAdapter({
			provider,
			adapter,
			settings: preferences,
			poolEnabled: poolConfig?.enabled !== false && (autoAccounts || [poolConfig?.families, poolConfig?.tiers].some(groups => Object.values(groups ?? {}).some(members => members[0]?.provider === provider))),
			pool: () => poolAdapter,
			onRequestEnd,
			accounts: async () => (await accountTokens.get(provider)?.list() ?? []).map(({ key, session }) => ({
				key,
				label: accountOf(provider, session) ?? key
			}))
		});
		memberAdapters.set(provider, route.poolMember());
		return ctx.llm.registerAdapter([provider], route);
	};
	for (const provider of providers) switch (provider) {
		case "codex": {
			const tokens = new AccountTokenManager({
				provider: "codex",
				displayName: "ChatGPT (Codex)",
				makeOptions: () => ({
					preemptMs: CODEX_PREEMPT_MS,
					refresh: refreshCodex,
					isPermanent: isCodexPermanentRefreshError
				}),
				onAccountRemoved: (account) => {
					authChanged("codex", account);
				}
			});
			codexTokens = tokens;
			accountTokens.set("codex", tokens);
			usageFetchers.codex = async (account, signal) => {
				const session = await tokens.session(account);
				const usage = await fetchCodexUsage(session, proxiedFetch, signal);
				try {
					const resetCredits = await fetchCodexResetCredits(session, proxiedFetch, signal);
					return {
						...usage,
						resetCredits
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						...usage,
						resetCreditsError: message
					};
				}
			};
			let adapter;
			adapter = new CodexAdapter({
				...config.codexClientVersion === void 0 ? {} : { clientVersion: config.codexClientVersion },
				resolveClientVersion: () => codexVersion.resolve(),
				models: catalog.codex,
				streamIdleTimeoutMs,
				rateLimit,
				tokens,
				discovery: !overridden.has("codex"),
				onWarn,
				resolveAttachments,
				catalogStore: catalogStore("codex"),
				onCatalogChanged: catalogChanged,
				accountCatalogStore: (account) => accountCatalogStore("codex", account),
				defaultEffortOf: (model) => defaultEffortOf("codex", model),
				contextWindowOf: (model) => preferences.contextWindow("codex", model),
				defaultContextWindow: () => preferences.get("codex").contextWindow,
				defaultMaxTokens: () => preferences.get("codex").defaultMaxTokens,
				pool: () => poolAdapter,
				speedFor: (sessionId, model) => sessionId !== void 0 && selectedSpeed(sessionId, model) === "fast" && adapter.supportsFastTier(model)
			});
			codexAdapter = adapter;
			adapters.set("codex", adapter);
			handles.set("codex", register("codex", adapter));
			break;
		}
		case "claude": {
			const tokens = new AccountTokenManager({
				provider: "claude",
				displayName: "Claude (Subscription)",
				makeOptions: () => ({
					preemptMs: CLAUDE_PREEMPT_MS,
					refresh: (session) => session.keychainBound === true ? refreshClaudeSynced(session, refreshClaude) : refreshClaude(session),
					isPermanent: isClaudePermanentRefreshError
				}),
				onAccountRemoved: (account) => {
					authChanged("claude", account);
				}
			});
			claudeTokens = tokens;
			accountTokens.set("claude", tokens);
			usageFetchers.claude = async (account, signal) => fetchClaudeUsage(await tokens.session(account), proxiedFetch, signal, () => claudeVersion.resolve());
			const adapter = new ClaudeAdapter({
				models: catalog.claude,
				streamIdleTimeoutMs,
				rateLimit,
				tokens,
				discovery: !overridden.has("claude"),
				onWarn,
				resolveAttachments,
				resolveHostPathMapper,
				catalogStore: catalogStore("claude"),
				onCatalogChanged: catalogChanged,
				accountCatalogStore: (account) => accountCatalogStore("claude", account),
				defaultEffortOf: (model) => defaultEffortOf("claude", model),
				resolveCliVersion: () => claudeVersion.resolve(),
				promptCacheTtl: claudePromptCacheTtl,
				promptCacheTtlOverride: () => preferences.promptCacheTtl(),
				deferToolPatterns: () => claudeDeferTools,
				pool: () => poolAdapter
			});
			adapters.set("claude", adapter);
			handles.set("claude", register("claude", adapter));
			break;
		}
		case "grok": {
			const tokens = new AccountTokenManager({
				provider: "grok",
				displayName: "Grok (Subscription)",
				makeOptions: () => ({
					preemptMs: GROK_PREEMPT_MS,
					refresh: refreshGrok,
					isPermanent: isGrokPermanentRefreshError
				}),
				onAccountRemoved: (account) => {
					authChanged("grok", account);
				}
			});
			grokTokens = tokens;
			accountTokens.set("grok", tokens);
			usageFetchers.grok = async (account, signal) => fetchGrokUsage(await tokens.session(account), proxiedFetch, signal);
			const adapter = new GrokAdapter({
				models: catalog.grok,
				streamIdleTimeoutMs,
				rateLimit,
				tokens,
				discovery: !overridden.has("grok"),
				onWarn,
				resolveAttachments,
				catalogStore: catalogStore("grok"),
				onCatalogChanged: catalogChanged,
				accountCatalogStore: (account) => accountCatalogStore("grok", account),
				defaultEffortOf: (model) => defaultEffortOf("grok", model),
				contextWindowOf: (model) => preferences.contextWindow("grok", model),
				pool: () => poolAdapter
			});
			grokAdapter = adapter;
			adapters.set("grok", adapter);
			handles.set("grok", register("grok", adapter));
			break;
		}
		case "copilot": {
			const tokens = new AccountTokenManager({
				provider: "copilot",
				displayName: "GitHub Copilot",
				makeOptions: () => ({
					preemptMs: COPILOT_PREEMPT_MS,
					refresh: refreshCopilot,
					isPermanent: isCopilotPermanentRefreshError
				}),
				onAccountRemoved: (account) => {
					authChanged("copilot", account);
				}
			});
			accountTokens.set("copilot", tokens);
			copilotAdapter = new CopilotAdapter({
				models: catalog.copilot,
				streamIdleTimeoutMs,
				rateLimit,
				tokens,
				discovery: !overridden.has("copilot"),
				onWarn,
				resolveAttachments,
				catalogStore: catalogStore("copilot"),
				onCatalogChanged: catalogChanged,
				accountCatalogStore: (account) => accountCatalogStore("copilot", account),
				defaultEffortOf: (model) => defaultEffortOf("copilot", model),
				pool: () => poolAdapter
			});
			adapters.set("copilot", copilotAdapter);
			handles.set("copilot", register("copilot", copilotAdapter));
			break;
		}
		case "antigravity": {
			const tokens = new AccountTokenManager({
				provider,
				displayName: "Google Antigravity",
				makeOptions: () => ({
					preemptMs: ANTIGRAVITY_PREEMPT_MS,
					refresh: (session) => refreshAntigravity(session, resolveAntigravityOAuthConfig(config.antigravity)),
					isPermanent: isAntigravityPermanentRefreshError
				}),
				onAccountRemoved: (account) => authChanged(provider, account)
			});
			accountTokens.set(provider, tokens);
			usageFetchers.antigravity = async (account, signal) => fetchAntigravityUsage(await tokens.session(account), config.antigravity, proxiedFetch, signal);
			const adapter = new AntigravityAdapter({
				models: catalog.antigravity, streamIdleTimeoutMs, rateLimit, tokens,
				discovery: !overridden.has(provider), runtime: config.antigravity,
				onWarn, resolveAttachments, catalogStore: catalogStore(provider),
				onCatalogChanged: catalogChanged,
				accountCatalogStore: (account) => accountCatalogStore(provider, account),
				defaultEffortOf: (model) => defaultEffortOf(provider, model),
				pool: () => poolAdapter
			});
			adapters.set(provider, adapter);
			handles.set(provider, register(provider, adapter));
			break;
		}
		case "google-ai-ultra": {
			const tokens = new AccountTokenManager({
				provider,
				displayName: "Google AI Ultra (7-day sign-in window)",
				makeOptions: () => ({
					preemptMs: GOOGLE_AI_ULTRA_PREEMPT_MS,
					refresh: (session) => refreshGoogleAiUltra(session, googleCredentials),
					isPermanent: isGoogleAiUltraPermanentRefreshError
				}),
				onAccountRemoved: (account) => {
					googleCooldowns.clear(account);
					authChanged(provider, account);
				}
			});
			accountTokens.set(provider, tokens);
			const adapter = new GoogleAiUltraAdapter({
				models: catalog[provider],
				streamIdleTimeoutMs,
				tokens,
				resolveAttachments,
				cooldowns: googleCooldowns,
				...config.googleAiUltra?.baseURL === void 0 ? {} : { baseURL: config.googleAiUltra.baseURL },
				defaultEffortOf: (model) => defaultEffortOf(provider, model)
			});
			adapters.set(provider, adapter);
			handles.set(provider, register(provider, adapter));
			break;
		}
	}
	const trackUsage = (provider, account, snapshot, at) => {
		try {
			usageStore.observe(provider, account, snapshot, at);
		} catch {
			onWarn(`Could not track the ${provider} quota window`);
		}
	};
	observeUsageFetchers(usageFetchers, trackUsage);
	if (poolConfig?.enabled !== false && adapters.size >= 1) {
		const rawFetcherFor = (provider, account) => {
			switch (provider) {
				case "codex": {
					const fetcher = usageFetchers.codex;
					return fetcher === void 0 ? void 0 : () => fetcher(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS));
				}
				case "claude": {
					const tokens = claudeTokens;
					return tokens === void 0 ? void 0 : async () => fetchClaudeUsage(await tokens.session(account), proxiedFetch, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS), () => claudeVersion.resolve());
				}
				case "grok": {
					const tokens = grokTokens;
					return tokens === void 0 ? void 0 : async () => fetchGrokUsage(await tokens.session(account), proxiedFetch, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS));
				}
				case "antigravity": return () => usageFetchers.antigravity(account, AbortSignal.timeout(POOL_USAGE_TIMEOUT_MS));
				case "google-ai-ultra":
				case "copilot": return;
			}
		};
		const fetcherFor = (provider, account) => {
			const fetch$2 = rawFetcherFor(provider, account);
			if (fetch$2 === void 0 || provider === "codex") return fetch$2;
			return async () => {
				const snapshot = await fetch$2();
				trackUsage(provider, account, snapshot, Date.now());
				return snapshot;
			};
		};
		poolHealth = new PoolHealthRegistry();
		poolUsage = new PoolUsageTracker(fetcherFor);
		const families = async () => {
			const pools = /* @__PURE__ */ new Map();
			if (autoAccounts) {
				const sources = {};
				await Promise.all([...adapters].map(async ([provider, adapter]) => {
					try {
						const accounts = (await accountTokens.get(provider)?.list() ?? []).map((entry) => entry.key);
						if (accounts.length === 0) return;
						const catalogs = (await Promise.all(accounts.map(async (account) => {
							const models = await withTimeout((signal) => adapter.listOwnModels(provider, account, signal, true), POOL_USAGE_TIMEOUT_MS).catch(() => void 0);
							const settings = preferences.get(provider).accounts;
							const policy = settings && Object.hasOwn(settings, account) ? settings[account] : void 0;
							return models === void 0 ? void 0 : {
								account,
								models: models.filter((model) => accountAllowsPool(policy, model.id))
							};
						}))).filter((entry) => entry !== void 0);
						if (catalogs.length > 0) sources[provider] = { catalogs };
					} catch {}
				}));
				for (const [key, definition] of buildAccountPools(sources)) pools.set(key, definition);
			}
			for (const [id, members] of Object.entries(poolConfig?.families ?? {})) {
				if (members.length === 0) continue;
				const owner = members[0].provider;
				const kept = members.filter((member) => member.provider === owner);
				if (kept.length < members.length) onWarn(`pool "${id}": cross-provider members are ignored; only ${owner} accounts are pooled`);
				pools.set(poolKey(owner, id), { members: kept });
			}
			return pools;
		};
		poolAdapter = new PoolAdapter({
			switchPolicy: (provider) => getQuotaStrategy(provider),
			adapters: Object.fromEntries(memberAdapters),
			health: poolHealth,
			usage: poolUsage,
			strategy: poolConfig?.strategy ?? "quota_aware",
			switchMargin: poolConfig?.switchMargin ?? 2,
			accountPlans: async (provider, memberKeys, { loginOnly } = {}) => poolAccountPlans(provider, await accountTokens.get(provider)?.list() ?? [], memberKeys, loginOnly ? void 0 : poolUsage),
			defaultAccount: (provider) => accountTokens.get(provider)?.defaultAccount() ?? Promise.resolve(void 0),
			resolveAccount: (provider, account) => accountTokens.get(provider)?.resolveAccount(account) ?? Promise.resolve(account),
			families,
			tiers: poolConfig?.tiers ?? {},
			onWarn,
			onRequestEnd
		});
	}
	const fullCatalogs = /* @__PURE__ */ new Map();
	for (const [provider, adapter] of adapters) {
		const list = adapter.listModels.bind(adapter);
		fullCatalogs.set(provider, list);
		adapter.listModels = async (route) => (await list(route)).filter((model) => preferences.visible(provider, model.id));
	}
	const speed = {
		async speed(sessionId, model) {
			const fastModels = await codexAdapter?.fastCapableModels() ?? [];
			const codexAccounts = await codexTokens?.list() ?? [];
			const accountPreferences = preferences.get("codex").accounts;
			for (const { key } of codexAccounts) {
				const accountPref = accountPreferences && Object.hasOwn(accountPreferences, key) ? accountPreferences[key] : void 0;
				if (!accountAllowsIndependent(accountPref, codexAccounts.length)) continue;
				for (const model$1 of [...fastModels]) {
					if (parseAccountModelId(model$1) || tryParsePoolModelId(model$1)) continue;
					if (await codexAdapter?.supportsFastTier(model$1, key)) fastModels.push(accountModelId(key, model$1));
				}
			}
			if (model !== void 0) model = tryParsePoolModelId(model) ?? model;
			return {
				tier: model !== void 0 && !fastModels.includes(model) ? "standard" : selectedSpeed(sessionId, model),
				fastModels
			};
		},
		async setSpeed(sessionId, tier, model) {
			if (model === void 0) {
				speedBySession.set(sessionId, tier);
				return;
			}
			model = parseAccountModelId(model)?.model ?? tryParsePoolModelId(model) ?? model;
			await modelSpeeds.set(model, tier);
			const choices = speedBySessionModel.get(sessionId) ?? /* @__PURE__ */ new Map();
			choices.set(model, tier);
			speedBySessionModel.set(sessionId, choices);
		}
	};
	const modelDefaults = {
		async catalog(force = false) {
			if (force) {
				codexVersion.invalidate();
				claudeVersion.invalidate();
				for (const adapter of adapters.values()) adapter.clearAccountCatalog();
				poolAdapter?.invalidate();
				for (const [route, handle] of handles) handle.replace([route]);
			}
			const visible = new Set((await ctx.llm.listProviders()).map((provider) => provider.id));
			const catalog$1 = [];
			for (const provider of PROVIDER_IDS) {
				if (!visible.has(provider)) continue;
				let models = [];
				try {
					models = await ctx.llm.listModels(provider);
				} catch {
					continue;
				}
				let tierIds = /* @__PURE__ */ new Set();
				try {
					const tiers = await poolAdapter?.modelsForProvider(provider);
					if (tiers !== void 0) tierIds = new Set(tiers.map((tier) => tier.id));
				} catch {}
				const views = [];
				for (const model of models) {
					if (tierIds.has(model.id) || parseAccountModelId(model.id) || tryParsePoolModelId(model.id)) continue;
					let info;
					try {
						info = await ctx.llm.resolveModelInfo(provider, model.id);
					} catch {
						continue;
					}
					if (info === void 0) continue;
					const override = defaultEffortOf(provider, model.id);
					views.push({
						id: model.id,
						name: model.name,
						efforts: info.reasoning?.efforts.map((effort) => ({
							id: effort.id,
							name: effort.name
						})) ?? [],
						...override === void 0 ? {} : { configured: override }
					});
				}
				catalog$1.push({
					provider,
					models: views
				});
			}
			return catalog$1;
		},
		async set(provider, model, effort) {
			if (effort !== void 0) {
				let info;
				try {
					info = await ctx.llm.resolveModelInfo(provider, model);
				} catch {}
				const offered = info?.reasoning?.efforts ?? [];
				if (offered.length > 0 && !offered.some((entry) => entry.id === effort)) throw new BadRequest(`model ${model} does not advertise a "${effort}" reasoning effort`);
			}
			await setDefaultEffort(provider, model, effort);
			handles.get(provider)?.replace([provider]);
		}
	};
	const resetRedemption = new ResetRedemption(async (account, signal) => {
		if (!usageFetchers.codex) throw new BadRequest("Codex unavailable");
		return usageFetchers.codex(account, signal);
	}, async (account, creditId, requestId, signal) => {
		if (!codexTokens) throw new BadRequest("Codex unavailable");
		await consumeCodexResetCredit(await codexTokens.session(account), creditId, requestId, proxiedFetch, signal);
	}, (account) => poolUsage?.invalidate("codex", account), (account, at) => {
		usageStore.redeem("codex", account, at);
	});
	registerAuthRpc(ctx, new SubscriptionsAuthController(flows, deviceFlows, authChanged, resolveAttachments, usageFetchers, void 0, poolUsage, googleCredentials, {
		...providers.includes("codex") ? { codex: config.codexClientVersion === void 0 ? presentedVersion(codexVersion) : async () => ({
			version: config.codexClientVersion,
			source: "config"
		}) } : {},
		...providers.includes("claude") ? { claude: presentedVersion(claudeVersion) } : {}
	}, resetRedemption, (provider, account) => poolHealth?.clear(provider, account), googleCooldowns, config.antigravity), speed, {
		get: () => proxyGetConfig(),
		set: (input) => proxySetConfig(input),
		test: (payload) => proxyTestConnection(payload.url, payload.proxy)
	}, modelDefaults, {
		poolAccount: (sessionId, provider, model) => poolAccountLabel(poolAdapter, accountTokens, preferences, sessionId, provider, model),
		displayName: (provider) => preferences.get(provider).displayName,
		visibleModels: (provider) => preferences.get(provider).visibleModels,
		providerQuotaStrategy: (provider) => preferences.get(provider).quotaStrategy,
		googleOAuth,
		getQuotaStrategy,
		setQuotaStrategy: async (strategy) => {
			await preferences.setQuotaStrategy(strategy);
			poolAdapter?.clearSticky();
			poolAdapter?.invalidate();
			for (const [route, handle] of handles) handle.replace([route]);
		},
		async setGoogleOAuth(input) {
			if (!adapters.has("google-ai-ultra")) throw new BadRequest("Google AI Ultra is not configured");
			try {
				await preferences.setGoogleOAuth(input);
			} catch (error) {
				throw new BadRequest(redactGoogleAiUltraOAuthError(error instanceof Error ? error.message : String(error), input.clientSecret, preferences.get("google-ai-ultra").oauthClientSecret));
			}
		},
		async get(provider, force) {
			await loadModelDefaults();
			const adapter = adapters.get(provider);
			if (!adapter) throw new BadRequest(`provider ${provider} is not configured`);
			if (force) {
				if (provider === "codex") codexVersion.invalidate();
				if (provider === "claude") claudeVersion.invalidate();
				adapter.clearAccountCatalog();
				poolAdapter?.invalidate();
			}
			const models = (await fullCatalogs.get(provider)(provider)).filter((model) => !parseAccountModelId(model.id) && !tryParsePoolModelId(model.id));
			const accounts = await accountTokens.get(provider)?.list() ?? [];
			const accountCatalogs = await Promise.all(accounts.map(async (account) => ({
				account: account.key,
				models: await withTimeout((signal) => adapter.listOwnModels(provider, account.key, signal, !force), DISCOVERY_TIMEOUT_MS).catch(() => void 0)
			})));
			const tierIds = new Set((await poolAdapter?.modelsForProvider(provider).catch(() => []) ?? []).map((model) => model.id));
			const fastModels = new Set(provider === "codex" ? await codexAdapter?.fastCapableModels() ?? [] : []);
			const rows = await Promise.all(models.map(async (model) => {
				const contexts = [];
				if (provider === "codex" && codexAdapter) {
					for (const account of accountCatalogs) if (account.models?.some((entry) => entry.id === model.id)) {
						const limits = await withTimeout(() => codexAdapter.contextLimits(model.id, account.account), DISCOVERY_TIMEOUT_MS).catch(() => void 0);
						if (limits) contexts.push(limits);
					}
				}
				const grokContexts = [];
				if (provider === "grok" && grokAdapter) {
					for (const account of accountCatalogs) if (account.models?.some((entry) => entry.id === model.id)) {
						const limits = await withTimeout(() => grokAdapter.contextLimits(model.id, account.account), DISCOVERY_TIMEOUT_MS).catch(() => void 0);
						if (limits) grokContexts.push(limits);
					}
				}
				const grokLimits = (() => {
					if (grokContexts.length === 0) return void 0;
					const defaultWindow = Math.min(...grokContexts.map((entry) => entry.default));
					const maxWindow = Math.min(...grokContexts.map((entry) => entry.max));
					const optionSets = grokContexts.map((entry) => new Set(entry.options ?? [entry.default]));
					const commonOptions = [...optionSets[0]].filter((option) => option <= maxWindow && optionSets.every((set) => set.has(option))).sort((left, right) => left - right);
					return {
						default: defaultWindow,
						max: maxWindow,
						...commonOptions.length > 1 ? { options: commonOptions } : {}
					};
				})();
				const info = await withTimeout(() => adapter.resolveModel(provider, model.id), DISCOVERY_TIMEOUT_MS).catch(() => void 0);
				return {
					id: model.id,
					name: model.name,
					contextWindow: info?.context?.contextWindow,
					efforts: tierIds.has(model.id) ? [] : info?.reasoning?.efforts.map(({ id, name: name$1 }) => ({
						id,
						name: name$1
					})) ?? [],
					configured: defaultEffortOf(provider, model.id),
					...provider === "codex" ? { fastTier: !tierIds.has(model.id) && fastModels.has(model.id) } : {},
					...contexts.length ? {
						defaultContextWindow: Math.min(...contexts.map((entry) => entry.default)),
						maxContextWindow: Math.min(...contexts.map((entry) => entry.max))
					} : {},
					...grokLimits === void 0 ? {} : {
						defaultContextWindow: grokLimits.default,
						maxContextWindow: grokLimits.max,
						...grokLimits.options === void 0 ? {} : { contextWindowOptions: grokLimits.options }
					}
				};
			}));
			if (force) handles.get(provider)?.replace([provider]);
			return {
				provider,
				settings: safePreferences(provider),
				models: rows,
				tools: PROVIDER_TOOLS[provider],
				quotaStrategyDefault: getQuotaStrategy(),
				...provider === "google-ai-ultra" ? googleOAuth() : {},
				...provider === "claude" ? { promptCacheTtlDefault: claudePromptCacheTtl } : {},
				accounts: accounts.map(({ key, session }) => {
					const catalog$1 = accountCatalogs.find((entry) => entry.account === key)?.models;
					return {
						key,
						label: accountOf(provider, session) ?? key,
						models: (catalog$1 ?? []).map(({ id, name: name$1 }) => ({
							id,
							name: name$1
						})),
						...catalog$1 === void 0 ? { unavailable: true } : {}
					};
				})
			};
		},
		async set(provider, settings) {
			if (!adapters.has(provider)) throw new BadRequest(`provider ${provider} is not configured`);
			let validated;
			try {
				validated = validatePreferences(provider, settings);
			} catch (error) {
				throw new BadRequest(error instanceof Error ? error.message : String(error));
			}
			await preferences.set(provider, validated);
			poolAdapter?.clearSticky(provider);
			poolAdapter?.invalidate();
			for (const [route, handle] of handles) handle.replace([route]);
		}
	}, createUsageHistoryController(usageService, async (provider) => (await listAccounts(provider)).map(({ key, session }) => {
		const label = accountOf(provider, session);
		return label === void 0 ? { key } : {
			key,
			label
		};
	})));
	ctx.effect(() => startCatalogRefresh(async (signal) => {
		await Promise.all([...adapters].map(async ([provider, adapter]) => {
			if (signal.aborted || overridden.has(provider) || provider === "google-ai-ultra") return;
			await adapter.listOwnModels(provider, void 0, signal);
		}));
	}, () => onWarn("background model catalog refresh failed; next automatic attempt is in one hour")), "dsh-plugin-subscriptions: hourly model catalog refresh");
	if (claudeTokens !== void 0) {
		const tokens = claudeTokens;
		const syncTimer = setInterval(() => {
			tokens.list().then((accounts) => {
				for (const { key, session } of accounts) {
					if (session.keychainBound !== true) continue;
					tokens.session(key).catch(() => {});
				}
			}, () => void 0);
		}, 5 * 6e4);
		ctx.effect(() => () => {
			clearInterval(syncTimer);
		}, "dsh-plugin-subscriptions: claude background sync timer");
	}
	if (codexTokens !== void 0) {
		const tokens = codexTokens;
		ctx.inject(["web"], (webCtx) => {
			webCtx.web.registerSearchProvider(new CodexWebSearchProvider({
				tokens,
				enabled: () => preferences.toolEnabled("codex", "web_search"),
				fetchFn: proxiedFetch
			}));
		});
	}
	ctx.inject(["tools"], (toolsCtx) => {
		const registeredNames = /* @__PURE__ */ new Map();
		if (grokTokens !== void 0) for (const definition of [createXSearchTool({ tokens: grokTokens }), createVideoGenerateTool({ tokens: grokTokens })]) {
			const result = registerWithAlias(toolsCtx.tools, definition);
			if (result !== void 0) registeredNames.set(definition.name, result.name);
		}
		if (codexTokens !== void 0 || grokTokens !== void 0) {
			const result = registerWithAlias(toolsCtx.tools, createImageGenerateTool({
				imagePool,
				...codexTokens === void 0 ? {} : { codexTokens },
				...grokTokens === void 0 ? {} : { grokTokens },
				resolveAttachments,
				resolveLlm: () => ctx.get("llm"),
				providerEnabled: (provider, createdAt) => preferences.toolEnabled(provider, "image_generate", createdAt)
			}));
			if (result !== void 0) registeredNames.set("image_generate", result.name);
		}
		toolsCtx.on("agent/created", ({ agent: agent$1 }) => {
			const at = agent$1.session.header.createdAt;
			const deny = [];
			if (grokTokens !== void 0) for (const tool of ["x_search", "video_generate"]) {
				const registered = registeredNames.get(tool);
				if (registered !== void 0 && !preferences.toolEnabled("grok", tool, at)) deny.push(registered);
			}
			if ((codexTokens !== void 0 || grokTokens !== void 0) && !(codexTokens !== void 0 && preferences.toolEnabled("codex", "image_generate", at)) && !(grokTokens !== void 0 && preferences.toolEnabled("grok", "image_generate", at))) {
				const registered = registeredNames.get("image_generate");
				if (registered !== void 0) deny.push(registered);
			}
			if (deny.length) agent$1.ctx.tools.restrict({ deny });
		});
	});
}

//#endregion
export { Config, DEFAULT_STREAM_IDLE_TIMEOUT_MS, POOL_USAGE_TIMEOUT_MS, SubscriptionsAuthController, apply, inject, name, presentedVersion, withTimeout };
