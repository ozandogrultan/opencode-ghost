// src/text.ts
var NO_SMALL_MODEL = "No default small model available; set /suggest model provider/model";
function isNoSmallModel(error) {
  return error instanceof Error && error.message === NO_SMALL_MODEL;
}
function selectSmallModel(models, providerID) {
  const available = models.filter((model) => model.providerID === providerID && model.enabled && model.status === "active" && isTextModel(model));
  for (const family of ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"]) {
    const model = available.find((model) => model.family === family);
    if (model)
      return { providerID: model.providerID, modelID: model.id };
  }
  return;
}
var CATALOG_TTL_MS = 5 * 60000;
var CATALOG_CACHE_LIMIT = 32;
function createCatalog(client, ttlMs = CATALOG_TTL_MS, now = Date.now, limit = CATALOG_CACHE_LIMIT) {
  const entries = new Map;
  return {
    async list(location, signal, fresh = false) {
      const key = JSON.stringify(location);
      const hit = entries.get(key);
      if (hit && !fresh && now() - hit.at < ttlMs)
        return { models: hit.models, cached: true };
      const result = await client.model.list({ location }, { signal });
      if (result.data.length > 0) {
        entries.delete(key);
        entries.set(key, { at: now(), models: result.data });
        if (entries.size > limit)
          entries.delete(entries.keys().next().value);
      } else if (fresh) {
        entries.delete(key);
      }
      return { models: result.data, cached: false };
    },
    clear: () => entries.clear()
  };
}
function directCatalog(client) {
  return {
    async list(location, signal) {
      return { models: (await client.model.list({ location }, { signal })).data, cached: false };
    },
    clear() {}
  };
}
async function resolveSmallModel(client, location, signal, session, catalog = directCatalog(client)) {
  const attempt = async (fresh) => {
    let cached = false;
    try {
      return { model: await resolveFromCatalog(client, location, signal, session, async (...args) => {
        const listed = await catalog.list(args[0], args[1], fresh);
        cached = listed.cached;
        return listed.models;
      }) };
    } catch (error) {
      if (cached && isNoSmallModel(error) && !signal.aborted)
        return;
      throw error;
    }
  };
  const first = await attempt(false);
  return first ? first.model : (await attempt(true))?.model;
}
async function resolveFromCatalog(client, location, signal, session, models) {
  if (signal.aborted)
    return;
  const agents = await client.agent.list({ location }, { signal });
  if (signal.aborted)
    return;
  const configured = agents.data.find((agent) => agent.id === "title")?.model;
  let providerID = session?.model?.providerID ?? (session?.agent ? agents.data.find((agent) => agent.id === session.agent)?.model?.providerID : undefined);
  if (configured?.variant)
    return { providerID: configured.providerID, modelID: configured.id, variant: configured.variant };
  if (!configured && !providerID) {
    const primary = await client.model.default({ location }, { signal });
    if (signal.aborted)
      return;
    providerID = primary.data?.providerID;
  }
  const catalog = await models(location, signal);
  if (signal.aborted)
    return;
  if (configured) {
    const info = catalog.find((model) => model.providerID === configured.providerID && model.id === configured.id);
    return withLowEffortVariant({ providerID: configured.providerID, modelID: configured.id }, info);
  }
  if (catalog.length === 0)
    return;
  providerID ??= catalog.find((model) => model.enabled && isTextModel(model))?.providerID;
  if (!providerID)
    throw new Error(NO_SMALL_MODEL);
  const model = selectSmallModel(catalog, providerID);
  if (!model)
    throw new Error(NO_SMALL_MODEL);
  return withLowEffortVariant(model, catalog.find((info) => info.providerID === model.providerID && info.id === model.modelID));
}
async function resolveExplicitModel(client, location, signal, model, catalog = directCatalog(client)) {
  if (signal.aborted)
    return;
  const { literalID, ...spec } = model;
  if (spec.variant && !literalID)
    return spec;
  try {
    let listed = await catalog.list(location, signal);
    if (signal.aborted)
      return;
    const find = (id) => listed.models.find((info) => info.providerID === spec.providerID && info.id === id);
    if (literalID && listed.cached && !find(literalID) && !find(spec.modelID)?.variants.some(({ id }) => id === spec.variant)) {
      listed = await catalog.list(location, signal, true);
      if (signal.aborted)
        return;
    }
    if (literalID) {
      const literal = find(literalID);
      if (literal)
        return withLowEffortVariant({ providerID: spec.providerID, modelID: literalID }, literal);
      return spec;
    }
    return withLowEffortVariant(spec, find(spec.modelID));
  } catch {
    return signal.aborted ? undefined : spec;
  }
}
async function catalogLists(catalog, location, model, signal) {
  const { models } = await catalog.list(location, signal, true);
  if (models.length === 0)
    return;
  return models.some((info) => info.providerID === model.providerID && info.id === model.modelID && info.enabled !== false);
}
var LOW_EFFORT_VARIANTS = ["none", "minimal", "low"];
function withLowEffortVariant(model, info) {
  const variant = LOW_EFFORT_VARIANTS.find((id) => info?.variants.some((item) => item.id === id));
  return variant ? { ...model, variant } : model;
}
function isTextModel(model) {
  const text = (items) => items.some((item) => item.startsWith("text"));
  return text(model.capabilities.input) && text(model.capabilities.output);
}
function parseModel(spec) {
  if (!spec || /\s/.test(spec))
    return;
  const index = spec.indexOf("/");
  if (index <= 0 || index === spec.length - 1)
    return;
  const providerID = spec.slice(0, index);
  const rest = spec.slice(index + 1);
  const at = rest.lastIndexOf("@");
  if (at < 0)
    return { providerID, modelID: rest };
  const variant = rest.slice(at + 1);
  if (variant.includes("/"))
    return { providerID, modelID: rest };
  if (!variant)
    return;
  if (at === 0)
    return { providerID, modelID: rest };
  return { providerID, modelID: rest.slice(0, at), variant, literalID: rest };
}
function modelKey(model) {
  return JSON.stringify([model.providerID, model.modelID, model.variant ?? null]);
}
var segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
function graphemeLength(text) {
  return graphemes(text).length;
}
function graphemes(text) {
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : [...text];
}
function collapse(text) {
  return text.replace(/\s+/g, " ").trim();
}
function clip(text, max) {
  const value = collapse(text);
  const points = [...value];
  if (points.length <= max)
    return value;
  return points.slice(0, max - 1).join("").trimEnd() + "…";
}
function clipTail(text, max) {
  const value = collapse(text);
  const points = [...value];
  if (points.length <= max)
    return value;
  return "…" + points.slice(points.length - (max - 1)).join("").trimStart();
}
function isNone(text) {
  return /^none(?:\.?$|[.:;!]+["'”’*_)]*\s|\s+[-–—]\s)/i.test(text.trim()) || /^[*_`\s]*NONE(?:[\s.,;:!?\-–—*`]|$)/.test(text);
}
function normalize(raw) {
  const first = raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (!first)
    return;
  const cleaned = first.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/^[`"'*\-_#\s]+/, "").replace(/^next user message:\s*/i, "").replace(/^[`"'*\-_#\s]+/, "").replace(/[`"'*_#\s]+$/, "").replace(/`+/g, "").trim();
  if (!cleaned || isNone(cleaned))
    return;
  return cleaned;
}
var sentences = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : undefined;
var FALSE_SENTENCE_END = /(?:(?:^|\s)\d+|(?<!\p{L})(?:\p{L}|dr|mr|mrs|ms|prof|inc|vs))\.$/iu;
function fitSentences(text, maxChars) {
  if (graphemeLength(text) <= maxChars)
    return text;
  let fitted;
  for (const { index, segment } of sentences?.segment(text) ?? []) {
    const kept = text.slice(0, index + segment.length).trimEnd();
    if (graphemeLength(kept) > maxChars)
      break;
    if (!FALSE_SENTENCE_END.test(kept))
      fitted = kept;
  }
  return fitted;
}
function isEcho(suggestion, previous) {
  const strip = (value) => value.replace(/\s+/g, " ").trim().toLowerCase().replace(/[.!?,;:]+$/, "");
  const next = strip(suggestion);
  const last = strip(previous);
  if (!next || !last)
    return false;
  if (next === last)
    return true;
  if (next.length >= 12 && last.includes(next))
    return true;
  if (last.length >= 12 && next.includes(last))
    return true;
  return false;
}
function interpretReply(raw, previous, maxChars) {
  if (!raw)
    return { outcome: "empty" };
  const reply = normalize(raw);
  if (!reply) {
    const none = isNone(raw.trim().split(/\r?\n/)[0] ?? "");
    return { outcome: "empty", ...none ? {} : { chars: graphemeLength(raw) } };
  }
  const text = fitSentences(reply, maxChars);
  if (!text)
    return { outcome: "too-long", chars: graphemeLength(reply) };
  if (isNone(text))
    return { outcome: "empty" };
  const chars = graphemeLength(text);
  return isEcho(text, previous) ? { outcome: "echo", chars } : { outcome: "ok", chars, text };
}

// src/diagnostics.ts
var MAX_ERROR_DETAIL = 300;
var DIAGNOSTIC_HISTORY_LIMIT = 20;
function createDiagnostics(limit = DIAGNOSTIC_HISTORY_LIMIT, now = Date.now) {
  const entries = [];
  return {
    record(input) {
      const entry = { ...input, at: now() };
      entries.push(entry);
      if (entries.length > limit)
        entries.splice(0, entries.length - limit);
      return entry;
    },
    list() {
      return [...entries].reverse();
    }
  };
}
function modelLabel(model) {
  return `${model.providerID}/${model.modelID}${model.variant ? `@${model.variant}` : ""}`;
}
function errorDetail(error) {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : error === undefined || error === null ? "" : String(error);
  return clip(text, MAX_ERROR_DETAIL) || "unknown error";
}

// src/errors.ts
var TAG_KINDS = [
  [/ModelNotFound|ProviderNotFound/i, "not-found"],
  [/ModelUnavailable/i, "unavailable"],
  [/UnsupportedModel|ModelUnsupported/i, "unsupported"]
];
var MESSAGE_KINDS = [
  [/^Model not found:/, "not-found"],
  [/^Model unavailable:/, "unavailable"],
  [/\bis an? [\w-]+ model, not an? [\w-]+ model\b/i, "unsupported"]
];
var MAX_LAYERS = 8;
function layers(error) {
  const seen = new Set;
  const found = [];
  const queue = [error];
  while (queue.length > 0 && found.length < MAX_LAYERS) {
    const next = queue.shift();
    if (next === null || typeof next !== "object" || seen.has(next))
      continue;
    seen.add(next);
    const layer = next;
    found.push(layer);
    for (const key of ["cause", "error", "data", "body", "response"])
      queue.push(layer[key]);
  }
  return found;
}
function match(text, table) {
  return typeof text === "string" ? table.find(([pattern]) => pattern.test(text))?.[1] : undefined;
}
function isProviderRequestError(error) {
  return layers(error).some((layer) => [layer._tag, layer.name].some((tag) => typeof tag === "string" && /ProviderRequest/.test(tag)));
}
function modelErrorKind(error) {
  const all = layers(error);
  for (const layer of all) {
    const kind = match(layer._tag, TAG_KINDS) ?? match(layer.name, TAG_KINDS);
    if (kind)
      return kind;
  }
  for (const layer of all) {
    const kind = match(layer.message, MESSAGE_KINDS);
    if (kind)
      return kind;
  }
  return;
}
function fallbackReason(error, now) {
  const all = layers(error);
  if (all.some(({ reason }) => reason === "content_filter" || reason === "invalid_request"))
    return;
  const status = all.map((layer) => Number(layer.statusCode ?? layer.status)).filter(Number.isFinite);
  const text = all.flatMap((layer) => [layer.code, layer.name, layer._tag, layer.message, layer.type, layer.reason]).filter((value) => typeof value === "string").join(" ").replace(/[_-]/g, " ");
  const kind = modelErrorKind(error);
  const quota = status.includes(402) || /insufficient quota|quota (?:has been )?(?:exceeded|exhausted)|exceeded your (?:current )?quota|out of credits|insufficient (?:credits|balance)|usage limit|billing hard limit/i.test(text);
  if (quota || status.includes(429) || /rate ?limit|too many requests/i.test(text)) {
    const reason = quota ? "quota" : "rate limited";
    for (const layer of all) {
      if (typeof layer.retryAfterMs === "number" && Number.isFinite(layer.retryAfterMs) && layer.retryAfterMs > 0)
        return { reason, ms: layer.retryAfterMs };
      const headers = layer.headers ?? layer.responseHeaders;
      const value = headers instanceof Headers ? headers.get("retry-after") : headers && typeof headers === "object" ? Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1] : undefined;
      if (value == null)
        continue;
      const ms = /^\d+$/.test(String(value)) ? Number(value) * 1000 : Date.parse(String(value)) - now;
      if (Number.isFinite(ms) && ms > 0)
        return { reason, ms };
    }
    return { reason, ms: quota ? 900000 : 60000 };
  }
  if (kind === "not-found" || kind === "unsupported" || /model not found|unsupported model/i.test(text))
    return { reason: kind ?? "missing or unsupported", ms: 600000 };
  if (status.some((s) => s === 401 || s === 403) || /unauthorized|forbidden|permission denied|access denied|do not have access|invalid api key|authentication/i.test(text))
    return { reason: "access denied", ms: 600000 };
  if (kind === "unavailable" || status.some((s) => s === 408 || s >= 500 && s < 600) || /timeout|timed out|overloaded|service ?unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(text))
    return { reason: "unavailable", ms: 30000 };
  return;
}
var HINT = "Use /suggest model provider/model to select an available model.";

class SuggestionModelError extends Error {
  kind;
  model;
  constructor(kind, model, cause) {
    const label = `${model.providerID}/${model.modelID}`;
    super(kind === "not-found" ? `Suggestion model ${label} was not found. ${HINT}` : kind === "unsupported" ? `Suggestion model ${label} does not support text generation. ${HINT}` : `Suggestions unavailable for ${label}: ${clip(errorDetail(cause), 200)}`, { cause });
    this.kind = kind;
    this.model = model;
    this.name = "SuggestionModelError";
  }
}

// src/stateless.ts
var MODEL_UNAVAILABLE_RETRY_MS = [1000, 2000, 4000, 8000];
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted)
      return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

class TimeoutError extends Error {
  name = "TimeoutError";
}
async function withTimeout(run, parent, ms) {
  const controller = new AbortController;
  const signal = AbortSignal.any([parent, controller.signal]);
  const timer = setTimeout(() => controller.abort(new TimeoutError("Operation timed out")), ms);
  let rejectCancelled;
  const cancelled = new Promise((_, reject) => {
    rejectCancelled = reject;
  });
  const onAbort = () => rejectCancelled(signal.reason);
  if (signal.aborted)
    onAbort();
  else
    signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([run(signal), cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
function createMissingModels(limit = 32) {
  const keys = new Set;
  return {
    at(scope) {
      const key = (model) => JSON.stringify([scope, modelKey(model)]);
      return {
        has: (model) => keys.has(key(model)),
        add(model) {
          keys.add(key(model));
          if (keys.size > limit)
            keys.delete(keys.values().next().value);
        },
        delete: (model) => {
          keys.delete(key(model));
        }
      };
    },
    clear: () => keys.clear()
  };
}
function generateOnce(client, prompt, model, signal) {
  const input = { prompt, model: { id: model.modelID, providerID: model.providerID, ...model.variant ? { variant: model.variant } : {} } };
  return client.generate.text(input, { signal });
}
async function generateSuggestion(client, prompt, model, signal, { onError, allowed = () => true, retryDelays = MODEL_UNAVAILABLE_RETRY_MS, listed, missing } = {}) {
  const stopped = () => signal.aborted || !allowed();
  try {
    if (stopped() || !model)
      return;
    const lookup = async () => listed ? await listed(model, signal).catch(() => {
      return;
    }) : undefined;
    for (let attempt = 0;; attempt++) {
      try {
        const { text } = await generateOnce(client, prompt, model, signal);
        missing?.delete(model);
        return text;
      } catch (error) {
        const kind = modelErrorKind(error);
        if (!kind) {
          if (!isProviderRequestError(error))
            throw error;
          if (attempt === 0 || attempt >= retryDelays.length)
            throw new SuggestionModelError("unavailable", model, error);
          await pause(retryDelays[attempt], signal);
          if (stopped())
            return;
          continue;
        }
        if (kind === "unsupported")
          throw new SuggestionModelError(kind, model, error);
        const exhausted = attempt >= retryDelays.length;
        if (exhausted || attempt === 0 && missing?.has(model)) {
          const known = await lookup();
          if (stopped())
            return;
          if (known === false) {
            missing?.add(model);
            throw new SuggestionModelError("not-found", model, error);
          }
          missing?.delete(model);
          if (exhausted)
            throw new SuggestionModelError("unavailable", model, error);
        }
        await pause(retryDelays[attempt], signal);
        if (stopped())
          return;
      }
    }
  } catch (error) {
    if (!signal.aborted)
      onError?.(error);
    return;
  }
}

// src/fallback.ts
var locationKey = (location) => JSON.stringify(location) ?? "undefined";
var keyOf = (location, model) => JSON.stringify([locationKey(location), modelKey(model)]);
function createFallbacks(now = Date.now, attemptMs = 5000, budgetMs = 15000) {
  const cooldowns = new Map;
  const cool = (key, entry) => {
    cooldowns.delete(key);
    cooldowns.set(key, entry);
    if (cooldowns.size > 64)
      cooldowns.delete(cooldowns.keys().next().value);
  };
  return {
    clear: () => cooldowns.clear(),
    resetModel(location, model) {
      cooldowns.delete(keyOf(location, model));
    },
    snapshot(location, at = now()) {
      const scope = locationKey(location);
      const statuses = [];
      for (const [key, entry] of cooldowns) {
        if (entry.until <= at) {
          cooldowns.delete(key);
          continue;
        }
        if (entry.location !== scope)
          continue;
        statuses.push({ model: entry.model, remainingMs: entry.until - at });
      }
      return statuses;
    },
    async generate(location, candidates, signal, allowed, run, skipped, resolve, retryDelays = []) {
      const deadline = now() + budgetMs;
      for (let round = 0;; round++) {
        const seen = new Set;
        const missing = new Map;
        for (const candidate of candidates) {
          if (signal.aborted || !allowed())
            return;
          if (deadline - now() <= 0)
            break;
          const attemptEnd = Math.min(now() + attemptMs, deadline);
          const model = resolve ? await withTimeout((current) => resolve(candidate, current), signal, attemptEnd - now()).catch(() => {
            return;
          }) : candidate;
          if (signal.aborted || !allowed())
            return;
          if (!model) {
            skipped(candidate, "unresolved");
            continue;
          }
          const key = keyOf(location, model);
          if (seen.has(key))
            continue;
          seen.add(key);
          const cooling = cooldowns.get(key);
          if (cooling && cooling.until > now()) {
            skipped(model, "cooldown");
            continue;
          }
          cooldowns.delete(key);
          const remaining = attemptEnd - now();
          if (remaining <= 0) {
            skipped(model, "timeout");
            continue;
          }
          try {
            const text = await withTimeout((attemptSignal) => run(model, attemptSignal), signal, remaining);
            if (!signal.aborted && allowed())
              for (const [id, entry] of missing)
                cool(id, entry);
            return text;
          } catch (error) {
            if (signal.aborted || !allowed())
              return;
            const failure = fallbackReason(error, now());
            if (!failure)
              throw error;
            const entry = { until: now() + failure.ms, location: locationKey(location), model };
            if (failure.reason === "not-found")
              missing.set(key, entry);
            else
              cool(key, entry);
            skipped(model, failure.reason);
          }
        }
        const delay = retryDelays[round];
        if (missing.size === 0 || delay === undefined || delay >= deadline - now())
          break;
        await pause(delay, signal);
        if (signal.aborted || !allowed())
          return;
      }
      throw new Error("No suggestion model available. Check /suggest log for details.");
    }
  };
}

// src/keys.ts
var MODIFIERS = ["ctrl", "alt", "shift", "super", "hyper"];
var KEY_ALIASES = {
  control: "ctrl",
  meta: "alt",
  option: "alt",
  opt: "alt",
  cmd: "super",
  command: "super",
  win: "super",
  esc: "escape"
};
function canonicalKey(key) {
  const parts = key.trim().toLowerCase().split("+").map((part) => KEY_ALIASES[part] ?? part);
  const name = parts.pop() ?? "";
  return [...MODIFIERS.filter((modifier) => parts.includes(modifier)), name].join("+");
}
function isValidKey(key) {
  const parts = key.trim().toLowerCase().split("+").map((part) => part.trim());
  const name = parts.pop();
  return !!name && parts.every((part) => MODIFIERS.includes(KEY_ALIASES[part] ?? part));
}

// src/paths-browser.ts
function normalizePath(path) {
  const withSlashes = path.trim().replaceAll("\\", "/");
  const drive = /^[a-zA-Z]:\//.exec(withSlashes)?.[0] ?? "";
  const absolute = drive !== "" || withSlashes.startsWith("/");
  const rest = drive ? withSlashes.slice(drive.length) : withSlashes;
  const segments = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".")
      continue;
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..")
        segments.pop();
      else if (!absolute)
        segments.push(segment);
      continue;
    }
    segments.push(segment);
  }
  const body = segments.join("/");
  if (drive)
    return `${drive}${body}`;
  if (absolute)
    return `/${body}`;
  return body || ".";
}
var comparable = (path) => normalizePath(path).toLowerCase();
function isAbsolutePath(path) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}
function relativePath(from, to) {
  const a = comparable(from);
  const b = comparable(to);
  if (a === b)
    return "";
  const prefix = a.endsWith("/") ? a : `${a}/`;
  return b.startsWith(prefix) ? b.slice(prefix.length) : undefined;
}
function parseDisabledPaths(value) {
  if (value === undefined)
    return { paths: [], invalid: [] };
  if (!Array.isArray(value))
    return { paths: [], invalid: ["expected an array"] };
  const paths = [];
  const invalid = [];
  const seen = new Set;
  for (const [index, spec] of value.entries()) {
    if (typeof spec !== "string") {
      invalid.push(String(spec));
      continue;
    }
    const trimmed = spec.trim();
    if (!trimmed) {
      invalid.push(`disabledPaths[${index}]`);
      continue;
    }
    const normalized = normalizePath(trimmed);
    const key = comparable(normalized);
    if (seen.has(key))
      continue;
    seen.add(key);
    paths.push(normalized);
  }
  return { paths, invalid };
}
function isDisabledDirectory(directory, disabledPaths) {
  if (disabledPaths.length === 0)
    return false;
  if (!directory)
    return true;
  return disabledPaths.some((disabled) => {
    if (!isAbsolutePath(disabled))
      return relativePath(disabled, directory) !== undefined;
    return relativePath(disabled, directory) !== undefined;
  });
}

