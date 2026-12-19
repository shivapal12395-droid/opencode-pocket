/**
 * Minimal OpenCode HTTP API client.
 * Docs: https://opencode.ai/docs/api
 */

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }

  /** A status of 0 means the request never got an answer. */
  get retryable() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }

  get offline() {
    return this.status === 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));

const deviceOffline = () => {
  try {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  } catch {
    return false;
  }
};

export function normalizeBase(input) {
  let raw = String(input || "").trim();
  if (!raw) raw = "http://127.0.0.1:4096";
  if (!/^https?:\/\//i.test(raw)) raw = "http://" + raw;
  try {
    const url = new URL(raw);
    return url.origin + url.pathname.replace(/\/+$/, "") + (url.search || "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/** Accepts a raw password or a pairing link / code. Returns { base, secret }. */
export async function resolveSecret(base, input, fetchImpl = fetch) {
  const value = String(input || "").trim();
  const match =
    value.match(/^(https?:\/\/[^\s]+?)\/auth\/connect\/([A-Za-z0-9_-]+)\/?$/) ||
    value.match(/^(https?:\/\/[^\s]+?)\/#pair=([A-Za-z0-9_-]+)$/);
  if (match) {
    const linkBase = normalizeBase(match[1]);
    return { base: linkBase, secret: await redeemPairingCode(linkBase, match[2], fetchImpl) };
  }
  if (/^[A-Za-z0-9]{18,32}$/.test(value) && !/^\d+\./.test(value)) {
    // Looks like a bare pairing code; try to redeem it, fall back to password.
    try {
      return { base, secret: await redeemPairingCode(base, value, fetchImpl) };
    } catch {
      return { base, secret: value };
    }
  }
  return { base, secret: value };
}

export async function redeemPairingCode(base, code, fetchImpl = fetch) {
  const res = await fetchImpl.call(globalThis, `${base}/auth/connect/${encodeURIComponent(code)}`, {
    headers: { accept: "application/json" },
    credentials: "omit",
  });
  if (!res.ok) throw new ApiError("Pairing link is invalid or expired", res.status);
  const json = await res.json();
  if (!json?.token) throw new ApiError("Pairing did not return a token", res.status);
  return json.token;
}

export function basicAuth(secret, username = "opencode") {
  const user = String(username || "opencode");
  const bytes = new TextEncoder().encode(`${user}:${secret}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return "Basic " + btoa(bin);
}

const ETAG_PATHS = new Set([
  "/api/config",
  "/api/config/shell",
  "/api/model",
  "/api/provider",
  "/api/agent",
  "/api/skill",
  "/api/project",
  "/api/location",
]);
const ETAG_CACHE_MAX = 64;

export class Api {
  #etagCache = new Map();

  constructor(base, secret, fetchImpl = fetch, { username = "opencode" } = {}) {
    this.base = normalizeBase(base);
    this.secret = secret;
    this.username = username || "opencode";
    this.fetch = (url, init) => fetchImpl.call(globalThis, url, init);
  }

  get authHeader() {
    return basicAuth(this.secret, this.username);
  }

  clearCatalogCache() {
    this.#etagCache.clear();
  }

  async request(method, path, body, { timeout = 30000, signal, headers = {}, retries } = {}) {
    // Reads are idempotent, so a dropped connection is retried a couple of
    // times. Writes are never retried automatically: the server may have
    // accepted the prompt/tool call, and a second copy is worse than a visible
    // error. Callers that want a retry on a write must ask for it explicitly.
    const safe = method === "GET";
    const attempts = retries ?? (safe ? 2 : 0);
    let lastErr = null;
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      if (attempt > 0) await sleep(jitter(Math.min(4000, 350 * 2 ** (attempt - 1))));
      if (deviceOffline()) {
        lastErr = new ApiError("The device is offline", 0, null);
        if (attempt >= attempts) throw lastErr;
        continue;
      }
      try {
        return await this.#requestOnce(method, path, body, { timeout, signal, headers });
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) throw err;
        const retryable = err instanceof ApiError ? err.retryable : err?.name === "TypeError";
        if (!retryable || attempt >= attempts) throw err;
      }
    }
    throw lastErr ?? new ApiError("Request failed", 0, null);
  }

  async #requestOnce(method, path, body, { timeout, signal, headers }) {
    const controller = new AbortController();
    const timer = timeout ? setTimeout(() => controller.abort(), timeout) : null;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const barePath = String(path).split("?")[0];
    const cacheable = method === "GET" && ETAG_PATHS.has(barePath);
    if (method !== "GET") this.#etagCache.clear();
    const cached = cacheable ? this.#etagCache.get(path) : null;
    try {
      const res = await this.fetch(this.base + path, {
        method,
        credentials: "omit",
        signal: controller.signal,
        headers: {
          authorization: this.authHeader,
          accept: "application/json",
          ...(cached?.etag ? { "if-none-match": cached.etag } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status === 304 && cached) {
        return cached.data;
      }
      const text = await res.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (!res.ok) {
        const message =
          json?.message ||
          json?.error ||
          (res.status === 401 ? "Authentication failed" : `Request failed (${res.status})`);
        throw new ApiError(message, res.status, json);
      }
      if (cacheable) {
        const etag = res.headers?.get?.("etag");
        if (etag) {
          this.#etagCache.delete(path);
          this.#etagCache.set(path, { etag, data: json });
          if (this.#etagCache.size > ETAG_CACHE_MAX) {
            this.#etagCache.delete(this.#etagCache.keys().next().value);
          }
        }
      }
      return json;
    } catch (err) {
      if (err?.name === "AbortError") {
        if (signal?.aborted) throw new ApiError("Cancelled", 0, null);
        throw new ApiError("Request timed out", 0, null);
      }
      // fetch() rejects with a TypeError when the host is unreachable, DNS
      // fails or the connection drops mid-request.
      if (err?.name === "TypeError") throw new ApiError("Network unreachable", 0, err);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  /** Same as request(), but hands back the raw body — file contents are not JSON. */
  async requestText(path, { timeout = 20000, signal } = {}) {
    const controller = new AbortController();
    const timer = timeout ? setTimeout(() => controller.abort(), timeout) : null;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await this.fetch(this.base + path, {
        credentials: "omit",
        signal: controller.signal,
        headers: { authorization: this.authHeader, accept: "text/plain, */*" },
      });
      const text = await res.text();
      if (!res.ok) {
        let message = `Request failed (${res.status})`;
        try {
          const json = JSON.parse(text);
          message = json?.message || json?.error || message;
        } catch {}
        throw new ApiError(message, res.status, text);
      }
      return text;
    } catch (err) {
      if (err?.name === "AbortError") throw new ApiError("Request timed out", 0);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  info() {
    return this.request("GET", "/api/info", undefined, { timeout: 8000 });
  }

  listSessions({ search = "", limit = 40, cursor = null, order = "desc" } = {}) {
    const q = new URLSearchParams({ limit: String(limit) });
    if (cursor) q.set("cursor", cursor);
    else q.set("order", order);
    if (search) q.set("search", search);
    return this.request("GET", `/api/session?${q}`);
  }

  createSession({ directory, model, agent }) {
    const body = { location: { directory } };
    if (model) body.model = model;
    if (agent) body.agent = agent;
    return this.request("POST", "/api/session", body);
  }

  getSession(id) {
    return this.request("GET", `/api/session/${id}`);
  }

  updateSession(id, patch) {
    return this.request("PATCH", `/api/session/${id}`, patch);
  }

  deleteSession(id) {
    return this.request("DELETE", `/api/session/${id}`);
  }

  /**
   * One page of a session's messages.
   *
   * The server encodes direction *in* the cursor and rejects a cursor that is
   * combined with `order` (400 InvalidCursorError), so a paged request sends the
   * cursor alone. `cursor.next` walks towards older messages.
   */
  messages(id, { limit = 60, order = "desc", cursor = null } = {}) {
    const q = new URLSearchParams({ limit: String(limit) });
    if (cursor) q.set("cursor", cursor);
    else q.set("order", order);
    return this.request("GET", `/api/session/${id}/message?${q}`);
  }

  /**
   * Send one prompt.
   *
   * `files`, `agents` and `skills` are the structured attachments the 2.3.0
   * endpoint accepts (schema/src/prompt-input.ts): a file is read from its
   * `file:` uri by the server, a skill's instructions are prepared into the
   * turn, and an agent is recorded on the user message. `metadata` is the same
   * record the official client writes (agent/model/displayText).
   */
  prompt(id, { text, files, delivery = "steer", agents, skills, metadata }) {
    const body = { text };
    if (files?.length) body.files = files;
    if (agents?.length) body.agents = agents;
    if (skills?.length) body.skills = skills;
    if (metadata && Object.keys(metadata).length) body.metadata = metadata;
    if (delivery) body.delivery = delivery;
    return this.request("POST", `/api/session/${id}/prompt`, body, { timeout: 120000 });
  }

  command(id, { name, text, files, agents, skills, metadata }) {
    const body = { name, text: text ?? "" };
    if (files?.length) body.files = files;
    if (agents?.length) body.agents = agents;
    if (skills?.length) body.skills = skills;
    if (metadata && Object.keys(metadata).length) body.metadata = metadata;
    return this.request("POST", `/api/session/${id}/command`, body, { timeout: 120000 });
  }

  /**
   * Stop the running turn.
   *
   * `resume=true` is part of the 2.3.0 contract (protocol/src/groups/session.ts,
   * `session.interrupt`): after the interruption the server resumes pending
   * *steering* input and next-in-line control items, while queued next-turn
   * prompts stay parked. Without it, a prompt the user steered into the turn
   * they stopped is admitted and then never promoted — it looks lost.
   * The server rejects `resume=1` with 400, so the value stays the word `true`.
   */
  interrupt(id, { resume = true } = {}) {
    const q = resume ? "?resume=true" : "";
    return this.request("POST", `/api/session/${id}/interrupt${q}`, undefined, { timeout: 15000 });
  }

  /**
   * The sessions this server process is draining right now.
   *
   * Answers `{ data: { [sessionID]: { type: "running" } } }`; a session absent
   * from the map is inactive. This is the only reliable way to tell a turn that
   * ended while the socket was down from one that is still running, and it is
   * what the official client snapshots on every `server.connected`.
   */
  activeSessions() {
    return this.request("GET", "/api/session/active", undefined, { timeout: 8000 });
  }

  switchModel(id, model) {
    return this.request("POST", `/api/session/${id}/model`, { model });
  }

  switchAgent(id, agent) {
    return this.request("POST", `/api/session/${id}/agent`, { agent });
  }

  /* ------------------------------------------------------------------ *
   * Everything below mirrors routes in the server's OpenAPI document.
   * Sub-resources are location-scoped with `location[directory]=<path>`;
   * a JSON-encoded `location` is rejected by the query codec.
   * ------------------------------------------------------------------ */

  static located(directory) {
    return directory ? `location[directory]=${encodeURIComponent(directory)}` : "";
  }

  /** Files in the workspace, for @-mentions. Returns FileSystem.Entry[]. */
  async findFiles(query, { directory, type, limit = 40, signal } = {}) {
    const q = new URLSearchParams({ query, limit: String(limit) });
    if (type) q.set("type", type);
    const loc = Api.located(directory);
    const path = `/api/fs/find?${q}${loc ? "&" + loc : ""}`;
    const res = await this.request("GET", path, undefined, { signal, timeout: 20000 });
    return res?.data ?? [];
  }

  /** One directory level: [{ path, type: "file" | "directory" }]. */
  async listDir(path = ".", { directory } = {}) {
    const q = new URLSearchParams({ path });
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/fs/list?${q}${loc ? "&" + loc : ""}`, undefined, {
      timeout: 20000,
    });
    return res?.data ?? [];
  }

  /** Raw text of one file (used to preview a mention). */
  async readFile(relativePath, { directory } = {}) {
    const loc = Api.located(directory);
    const clean = String(relativePath).split("/").map(encodeURIComponent).join("/");
    return this.requestText(`/api/fs/read/${clean}${loc ? "?" + loc : ""}`);
  }

  /** Files this session changed: FileDiff.Info[] with a unified patch each. */
  async sessionDiff(id) {
    const res = await this.request("GET", `/api/session/${id}/diff`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  /** The message window currently sent to the model. */
  async sessionContext(id) {
    const res = await this.request("GET", `/api/session/${id}/context`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  /** Branch a session; `before` forks up to (not including) that message. */
  async forkSession(id, before) {
    return this.request("POST", `/api/session/${id}/fork`, before ? { before } : {});
  }

  /** Summarise the conversation so far into fresh context. */
  async compactSession(id, { delivery } = {}) {
    return this.request("POST", `/api/session/${id}/compact`, delivery ? { delivery } : {}, { timeout: 120000 });
  }

  /**
   * OpenCode's undo. Staging a message rewinds the transcript and restores the
   * files touched since it; committing keeps the rewind, clearing drops it.
   */
  async stageRevert(id, messageID, files = false) {
    const res = await this.request("POST", `/api/session/${id}/revert/stage`, { messageID, files });
    return res?.data ?? null;
  }

  commitRevert(id) {
    return this.request("POST", `/api/session/${id}/revert/commit`);
  }

  clearRevert(id) {
    return this.request("DELETE", `/api/session/${id}/revert`);
  }

  /** Mark the session read up to an idle watermark (Session.Info.time.idle). */
  viewSession(id, idle) {
    // The route validates `idle` as a number ("Expected number at [\"idle\"]").
    return this.request("POST", `/api/session/${id}/view`, { idle: Number(idle) || Date.now() });
  }

  /** Run a shell command through the session, like a `!cmd` prompt. */
  runShell(id, command) {
    return this.request("POST", `/api/session/${id}/shell`, { command }, { timeout: 120000 });
  }

  async skills({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/skill${loc ? "?" + loc : ""}`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  /** Load a skill into the running session. */
  activateSkill(id, skillID) {
    return this.request("POST", `/api/experimental/session/${id}/skill`, { id: skillID });
  }

  async references({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/reference${loc ? "?" + loc : ""}`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  async mcpServers({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/mcp${loc ? "?" + loc : ""}`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  async providers({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/provider${loc ? "?" + loc : ""}`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  /** "Always allow" rules the user has saved, newest first. */
  async savedPermissions(projectID) {
    const q = projectID ? `?projectID=${encodeURIComponent(projectID)}` : "";
    const res = await this.request("GET", `/api/permission/saved${q}`, undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  removeSavedPermission(id) {
    return this.request("DELETE", `/api/permission/saved/${id}`);
  }

  /** Checked-out worktrees for a project. */
  async worktrees(projectID) {
    const res = await this.request("GET", `/api/worktree?projectID=${encodeURIComponent(projectID)}`, undefined, {
      timeout: 20000,
    });
    return res?.data ?? res ?? [];
  }

  async defaultModel({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/model/default${loc ? "?" + loc : ""}`, undefined, { timeout: 20000 });
    return res?.data ?? null;
  }

  /** Usage rollup across sessions (experimental). */
  async stats({ from, to, timezone } = {}) {
    const q = new URLSearchParams();
    if (from) q.set("from", String(from));
    if (to) q.set("to", String(to));
    if (timezone) q.set("timezone", timezone);
    const res = await this.request("GET", `/api/experimental/session/stats?${q}`, undefined, { timeout: 20000 });
    return res?.data ?? null;
  }

  permissions(id) {
    return this.request("GET", `/api/session/${id}/permission`);
  }

  replyPermission(id, requestID, decision, message) {
    return this.request("POST", `/api/session/${id}/permission/${requestID}/reply`, {
      decision,
      ...(message ? { message } : {}),
    });
  }

  /* ------------------------------------------------------------------ forms
   * The server pauses a turn and asks through a form (the "question" tool, and
   * external fields). A client that ignores forms leaves that turn stuck, so
   * these three calls are the difference between a working question tool and a
   * conversation that never continues.
   *
   *   GET    /api/form / /api/session/{id}/form
   *   POST   /api/session/{id}/form/{formID}/reply   { answer: { key: value } }
   *   DELETE /api/session/{id}/form/{formID}
   */

  async forms(sessionID = null, { directory } = {}) {
    const loc = sessionID ? "" : Api.located(directory);
    const path = sessionID ? `/api/session/${sessionID}/form` : "/api/form";
    const res = await this.request("GET", `${path}${loc ? "?" + loc : ""}`, undefined, { timeout: 15000 });
    return res?.data ?? [];
  }

  replyForm(sessionID, formID, answer) {
    return this.request("POST", `/api/session/${sessionID}/form/${formID}/reply`, { answer });
  }

  cancelForm(sessionID, formID) {
    return this.request("DELETE", `/api/session/${sessionID}/form/${formID}`);
  }

  /* ------------------------------------------------------------------ inbox
   * Every prompt lands in the session inbox first. "steer" joins the run that is
   * already going, "queue" waits for it to finish, and the inbox is the only way
   * to see or cancel what is waiting.
   */

  async inbox(sessionID) {
    const res = await this.request("GET", `/api/session/${sessionID}/inbox`, undefined, { timeout: 15000 });
    return res?.data ?? [];
  }

  setInboxDelivery(sessionID, inboxID, delivery) {
    return this.request("PATCH", `/api/session/${sessionID}/inbox/${inboxID}`, { delivery });
  }

  cancelInbox(sessionID, inboxID) {
    return this.request("DELETE", `/api/session/${sessionID}/inbox/${inboxID}`);
  }

  /* ------------------------------------------------ provider authentication
   * The server already knows how to talk to each provider; Pocket only needs to
   * show the methods it offers and post the result. Keys never leave this device
   * except in the request body to the local server, and are never stored in the
   * client — the server owns credentials.
   *
   *   GET    /api/integration                          methods + connections
   *   POST   /api/integration/{id}/connect/key         { key, label, answer }
   *   POST   /api/integration/{id}/connect/oauth       { methodID, label, answer }
   *   GET    /api/integration/{id}/connect/oauth/{a}   attempt status
   *   POST   /api/integration/{id}/connect/oauth/{a}/complete  { code }
   *   DELETE /api/integration/{id}/connect/oauth/{a}   cancel
   *   POST   /api/integration/{id}/connect/command     { methodID, label }
   *   GET    /api/integration/{id}/connect/command/{a}  attempt status
   *   GET    /api/credential                            saved credentials
   *   POST   /api/credential                            { integrationID, value, ... }
   *   PATCH  /api/credential/{id}                       { label }
   *   DELETE /api/credential/{id}
   *   POST   /api/credential/{id}/activate
   */

  async integrations() {
    const res = await this.request("GET", "/api/integration", undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  /** One integration by id, with its connect methods and live connections. */
  async integration(id) {
    const res = await this.request("GET", `/api/integration/${encodeURIComponent(id)}`, undefined, { timeout: 20000 });
    return res?.data ?? res ?? null;
  }

  connectKey(id, key, { label, answer } = {}) {
    return this.request("POST", `/api/integration/${id}/connect/key`, { key, label, answer });
  }

  connectOAuth(id, methodID, { label, answer } = {}) {
    return this.request("POST", `/api/integration/${id}/connect/oauth`, { methodID, label, answer });
  }

  oauthAttempt(id, attemptID) {
    return this.request("GET", `/api/integration/${id}/connect/oauth/${attemptID}`, undefined, { timeout: 15000 });
  }

  completeOAuth(id, attemptID, code) {
    return this.request("POST", `/api/integration/${id}/connect/oauth/${attemptID}/complete`, { code });
  }

  cancelOAuth(id, attemptID) {
    return this.request("DELETE", `/api/integration/${id}/connect/oauth/${attemptID}`);
  }

  connectCommand(id, methodID, { label } = {}) {
    return this.request("POST", `/api/integration/${id}/connect/command`, { methodID, label });
  }

  commandAttempt(id, attemptID) {
    return this.request("GET", `/api/integration/${id}/connect/command/${attemptID}`, undefined, { timeout: 15000 });
  }

  async credentials() {
    const res = await this.request("GET", "/api/credential", undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  createCredential(input) {
    return this.request("POST", "/api/credential", input);
  }

  updateCredential(id, label) {
    return this.request("PATCH", `/api/credential/${id}`, { label });
  }

  deleteCredential(id) {
    return this.request("DELETE", `/api/credential/${id}`);
  }

  activateCredential(id) {
    return this.request("POST", `/api/credential/${id}/activate`);
  }

  /* ------------------------------------------------------------------- MCP
   * Listing already exists; these are the write paths. A server name is a path
   * segment, so it must be encoded once, not twice.
   */
  mcpConnect(server) {
    return this.request("POST", `/api/experimental/mcp/${encodeURIComponent(server)}/connect`, {}, { timeout: 60000 });
  }

  mcpDisconnect(server) {
    return this.request("POST", `/api/experimental/mcp/${encodeURIComponent(server)}/disconnect`, {}, { timeout: 30000 });
  }

  mcpAdd(server, config) {
    return this.request("PUT", `/api/experimental/mcp/${encodeURIComponent(server)}`, { config });
  }

  schedules(sessionID) {
    const q = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : "";
    return this.request("GET", `/api/experimental/schedule${q}`);
  }

  createSchedule(payload) {
    return this.request("POST", "/api/experimental/schedule", payload);
  }

  pauseSchedule(id) {
    return this.request("POST", `/api/experimental/schedule/${encodeURIComponent(id)}/pause`);
  }

  resumeSchedule(id) {
    return this.request("POST", `/api/experimental/schedule/${encodeURIComponent(id)}/resume`);
  }

  updateSchedule(id, patch) {
    return this.request("PATCH", `/api/experimental/schedule/${encodeURIComponent(id)}`, patch);
  }

  runScheduleNow(id) {
    return this.request("POST", `/api/experimental/schedule/${encodeURIComponent(id)}/run`, {}, { timeout: 60000 });
  }

  deleteSchedule(id) {
    return this.request("DELETE", `/api/experimental/schedule/${encodeURIComponent(id)}`);
  }

  /** Background shell, subagent, image, and video jobs (OpenCode v2.4.x-v2.6.4). */
  async jobs({ sessionID, status, kind } = {}) {
    const q = new URLSearchParams();
    if (sessionID) q.set("sessionID", sessionID);
    if (status) q.set("status", status);
    if (kind) q.set("kind", kind);
    const qs = q.toString();
    const res = await this.request("GET", `/api/experimental/job${qs ? "?" + qs : ""}`, undefined, { timeout: 15000 });
    return res?.data ?? [];
  }

  cancelJob(id) {
    return this.request("POST", `/api/experimental/job/${encodeURIComponent(id)}/cancel`, {}, { timeout: 15000 });
  }

  instructions(sessionID) {
    return this.request("GET", `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries`);
  }

  /** Plugins the server loaded. `/api/plugin/gui` is per plugin, not a list. */
  plugins() {
    return this.request("GET", "/api/plugin");
  }

  mcpRemove(server) {
    return this.request("DELETE", `/api/experimental/mcp/${encodeURIComponent(server)}`);
  }

  async mcpResources() {
    const res = await this.request("GET", "/api/mcp/resource", undefined, { timeout: 20000 });
    return res?.data ?? { resources: [], templates: [] };
  }

  /* ------------------------------------------------------- session plumbing */

  exportSession(sessionID, { sanitize = false } = {}) {
    return this.request(
      "GET",
      `/api/experimental/session/${sessionID}/export${sanitize ? "?sanitize=true" : ""}`,
      undefined,
      { timeout: 60000 }
    );
  }

  async vcsStatus({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/vcs/status${loc ? "?" + loc : ""}`, undefined, { timeout: 15000 });
    return res?.data ?? res ?? null;
  }

  async vcsBranch({ directory } = {}) {
    const loc = Api.located(directory);
    const res = await this.request("GET", `/api/vcs/branch${loc ? "?" + loc : ""}`, undefined, { timeout: 15000 });
    return res?.data ?? res ?? null;
  }

  async models() {
    const res = await this.request("GET", "/api/model", undefined, { timeout: 20000 });
    return res?.data ?? [];
  }

  async agents() {
    const res = await this.request("GET", "/api/agent");
    return res?.data ?? [];
  }

  async projects() {
    const res = await this.request("GET", "/api/project");
    if (Array.isArray(res)) return res;
    return res?.data ?? [];
  }

  async commands() {
    const res = await this.request("GET", "/api/command");
    return res?.data ?? [];
  }

  /**
   * Live event stream with a finite retry budget.
   *
   * onEvent({type, data, ...}), onStatus(status, info) where status is
   * "connecting" | "online" | "offline" | "failed". After `maxAttempts` the
   * loop stops asking and reports "failed": the UI shows a Retry button instead
   * of an invisible forever-loop. Coming back online resets the budget.
   *
   * Returns a stop() function with a retryNow() method.
   */
  streamEvents(onEvent, onStatus, { maxAttempts = 8 } = {}) {
    let stopped = false;
    let controller = null;
    let attempt = 0;
    let wake = null;
    let lastError = null;
    let running = false;

    const wait = (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          if (wake === done) wake = null;
          resolve();
        }
        wake = done;
      });

    const onNetwork = (event) => {
      if (stopped) return;
      if (event.type === "offline") {
        lastError = new ApiError("The device is offline", 0, null);
        try {
          controller?.abort();
        } catch {}
        onStatus?.("offline", { attempt, maxAttempts, error: lastError });
      } else {
        attempt = 0;
        wake?.();
      }
    };
    try {
      window.addEventListener("online", onNetwork);
      window.addEventListener("offline", onNetwork);
    } catch {}

    const loop = async () => {
      if (running) return;
      running = true;
      try {
        while (!stopped) {
          if (deviceOffline()) {
            onStatus?.("offline", { attempt, maxAttempts, error: new ApiError("The device is offline", 0, null) });
            await wait(1500);
            continue;
          }
        onStatus?.(attempt === 0 ? "connecting" : "reconnecting", { attempt, maxAttempts });
        controller = new AbortController();
        try {
          const res = await this.fetch(this.base + "/api/event", {
            headers: { authorization: this.authHeader, accept: "text/event-stream" },
            signal: controller.signal,
            credentials: "omit",
            cache: "no-store",
          });
          if (!res.ok || !res.body) throw new ApiError(`Event stream failed (${res.status})`, res.status);

          attempt = 0;
          lastError = null;
          onStatus?.("online", { attempt: 0, maxAttempts });
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf("\n\n")) !== -1) {
              const chunk = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const data = chunk
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trimStart())
                .join("\n");
              if (!data) continue;
              try {
                onEvent?.(JSON.parse(data));
              } catch {
                /* ignore malformed frames */
              }
            }
          }
          if (!stopped) throw new ApiError("Event stream closed", 0, null);
          } catch (err) {
            if (stopped) return;
            lastError = err;
            attempt += 1;
            if (attempt >= maxAttempts) {
              onStatus?.("failed", { attempt, maxAttempts, error: err });
              return;
            }
            onStatus?.("offline", { attempt, maxAttempts, error: err });
            // A phone that is offline should not burn the whole budget in five
            // seconds; wait for the online event when the system says so.
            if (!deviceOffline()) await wait(jitter(Math.min(12000, 500 * 2 ** Math.min(attempt, 4))));
            else await wait(1500);
          }
        }
      } finally {
        running = false;
      }
    };

    loop();
    const stop = () => {
      stopped = true;
      wake?.();
      try {
        controller?.abort();
      } catch {}
      try {
        window.removeEventListener("online", onNetwork);
        window.removeEventListener("offline", onNetwork);
      } catch {}
    };
    stop.retryNow = () => {
      if (stopped) return false;
      attempt = 0;
      if (running) wake?.();
      // A loop that already reported "failed" has to be restarted.
      else loop();
      return true;
    };
    return stop;
  }
}