// src/options.ts
var DEFAULT_SYSTEM = [
  "You write the next message that the USER of a coding agent would send.",
  "Write what the user says AFTER the assistant's latest reply.",
  "",
  "Rules:",
  "- Move the conversation forward. Never repeat, quote, or paraphrase the user's own previous message.",
  "- Copy the tone, language and length of the user's earlier messages in the transcript, even when the assistant uses another language: short, direct, one line, plain text only.",
  '- If the assistant proposed a single next step or asked for approval, a brief affirmation such as "Yes." or "Go ahead." is best.',
  "- If the assistant offered options or recommended one, pick the recommended option, or the first one if none is recommended.",
  "- If the assistant asked a question the transcript answers, answer it briefly.",
  '- If the tool activity shows a failure that the assistant did not mention, the user asks about it, for example "did that last command fail?".',
  "- Never invent a question or a new task. An answered question with nothing left to do gets NONE.",
  "- If the work is finished and verified and the user mentioned a next step earlier in the transcript (commit, open the PR, or run the remaining checks), ask for that step now. Never add one they did not mention.",
  "- No markdown, no quotes, no backticks, no preamble.",
  "",
  "Examples:",
  "Assistant: I ran the tests - 13 passed, 0 failed.",
  "Next user message: great, thanks",
  "Assistant: That changes the hook contract. Want me to proceed?",
  "Next user message: yes, go ahead",
  "Assistant: Which model should the small tasks use?",
  "Next user message: the fast free one",
  "Assistant: I see two approaches. A (recommended) patches the parser; B rewrites the loader.",
  "Next user message: go with A",
  "Tool activity: edit ok, shell failed",
  "Assistant: The change is in.",
  "Next user message: did that last command fail?",
  "Assistant: The fix is in and verified. Anything else?",
  "Next user message: NONE",
  "",
  "Output exactly NONE when no reply is clearly right: the assistant only reported status with nothing pending, or the answer needs information only the user has."
].join(`
`);
var DEFAULTS = {
  enabled: true,
  acceptKeys: ["tab", "right"],
  maxChars: 120,
  idleDelayMs: 500,
  recentMessages: 10
};
var REMOVED_OPTION_KEYS = ["endpoint", "apiKey", "internalSessionMarkerDir", "argHints"];
function removedOptionKeys(raw) {
  if (!raw)
    return [];
  return REMOVED_OPTION_KEYS.filter((key) => key in raw);
}
function parseFallbackModels(value) {
  if (value === undefined)
    return { models: [], invalid: [] };
  if (!Array.isArray(value))
    return { models: [], invalid: ["expected an array"] };
  const models = [];
  const invalid = [];
  const seen = new Set;
  for (const [index, spec] of value.entries()) {
    const label = typeof spec === "string" ? spec.trim() : String(spec);
    const model = typeof spec === "string" ? parseModel(label) : undefined;
    if (!model) {
      invalid.push(label || `fallbackModels[${index}]`);
      continue;
    }
    const key = modelKey(model);
    if (!seen.has(key)) {
      seen.add(key);
      models.push(model);
    }
  }
  return { models, invalid };
}
function invalidFallbackModels(options) {
  return parseFallbackModels(options?.fallbackModels).invalid;
}
function invalidDisabledPaths(options, parseDisabledPaths2 = parseDisabledPaths) {
  return parseDisabledPaths2(options?.disabledPaths).invalid;
}
function resolveOptions(options, parseDisabledPaths2 = parseDisabledPaths) {
  const input = options ?? {};
  const maxChars = input.maxChars;
  const idleDelayMs = input.idleDelayMs;
  const recentMessages = input.recentMessages;
  const acceptKeys = Array.isArray(input.acceptKeys) ? [...new Set(input.acceptKeys.filter((key) => typeof key === "string" && key.trim() && isValidKey(key)).map(canonicalKey))] : [];
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : DEFAULTS.enabled,
    model: typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined,
    fallbackModels: parseFallbackModels(input.fallbackModels).models,
    disabledPaths: parseDisabledPaths2(input.disabledPaths).paths,
    acceptKeys: acceptKeys.length > 0 ? acceptKeys : [...DEFAULTS.acceptKeys],
    maxChars: typeof maxChars === "number" && Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULTS.maxChars,
    idleDelayMs: typeof idleDelayMs === "number" && Number.isFinite(idleDelayMs) && idleDelayMs >= 0 ? idleDelayMs : DEFAULTS.idleDelayMs,
    recentMessages: typeof recentMessages === "number" && Number.isInteger(recentMessages) && recentMessages > 0 ? recentMessages : DEFAULTS.recentMessages,
    system: typeof input.system === "string" && input.system.trim() ? input.system : DEFAULT_SYSTEM
  };
}
function suggestionModel(runtime, configured) {
  const spec = runtime ?? configured;
  if (spec === undefined)
    return;
  const model = parseModel(spec);
  if (!model)
    throw new Error("Invalid suggestion model; set /suggest model provider/model");
  return model;
}

// src/pipeline.ts
async function runGenerationPipeline(options) {
  const { client, prompt, primary, fallbacks, fallbackModels, location, signal, allowed } = options;
  if (fallbackModels.length === 0) {
    let failure;
    const raw = await generateSuggestion(client, prompt, primary, signal, {
      onError: (error) => {
        failure = error;
      },
      allowed,
      retryDelays: options.retryDelays,
      listed: options.listed,
      missing: options.missing
    });
    return { raw, model: primary, failure, skips: [] };
  }
  const skips = [];
  let model = primary;
  const candidates = primary ? [primary, ...fallbackModels] : fallbackModels;
  try {
    const raw = await fallbacks.generate(location, candidates, signal, allowed, async (resolved, current) => {
      model = resolved;
      return (await generateOnce(client, prompt, resolved, current)).text;
    }, (candidate, reason) => {
      const skip = `${modelLabel(candidate)}: ${reason}`;
      if (skips.length < 10 && !skips.includes(skip))
        skips.push(skip);
    }, (candidate, current) => candidate === primary ? Promise.resolve(primary) : options.resolveCandidate(candidate, current), options.retryDelays ?? MODEL_UNAVAILABLE_RETRY_MS);
    return { raw, model, skips };
  } catch (failure) {
    return { failure, model, skips };
  }
}

// src/transcript.ts
var MAX_MESSAGE_CHARS = 800;
var MAX_TRANSCRIPT_CHARS = 6000;
var MIN_USER_MESSAGES = 3;
var MAX_TOOLS = 8;
var MAX_TOOL_NAME_CHARS = 40;
var NESTED_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:/-]{0,63}$/;
function messageText(message) {
  if (message.type === "user" && "text" in message)
    return { role: "User", text: message.text };
  if (message.type === "assistant" && "content" in message) {
    const text = message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join(" ");
    return { role: "Assistant", text };
  }
  return;
}
function selectEntries(entries, limit) {
  const newest = entries.at(-1);
  if (!newest)
    return [];
  const users = entries.slice(0, -1).filter((entry) => entry.role === "User").slice(-MIN_USER_MESSAGES);
  const others = entries.slice(0, -1).filter((entry) => !users.includes(entry)).reverse();
  const kept = new Set([newest, ...users.reverse(), ...others].slice(0, limit));
  return entries.filter((entry) => kept.has(entry));
}
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
function silentNo(exit, content) {
  const first = Array.isArray(content) ? content[0] : undefined;
  return exit === 1 && isRecord(first) && typeof first.text === "string" && first.text === "(no output)";
}
function toolResult(name, status, metadata, content) {
  if (status === "error")
    return "failed";
  if (status !== "completed")
    return;
  const data = isRecord(metadata) ? metadata : {};
  if (name === "execute")
    return data.error === true ? "failed" : "ok";
  if (name !== "shell")
    return "ok";
  if (typeof data.signal === "string" || data.timeout === true || data.killed === true)
    return "failed";
  if (typeof data.exit !== "number" || silentNo(data.exit, content))
    return "ran";
  return data.exit === 0 ? "ok" : "failed";
}
function toolActivity(messages) {
  const results = new Map;
  const record = (name, status, metadata, content) => {
    const label = typeof name === "string" ? collapse(name) : "";
    const result = label && toolResult(label, status, metadata, content);
    if (!result)
      return;
    results.delete(label);
    results.set(label, result);
  };
  for (const message of messages.slice(messages.findLastIndex(({ type }) => type === "user") + 1)) {
    if (message.type !== "assistant" || !("content" in message))
      continue;
    for (const { type, name, state } of message.content) {
      if (type !== "tool" || !state)
        continue;
      const nested = name === "execute" && Array.isArray(state.metadata?.toolCalls) ? state.metadata.toolCalls.filter(isRecord) : [];
      for (const call of nested) {
        if (typeof call.tool === "string" && NESTED_TOOL_NAME.test(call.tool))
          record(call.tool, call.status, call.metadata);
      }
      if (nested.length === 0) {
        record(name, state.status, state.metadata, state.content);
      } else if (toolResult(name ?? "", state.status, state.metadata, state.content) === "ok") {
        results.delete("execute");
      } else {
        record(name, state.status, state.metadata, state.content);
      }
    }
  }
  if (results.size === 0)
    return;
  const recent = [...results].reverse();
  const kept = new Set([...recent.filter(([, result]) => result === "failed"), ...recent.filter(([, result]) => result !== "failed")].slice(0, MAX_TOOLS).map(([name]) => name));
  return `Tool activity: ${[...results].filter(([name]) => kept.has(name)).map(([name, result]) => `${clip(name, MAX_TOOL_NAME_CHARS)} ${result}`).join(", ")}`;
}
function buildTranscript(messages, recentMessages) {
  const entries = selectEntries(messages.map(messageText).filter((entry) => entry !== undefined && entry.text.trim() !== ""), recentMessages);
  if (entries.length === 0)
    return "";
  const lines = entries.map(({ role, text }) => ({
    role,
    text: `${role}: ${(role === "Assistant" ? clipTail : clip)(text, MAX_MESSAGE_CHARS)}`
  }));
  const activity = lines.at(-1)?.role === "Assistant" ? toolActivity(messages) : undefined;
  let size = lines.reduce((total, line) => total + line.text.length + 1, activity?.length ?? 0);
  while (size > MAX_TRANSCRIPT_CHARS && lines.length > 1) {
    const oldest = lines.slice(0, -1).findIndex(({ role }) => role === "Assistant");
    const [dropped] = lines.splice(Math.max(0, oldest), 1);
    size -= dropped.text.length + 1;
  }
  const text = lines.map((line) => line.text);
  if (activity)
    text.splice(-1, 0, activity);
  return `${text.join(`
`)}

Task: write the user's next message.`;
}
function lastUserText(messages) {
  for (let i = messages.length - 1;i >= 0; i--) {
    const message = messages[i];
    if (message.type === "user")
      return message.text;
  }
  return "";
}
function suggestionPrompt(system, transcript, maxChars) {
  return `${system}

${transcript}

Return one line of at most ${maxChars} characters. If no suggestion is appropriate, return NONE. Do not include explanations.`;
}

// src/gui/controller.ts
var REQUEST_TIMEOUT_SECONDS = 20;
var RPC_TIMEOUT_SECONDS = 30;
var LOOKUP_TIMEOUT_MS = 5000;
function sessionKey(session) {
  return `${session.serverId}
${session.id}`;
}
function statusOf(session) {
  return session.status ?? (session.busy ? "busy" : "idle");
}
function payload(response) {
  if (!response.ok)
    return;
  const body = response.json;
  if (body !== null && typeof body === "object" && "data" in body)
    return body.data;
  return body;
}
function messageID(message, index) {
  return typeof message.id === "string" && message.id ? message.id : `${message.type}:${index}`;
}
function lastTurnKey(messages) {
  let lastAssistant;
  for (let index = messages.length - 1;index >= 0; index--) {
    const message = messages[index];
    if (!message)
      continue;
    if (message.type === "assistant") {
      lastAssistant ??= messageID(message, index);
      continue;
    }
    if (message.type === "user")
      return `${messageID(message, index)}:${lastAssistant ?? ""}`;
  }
  return;
}
function eventSessionID(data) {
  if (!data || typeof data !== "object")
    return;
  const record = data;
  const id = record.sessionID ?? record.sessionId ?? record.id;
  return typeof id === "string" ? id : undefined;
}
function eventStatusType(data) {
  if (!data || typeof data !== "object")
    return;
  const status = data.status;
  if (!status || typeof status !== "object")
    return;
  const type = status.type;
  return typeof type === "string" ? type : undefined;
}
function createGuiController(ctx) {
  const sessions = ctx.GetService("Sessions");
  const server = ctx.GetService("Server");
  const composer = ctx.GetService("Composer");
  const toast = ctx.GetService("Toast");
  const opts = resolveOptions(ctx.options, parseDisabledPaths);
  const notify = (description, variant = "default") => toast.Show({ title: "Ghost", description, variant, duration: 8000 });
  const removed = removedOptionKeys(ctx.options);
  if (removed.length > 0)
    notify(`Unsupported options ignored: ${removed.join(", ")}`);
  const invalidFallbacks = invalidFallbackModels(ctx.options);
  if (invalidFallbacks.length > 0)
    notify(`Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`);
  const invalidPaths = invalidDisabledPaths(ctx.options, parseDisabledPaths);
  if (invalidPaths.length > 0)
    notify(`Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`);
  const fallbacks = createFallbacks();
  const missingModels = createMissingModels();
  const diagnostics = createDiagnostics();
  const turnKeys = new Map;
  let disposed = false;
  let warned = false;
  let timer;
  let controller;
  let runId = 0;
  let suggestion;
  let lastGhost;
  const currentSession = () => sessions.Routed();
  const currentKey = () => {
    const session = currentSession();
    return session ? sessionKey(session) : undefined;
  };
  const isCurrent = (session) => currentKey() === sessionKey(session);
  const isDisabledSession = (session) => opts.disabledPaths.length > 0 && isDisabledDirectory(session.directory, opts.disabledPaths);
  const canGenerate = (session) => !disposed && opts.enabled && !isDisabledSession(session) && isCurrent(session) && statusOf(session) === "idle";
  const syncGhost = () => {
    if (disposed)
      return;
    const session = currentSession();
    const current = suggestion;
    const ready = !!session && !!current && current.sessionKey === sessionKey(session) && statusOf(session) === "idle" && composer.Active() && !composer.Composing() && composer.Text() === "";
    const desired = ready ? current.text : undefined;
    if (desired === lastGhost)
      return;
    lastGhost = desired;
    try {
      if (desired)
        composer.SetGhostText(desired, { kind: "suggestion" });
      else
        composer.ClearGhostText();
    } catch (error) {
      notify(`Ghost display failed: ${errorDetail(error)}`, "error");
    }
  };
  const cancelPrediction = (clearSuggestion = true) => {
    clearTimeout(timer);
    timer = undefined;
    controller?.abort();
    controller = undefined;
    runId++;
    if (clearSuggestion)
      suggestion = undefined;
    syncGhost();
  };
  const warnGeneration = (error) => {
    if (warned)
      return;
    warned = true;
    const message = error instanceof SuggestionModelError || error instanceof Error && /^(No suggestion model|No default small model|Invalid suggestion model)/.test(error.message) ? error.message : "Suggestions unavailable. Configure a supported model in the Ghost plugin options.";
    notify(message, "error");
  };
  const fetchMessages = async (session) => {
    const response = await server.RequestAsync("GET", `/api/session/${server.EncodeUri(session.id)}/message?order=desc&limit=${Math.max(30, opts.recentMessages + 5)}`, undefined, { server: session.serverId, directory: session.directory, timeout: REQUEST_TIMEOUT_SECONDS });
    const data = payload(response);
    return Array.isArray(data) ? [...data].reverse() : [];
  };
  const fetchAgents = async (session) => {
    const response = await server.RequestAsync("GET", "/api/agent", undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout: REQUEST_TIMEOUT_SECONDS
    });
    const data = payload(response);
    return Array.isArray(data) ? data : [];
  };
  const fetchModels = async (session) => {
    const response = await server.RequestAsync("GET", "/api/model", undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout: REQUEST_TIMEOUT_SECONDS
    });
    const data = payload(response);
    return Array.isArray(data) ? data : [];
  };
  const generate = async (session, signal, run) => {
    if (!canGenerate(session))
      return;
    let model;
    let failure;
    let syncing = true;
    const started = Date.now();
    const stages = {};
    const note = (entry) => diagnostics.record(entry);
    try {
      const messages = await fetchMessages(session);
      if (signal.aborted || run !== runId || !canGenerate(session))
        return;
      const turnKey = lastTurnKey(messages);
      if (!turnKey || turnKeys.get(sessionKey(session)) === turnKey)
        return;
      turnKeys.set(sessionKey(session), turnKey);
      syncing = false;
      if (suggestion) {
        suggestion = undefined;
        syncGhost();
      }
      const transcript = buildTranscript(messages, opts.recentMessages);
      if (!transcript)
        return;
      const [agents, models] = await Promise.all([fetchAgents(session), fetchModels(session)]);
      if (signal.aborted || run !== runId || !canGenerate(session))
        return;
      const client = {
        model: {
          list: async () => ({ data: models }),
          default: async () => ({
            data: session.providerId && session.modelId ? models.find((item) => item.providerID === session.providerId && item.id === session.modelId) ?? null : null
          })
        },
        agent: { list: async () => ({ data: agents }) }
      };
      const catalog = createCatalog(client);
      const location = { directory: session.directory };
      const explicit = suggestionModel(undefined, opts.model);
      const modelStart = Date.now();
      model = await withTimeout((current) => explicit ? resolveExplicitModel(client, location, current, explicit, catalog) : resolveSmallModel(client, location, current, {
        ...session.providerId ? { model: { providerID: session.providerId } } : {},
        ...session.agent ? { agent: session.agent } : {}
      }, catalog), signal, LOOKUP_TIMEOUT_MS).catch((error) => {
        const timedOut = error instanceof TimeoutError;
        if (signal.aborted || !timedOut && !isNoSmallModel(error))
          throw error;
        if (!explicit && opts.fallbackModels.length === 0)
          throw error;
        if (!explicit)
          return;
        const { literalID: _, ...spec } = explicit;
        return spec;
      });
      stages.modelMs = Date.now() - modelStart;
      if (signal.aborted || run !== runId || !canGenerate(session))
        return;
      if (!model && opts.fallbackModels.length === 0) {
        note({ sessionID: session.id, outcome: "unavailable", detail: "model catalog is empty" });
        return;
      }
      const prompt = suggestionPrompt(opts.system, transcript, opts.maxChars);
      const generateClient = {
        generate: {
          text: async (input, requestOptions) => {
            if (requestOptions?.signal?.aborted)
              throw requestOptions.signal.reason ?? new Error("Aborted");
            const response = await server.RpcAsync("ghost", "generate", {
              prompt: input.prompt,
              model: {
                providerID: input.model.providerID,
                id: input.model.id,
                ...input.model.variant ? { variant: input.model.variant } : {}
              }
            }, { server: session.serverId, directory: session.directory, timeout: RPC_TIMEOUT_SECONDS });
            if (!response.ok) {
              const error = new Error(response.error ?? `Ghost RPC failed (HTTP ${response.status})`);
              error.statusCode = response.status;
              throw error;
            }
            const body = response.json;
            const text = body?.output?.text ?? body?.data?.text ?? body?.text;
            if (typeof text !== "string")
              throw new Error("Ghost RPC returned no text");
            return { text };
          }
        }
      };
      const generationStart = Date.now();
      const result = await runGenerationPipeline({
        client: generateClient,
        prompt,
        primary: model,
        fallbacks,
        fallbackModels: opts.fallbackModels,
        location,
        signal,
        allowed: () => canGenerate(session),
        resolveCandidate: (candidate, current) => resolveExplicitModel(client, location, current, candidate, catalog),
        listed: (selected, current) => catalogLists(catalog, location, selected, current),
        missing: missingModels.at(location)
      });
      stages.generationMs = Date.now() - generationStart;
      failure = result.failure;
      model = result.model ?? model;
      if (signal.aborted || run !== runId)
        return;
      if (failure)
        warnGeneration(failure);
      if (failure || !model || !result.raw) {
        note({
          sessionID: session.id,
          outcome: failure ? "error" : "empty",
          ...model ? { model: modelLabel(model) } : {},
          durationMs: Date.now() - started,
          stages,
          ...failure ? { detail: errorDetail(failure) } : {}
        });
        return;
      }
      const { text, ...outcome } = interpretReply(result.raw, lastUserText(messages), opts.maxChars);
      if (!text || !canGenerate(session)) {
        note({
          sessionID: session.id,
          outcome: text ? "aborted" : outcome.outcome,
          model: modelLabel(model),
          durationMs: Date.now() - started,
          stages
        });
        return;
      }
      suggestion = { sessionKey: sessionKey(session), sessionID: session.id, text, model: modelLabel(model) };
      note({ sessionID: session.id, ...outcome, model: modelLabel(model), durationMs: Date.now() - started, stages, chars: graphemeLength(text) });
      syncGhost();
    } catch (error) {
      if (signal.aborted) {
        note({ sessionID: session.id, outcome: "aborted", ...model ? { model: modelLabel(model) } : {} });
        return;
      }
      if (syncing) {
        if (!disposed)
          notify("Suggestions unavailable: session messages could not be loaded.", "error");
      } else
        warnGeneration(error);
      note({
        sessionID: session.id,
        outcome: isNoSmallModel(error) ? "unavailable" : "error",
        ...model ? { model: modelLabel(model) } : {},
        durationMs: Date.now() - started,
        stages,
        detail: errorDetail(error)
      });
    }
  };
  const predict = async (session) => {
    if (!canGenerate(session))
      return;
    cancelPrediction(false);
    const run = ++runId;
    const current = new AbortController;
    controller = current;
    try {
      await generate(session, current.signal, run);
    } finally {
      if (controller === current)
        controller = undefined;
    }
  };
  const schedulePrediction = (session) => {
    if (!canGenerate(session))
      return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      predict(session);
    }, opts.idleDelayMs);
  };
  const canAccept = (session = currentSession()) => {
    if (disposed || !session)
      return false;
    const current = suggestion;
    if (!current || current.sessionKey !== sessionKey(session))
      return false;
    if (statusOf(session) !== "idle" || !composer.Active() || composer.Text() !== "")
      return false;
    return true;
  };
  const accept = (requireFocus) => {
    const session = currentSession();
    if (!canAccept(session) || !session)
      return false;
    if (requireFocus && !composer.Focused())
      return false;
    const current = suggestion;
    if (!current)
      return false;
    try {
      composer.InsertText(current.text);
      composer.Focus();
      composer.ClearGhostText();
      lastGhost = undefined;
      suggestion = undefined;
      return true;
    } catch (error) {
      notify(`Ghost insert failed: ${errorDetail(error)}`, "error");
      return false;
    }
  };
  ctx.AddCommand({
    id: "accept",
    title: "Accept Ghost suggestion",
    description: "Fill the empty composer with the predicted next message",
    section: "prompt",
    bind: opts.acceptKeys[0] ?? "tab",
    editable: true,
    enabled: () => canAccept(sessions.Routed()),
    run: () => accept(true) ? undefined : false
  });
  const onExecutionStarted = (session) => {
    if (isCurrent(session))
      cancelPrediction();
  };
  sessions.RoutedChanged.Connect(() => {
    turnKeys.clear();
    cancelPrediction();
    syncGhost();
  });
  sessions.Changed.Connect((session) => {
    const routed = sessions.Routed();
    if (!routed || routed.id !== session.id || routed.serverId !== session.serverId)
      return;
    if (statusOf(routed) !== "idle") {
      cancelPrediction();
      return;
    }
    schedulePrediction(routed);
    syncGhost();
  });
  composer.TextChanged.Connect(() => syncGhost());
  composer.FocusChanged.Connect(() => syncGhost());
  server.OnEvent("session.", { server: "*" }).Connect((event) => {
    const session = sessions.Routed();
    if (!session || event.serverId !== session.serverId)
      return;
    if (eventSessionID(event.data) !== session.id)
      return;
    switch (event.type) {
      case "session.execution.started":
      case "session.compaction.started":
      case "session.revert.staged":
      case "session.revert.committed":
        onExecutionStarted(session);
        return;
      case "session.revert.cleared":
      case "session.execution.succeeded":
      case "session.execution.interrupted":
      case "session.execution.failed":
      case "session.compaction.ended":
      case "session.idle":
        schedulePrediction(session);
        return;
      case "session.status": {
        const type = eventStatusType(event.data);
        if (type === "busy")
          cancelPrediction();
        else if (type === "idle")
          schedulePrediction(session);
        return;
      }
      case "session.deleted":
        cancelPrediction();
        return;
    }
  });
  const dispose = () => {
    if (disposed)
      return;
    disposed = true;
    turnKeys.clear();
    cancelPrediction(false);
    suggestion = undefined;
    if (lastGhost !== undefined) {
      lastGhost = undefined;
      try {
        composer.ClearGhostText();
      } catch {}
    }
  };
  ctx.Disposing?.Connect(() => dispose());
  return { dispose };
}

// gui/init.ts
var plugin = require("@opencode/plugin");
module.exports = plugin.defineWindow((ctx) => {
  createGuiController(ctx);
});
