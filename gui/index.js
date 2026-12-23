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
var OUTCOME_LABELS = {
  ok: "ok",
  empty: "empty",
  "too-long": "too long",
  echo: "echo",
  unavailable: "no model",
  error: "error",
  aborted: "aborted",
  shown: "shown",
  hidden: "hidden"
};
function clockTime(at) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function formatDiagnostic(entry) {
  const parts = [clockTime(entry.at), OUTCOME_LABELS[entry.outcome], entry.model ?? "—"];
  if (entry.durationMs !== undefined)
    parts.push(`${entry.durationMs}ms`);
  if (entry.chars !== undefined)
    parts.push(`${entry.chars} chars`);
  const stages = [["sync", entry.stages?.syncMs], ["model", entry.stages?.modelMs], ["generation", entry.stages?.generationMs]];
  const timing = stages.filter(([, ms]) => ms !== undefined).map(([name, ms]) => `${name} ${ms}ms`).join(", ");
  const line = parts.join(" ") + (timing ? `
  ${timing}` : "");
  return entry.detail ? `${line}
  ${entry.detail}` : line;
}
function formatDiagnostics(entries) {
  if (entries.length === 0)
    return "No generation attempts recorded yet.";
  return entries.map(formatDiagnostic).join(`
`);
}
function createDisplayTracker(log, usage, onDebug) {
  let counted;
  let lastDisplay;
  let lastID;
  return {
    track(current) {
      if (!current) {
        counted = undefined;
        lastDisplay = undefined;
        lastID = undefined;
        return;
      }
      if (current.id !== lastID) {
        lastID = current.id;
        lastDisplay = undefined;
      }
      if (current.status === "shown" && counted !== current.id) {
        counted = current.id;
        usage.count(current.model, "shown");
      }
      if (current.status === lastDisplay)
        return;
      lastDisplay = current.status;
      const recorded = log.record({
        sessionID: current.sessionID,
        outcome: current.status === "shown" ? "shown" : "hidden",
        chars: current.chars,
        ...current.status === "shown" ? {} : { detail: current.status }
      });
      onDebug?.(recorded);
    }
  };
}
var USAGE_MODEL_LIMIT = 20;
function createUsage(limit = USAGE_MODEL_LIMIT) {
  const models = new Map;
  return {
    count(model, event) {
      const entry = models.get(model) ?? { shown: 0, accepted: 0 };
      entry[event]++;
      models.delete(model);
      models.set(model, entry);
      if (models.size > limit)
        models.delete(models.keys().next().value);
    },
    format() {
      if (models.size === 0)
        return "None shown yet.";
      return [...models].reverse().map(([model, { shown, accepted }]) => `${model} ${accepted}/${shown} accepted (${Math.round(accepted / shown * 100)}%)`).join(`
`);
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
function parseSuggestCommand(input) {
  const raw = input?.trim() ?? "";
  if (!raw)
    return { type: "toggle" };
  if (raw === "log")
    return { type: "log" };
  if (raw === "doctor")
    return { type: "doctor" };
  if (raw === "reset")
    return { type: "reset" };
  if (raw === "debug")
    return { type: "debug", value: undefined };
  const debug = /^debug\s+(on|off)$/.exec(raw);
  if (debug)
    return { type: "debug", value: debug[1] === "on" };
  const match = /^model\s+(\S+)$/.exec(raw);
  if (!match || match[1] !== "clear" && !parseModel(match[1]))
    return { type: "invalid" };
  return { type: "model", model: match[1] === "clear" ? undefined : match[1] };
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
function stableStringify(value) {
  if (Array.isArray(value))
    return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

// src/commands.ts
var INVALID_COMMAND = "Use /suggest, /suggest model provider/model[@variant], /suggest model clear, /suggest debug [on|off], /suggest log, /suggest doctor, or /suggest reset";
function formatRemaining(ms) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}
function createSuggestCommands(runtime) {
  let doctorController;
  const abortDoctor = () => {
    doctorController?.abort();
    doctorController = undefined;
  };
  const run = async (input) => {
    const command = parseSuggestCommand(input);
    if (command.type === "model") {
      abortDoctor();
      runtime.clearSuggestion();
      runtime.resetWarning();
      runtime.catalog.clear();
      runtime.missingModels.clear();
      runtime.fallbacks.clear();
      await runtime.state.update((draft) => {
        draft.model = command.model;
      });
      runtime.clearSuggestion();
      const current = runtime.state.get();
      runtime.toast(`Suggestion model: ${current.model ?? runtime.options.model ?? "OpenCode small default"}`);
      return;
    }
    if (command.type === "debug") {
      let next = false;
      await runtime.state.update((draft) => {
        next = command.value ?? draft.debug !== true;
        draft.debug = next;
      });
      runtime.toast(`Ghost debug: ${next ? "on" : "off"}`);
      return;
    }
    if (command.type === "doctor") {
      runtime.clearSuggestion();
      abortDoctor();
      const controller = new AbortController;
      doctorController = controller;
      runtime.toast("Checking suggestion models...");
      let lines;
      try {
        lines = await runtime.doctor(controller.signal);
      } catch (error) {
        lines = [`Model check failed: ${errorDetail(error)}`];
      }
      if (controller.signal.aborted)
        return;
      if (doctorController === controller)
        doctorController = undefined;
      await runtime.alert("Ghost — model check", lines.join(`
`));
      return;
    }
    if (command.type === "reset") {
      abortDoctor();
      runtime.clearSuggestion();
      runtime.catalog.clear();
      runtime.missingModels.clear();
      runtime.fallbacks.clear();
      runtime.resetWarning();
      runtime.toast("Suggestion retry state reset");
      return;
    }
    if (command.type === "log") {
      const state = runtime.state.get();
      const override = state.model ?? runtime.options.model;
      const configured = runtime.options.fallbackModels.length ? runtime.options.fallbackModels.map(modelLabel).join(" -> ") : "none";
      const cooling = runtime.fallbacks.snapshot(runtime.location()).map(({ model, remainingMs }) => `${modelLabel(model)} ${formatRemaining(remainingMs)}`);
      const summary = `suggestions ${state.enabled ? "on" : "off"}, debug ${state.debug === true ? "on" : "off"}, model ${override ?? "OpenCode small default"}
fallbacks ${configured}${cooling.length ? `; cooling ${cooling.join(", ")}` : ""}`;
      const message = `${summary}

Now
${runtime.live()}

Accepted since the plugin loaded
${runtime.usage.format()}

Display changes
${runtime.displayLog.list().length ? formatDiagnostics(runtime.displayLog.list()) : "None recorded yet."}

Generations
${formatDiagnostics(runtime.diagnostics.list())}`;
      await runtime.alert("Ghost — diagnostics", message);
      return;
    }
    if (command.type === "invalid") {
      runtime.toast(INVALID_COMMAND, "warning");
      return;
    }
    abortDoctor();
    runtime.clearSuggestion();
    let next = false;
    await runtime.state.update((draft) => {
      next = !draft.enabled;
      draft.enabled = next;
    });
    runtime.clearSuggestion();
    if (!next) {
      runtime.toast("Prompt suggestions: off");
      return;
    }
    runtime.toast("Prompt suggestions: on");
    runtime.catalog.clear();
    runtime.missingModels.clear();
    runtime.fallbacks.clear();
    runtime.onEnabled();
  };
  return { run, abortDoctor };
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

// src/doctor.ts
var DOCTOR_PROMPT = "Reply with OK.";
var DOCTOR_TIMEOUT_MS = 5000;
var DOCTOR_RETRY_MS = [250, 500, 1000];
async function checkModelAvailability(options) {
  const { opts, modelOverride, location, session, client, catalog, missingModels, fallbacks, signal, allowed, stop } = options;
  const timeoutMs = options.timeoutMs ?? DOCTOR_TIMEOUT_MS;
  const retryDelays = options.retryDelays ?? DOCTOR_RETRY_MS;
  let explicit;
  try {
    explicit = suggestionModel(modelOverride, opts.model);
  } catch (error) {
    return [`primary: ${errorDetail(error)}`];
  }
  const lines = ["Minimal check; no conversation transcript is sent."];
  const seen = new Set;
  const specs = [{ spec: explicit, role: "primary" }, ...opts.fallbackModels.map((spec) => ({ spec, role: "fallback" }))];
  let count = 0;
  for (const { spec, role } of specs) {
    if (signal.aborted || !allowed())
      return stop();
    const name = role === "primary" ? "primary" : `${modelLabel(spec)} (fallback)`;
    let resolved;
    let label = "";
    let started = 0;
    try {
      const text = await withTimeout(async (current) => {
        resolved = spec ? await resolveExplicitModel(client, location, current, spec, catalog) : await resolveSmallModel(client, location, current, session, catalog);
        if (!resolved || current.aborted || !allowed() || seen.has(modelKey(resolved)))
          return;
        seen.add(modelKey(resolved));
        label = `${++count}. ${modelLabel(resolved)} (${role})`;
        started = Date.now();
        let failed = false;
        let failure;
        const timed = {
          ...client,
          generate: {
            ...client.generate,
            text: (...args) => {
              started = Date.now();
              return client.generate.text(...args);
            }
          }
        };
        const missing = missingModels.at(location);
        const raw = await generateSuggestion(timed, DOCTOR_PROMPT, resolved, current, {
          onError: (error) => {
            failed = true;
            failure = error;
          },
          allowed,
          retryDelays,
          listed: (selected, lookupSignal) => catalogLists(catalog, location, selected, lookupSignal),
          missing: { has: missing.has, delete: missing.delete, add: () => {} }
        });
        if (failed)
          throw failure instanceof SuggestionModelError ? failure.cause : failure;
        if (current.aborted || !allowed())
          return;
        return raw ?? "";
      }, signal, timeoutMs);
      if (signal.aborted || !allowed())
        return stop();
      if (!resolved && role === "primary")
        lines.push(explicit ? "primary: not available in the model catalog" : "primary: no default small model resolved");
      if (text === undefined)
        continue;
      fallbacks.resetModel(location, resolved);
      lines.push(`${label}: ok${text.trim() ? "" : " (empty response)"} ${Date.now() - started}ms`);
    } catch (error) {
      if (signal.aborted || !allowed())
        return stop();
      lines.push(label ? `${label}: failed — ${errorDetail(error)}` : `${name}: ${role === "primary" ? "" : "failed — "}${errorDetail(error)}`);
    }
  }
  return lines;
}

// src/events.ts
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
function sessionEventAction(type, data) {
  switch (type) {
    case "session.execution.started":
    case "session.compaction.started":
      return { type: "cancel" };
    case "session.revert.staged":
    case "session.revert.committed":
      return { type: "revert" };
    case "session.revert.cleared":
      return { type: "revert-cleared" };
    case "session.deleted":
      return { type: "deleted" };
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.compaction.ended":
    case "session.compaction.failed":
    case "session.idle":
      return { type: "schedule" };
    case "session.status": {
      const status = eventStatusType(data);
      if (status === "busy")
        return { type: "cancel" };
      if (status === "idle")
        return { type: "schedule" };
      return { type: "ignore" };
    }
    default:
      return { type: "ignore" };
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
function lastTurnKey(messages) {
  let lastAssistant;
  for (let index = messages.length - 1;index >= 0; index--) {
    const message = messages[index];
    if (!message)
      continue;
    const id = typeof message.id === "string" && message.id ? message.id : `${String(message.type)}:${index}`;
    if (message.type === "assistant") {
      lastAssistant ??= id;
      continue;
    }
    if (message.type === "user")
      return `${id}:${lastAssistant ?? ""}`;
  }
  return;
}
function createTurnTracker(limit = 1024) {
  const turns = new Map;
  return {
    claim(sessionID, messages) {
      const key = lastTurnKey(messages);
      if (!key || turns.get(sessionID) === key)
        return false;
      turns.set(sessionID, key);
      if (turns.size > limit)
        turns.delete(turns.keys().next().value);
      return true;
    },
    clear(sessionID) {
      if (sessionID === undefined)
        turns.clear();
      else
        turns.delete(sessionID);
    }
  };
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

// src/generation.ts
var LOOKUP_TIMEOUT_MS = 5000;
async function runSuggestion(options) {
  const {
    sessionID,
    location,
    session,
    opts,
    modelOverride,
    client,
    catalog,
    fallbacks,
    missingModels,
    signal,
    allowed,
    loadMessages,
    claimTurn,
    record,
    warnGeneration,
    warnSync,
    onIneligible,
    onNewTurn
  } = options;
  if (!allowed())
    return {};
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const stages = {};
  const measure = async (stage, run) => {
    const start = Date.now();
    try {
      return await run();
    } finally {
      stages[stage] = Date.now() - start;
    }
  };
  const skips = [];
  const noteGeneration = (entry) => record({
    ...entry,
    detail: [...skips, entry.detail].filter(Boolean).join("; ") || undefined,
    sessionID,
    durationMs: elapsed(),
    stages: { ...stages }
  });
  const ineligible = () => {
    onIneligible?.();
    if (!signal.aborted)
      noteGeneration({ outcome: "aborted", ...model ? { model: modelLabel(model) } : {} });
    return {};
  };
  let model;
  let failure;
  let syncing = true;
  try {
    const messages = await measure("syncMs", loadMessages);
    syncing = false;
    if (signal.aborted)
      return {};
    if (!allowed())
      return ineligible();
    if (claimTurn && !claimTurn(messages))
      return {};
    onNewTurn?.();
    const transcript = buildTranscript(messages, opts.recentMessages);
    if (!transcript)
      return {};
    const explicit = suggestionModel(modelOverride, opts.model);
    model = await measure("modelMs", () => withTimeout((current) => explicit ? resolveExplicitModel(client, location, current, explicit, catalog) : resolveSmallModel(client, location, current, session, catalog), signal, options.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS).catch((error) => {
      const timedOut = error instanceof TimeoutError;
      if (signal.aborted || !timedOut && !isNoSmallModel(error))
        throw error;
      if (!explicit && opts.fallbackModels.length === 0)
        throw error;
      if (timedOut)
        skips.push("primary model lookup timed out");
      if (!explicit)
        return;
      const { literalID: _, ...spec } = explicit;
      return spec;
    }));
    if (signal.aborted)
      return {};
    if (!allowed())
      return ineligible();
    if (!model && opts.fallbackModels.length === 0) {
      noteGeneration({ outcome: "unavailable", detail: "model catalog is empty" });
      return {};
    }
    const prompt = suggestionPrompt(opts.system, transcript, opts.maxChars);
    const primary = model;
    if (!primary)
      skips.push("no default model");
    const result = await measure("generationMs", () => runGenerationPipeline({
      client,
      prompt,
      primary,
      fallbacks,
      fallbackModels: opts.fallbackModels,
      location,
      signal,
      allowed,
      resolveCandidate: (candidate, current) => resolveExplicitModel(client, location, current, candidate, catalog),
      retryDelays: options.retryDelays,
      listed: (selected, current) => catalogLists(catalog, location, selected, current),
      missing: missingModels.at(location)
    }));
    skips.push(...result.skips);
    failure = result.failure;
    model = result.model ?? primary;
    if (signal.aborted)
      return {};
    if (failure)
      warnGeneration(failure);
    if (failure) {
      const modelError = failure instanceof SuggestionModelError ? failure : undefined;
      noteGeneration({
        outcome: modelError && modelError.kind !== "unavailable" ? "unavailable" : "error",
        ...model ? { model: modelLabel(model) } : {},
        detail: errorDetail(modelError ? modelError.cause : failure)
      });
      return {};
    }
    if (!model)
      return {};
    if (!allowed())
      return ineligible();
    const { text, ...outcome } = interpretReply(result.raw, lastUserText(messages), opts.maxChars);
    if (!allowed())
      return ineligible();
    if (!text) {
      noteGeneration({ ...outcome, model: modelLabel(model) });
      return {};
    }
    noteGeneration({ ...outcome, model: modelLabel(model), chars: graphemeLength(text) });
    return { suggestion: { sessionID, text, model: modelLabel(model) } };
  } catch (error) {
    if (signal.aborted)
      return {};
    if (syncing)
      warnSync();
    else
      warnGeneration(error);
    noteGeneration({
      outcome: isNoSmallModel(error) ? "unavailable" : "error",
      ...model ? { model: modelLabel(model) } : {},
      detail: errorDetail(error)
    });
    return {};
  } finally {
    if (signal.aborted)
      noteGeneration({ outcome: "aborted", ...model ? { model: modelLabel(model) } : {} });
  }
}

// src/state.ts
function initialGhostState(opts) {
  return { enabled: opts.enabled, model: undefined, debug: false };
}
function createMemoryGhostState(initial) {
  let state = { ...initial };
  return {
    get: () => state,
    update: (mutation) => {
      const draft = { ...state };
      mutation(draft);
      state = draft;
    }
  };
}

// src/gui/controller.ts
var REQUEST_TIMEOUT_SECONDS = 20;
var RPC_TIMEOUT_SECONDS = 30;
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
function locationFor(session) {
  return { directory: session.directory, serverId: session.serverId };
}
function sessionPromptInfo(session) {
  return {
    ...session.providerId ? { model: { providerID: session.providerId } } : {},
    ...session.agent ? { agent: session.agent } : {}
  };
}
function getService(ctx, name) {
  try {
    const service = ctx.GetService(name);
    return service && typeof service === "object" ? service : undefined;
  } catch {
    return;
  }
}
function rawDisabledPaths(options) {
  const value = options.disabledPaths;
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function createGuiController(ctx) {
  const sessions = ctx.GetService("Sessions");
  const server = ctx.GetService("Server");
  const composer = ctx.GetService("Composer");
  const toast = ctx.GetService("Toast");
  const dialog = getService(ctx, "Dialog");
  let rawOptions = ctx.options;
  const opts = resolveOptions(rawOptions, parseDisabledPaths);
  const notify = (description, variant = "default") => toast.Show({ title: "Ghost", description, variant, duration: 8000 });
  const notifyOptionWarnings = (raw) => {
    const removed = removedOptionKeys(raw);
    if (removed.length > 0)
      notify(`Unsupported options ignored: ${removed.join(", ")}`);
    const invalidFallbacks = invalidFallbackModels(raw);
    if (invalidFallbacks.length > 0)
      notify(`Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`);
    const invalidPaths = invalidDisabledPaths(raw, parseDisabledPaths);
    if (invalidPaths.length > 0)
      notify(`Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`);
  };
  notifyOptionWarnings(rawOptions);
  const storeService = getService(ctx, "Store");
  const storeValue = storeService && typeof storeService.Value === "function" ? storeService.Value("state", initialGhostState(opts)) : undefined;
  const stateStorage = storeValue ? {
    get: () => storeValue.Get(),
    update: (mutation) => {
      const draft = { ...storeValue.Get() };
      mutation(draft);
      storeValue.Set(draft);
    }
  } : createMemoryGhostState(initialGhostState(opts));
  const fallbacks = createFallbacks();
  const missingModels = createMissingModels();
  const diagnostics = createDiagnostics();
  const displayLog = createDiagnostics();
  const usage = createUsage();
  const turns = createTurnTracker();
  const suggestions = new Map;
  const reverted = new Set;
  const predictions = new Map;
  let acceptedSuggestions = new WeakSet;
  let disposed = false;
  let warned = false;
  let syncWarned = false;
  let lastGhost;
  let disabledPaths = opts.disabledPaths;
  let latestRawDisabledPaths = rawDisabledPaths(rawOptions);
  let pathResolution = Promise.resolve();
  let optionsReloadTimers = [];
  const currentSession = () => sessions.Routed();
  const currentKey = () => {
    const session = currentSession();
    return session ? sessionKey(session) : undefined;
  };
  const isCurrentKey = (key) => currentKey() === key;
  const findSession = (sessionID, serverID) => {
    const known = sessions.Get?.(sessionID, serverID);
    if (known)
      return known;
    const routed = currentSession();
    return routed && routed.id === sessionID && (!serverID || routed.serverId === serverID) ? routed : null;
  };
  const latestSession = (session) => findSession(session.id, session.serverId) ?? session;
  const isReverted = (session) => {
    const key = sessionKey(session);
    const state = session.revert;
    if (state === null) {
      reverted.delete(key);
      return false;
    }
    if (state !== undefined) {
      reverted.add(key);
      return true;
    }
    return reverted.has(key);
  };
  const isDisabledSession = (session) => disabledPaths.length > 0 && isDisabledDirectory(session.directory, disabledPaths);
  const canGenerate = (session) => {
    const live = latestSession(session);
    return !disposed && stateStorage.get().enabled && !isDisabledSession(live) && !isReverted(live) && statusOf(live) === "idle";
  };
  const canSchedule = (session) => {
    const live = latestSession(session);
    return !disposed && stateStorage.get().enabled && !isReverted(live) && statusOf(live) === "idle";
  };
  const note = (entry) => {
    const recorded = diagnostics.record(entry);
    if (stateStorage.get().debug && recorded.outcome !== "aborted")
      notify(formatDiagnostic(recorded));
    return recorded;
  };
  const displayTracker = createDisplayTracker(displayLog, usage, (entry) => {
    if (stateStorage.get().debug)
      notify(formatDiagnostic(entry));
  });
  const pickerOpen = () => composer.Picker?.() != null;
  const displayStatusFor = (current, session = currentSession()) => {
    if (!session || current.sessionKey !== sessionKey(session))
      return "session changed";
    const status = statusOf(session);
    if (status !== "idle")
      return `session ${status}`;
    if (isReverted(session))
      return "session reverted";
    if (!composer.Active())
      return "no active composer";
    if (composer.Composing())
      return "composer composing";
    if (pickerOpen())
      return "composer picker open";
    if (composer.Text() !== "")
      return "composer not empty";
    return "shown";
  };
  const currentSuggestion = () => {
    const session = currentSession();
    return session ? suggestions.get(sessionKey(session)) : undefined;
  };
  const syncGhost = () => {
    if (disposed)
      return;
    const session = currentSession();
    const current = session ? suggestions.get(sessionKey(session)) : undefined;
    const ready = !!session && !!current && current.sessionKey === sessionKey(session) && statusOf(session) === "idle" && !isReverted(session) && composer.Active() && !composer.Composing() && !pickerOpen() && composer.Text() === "";
    const desired = ready ? current.text : undefined;
    let status = current ? displayStatusFor(current, session) : undefined;
    if (desired !== lastGhost) {
      lastGhost = desired;
      try {
        if (desired)
          composer.SetGhostText(desired, { kind: "suggestion" });
        else
          composer.ClearGhostText();
      } catch (error) {
        status = "display failed";
        notify(`Ghost display failed: ${errorDetail(error)}`, "error");
      }
    }
    displayTracker.track(current ? {
      id: current,
      sessionID: current.sessionID,
      model: current.model,
      chars: graphemeLength(current.text),
      status: status ?? "hidden"
    } : undefined);
  };
  const predictionFor = (key) => {
    let prediction = predictions.get(key);
    if (!prediction) {
      prediction = { runId: 0 };
      predictions.set(key, prediction);
    }
    return prediction;
  };
  const interruptPrediction = (key) => {
    const prediction = predictions.get(key);
    if (!prediction)
      return;
    if (prediction.timer !== undefined) {
      clearTimeout(prediction.timer);
      prediction.timer = undefined;
    }
    prediction.controller?.abort();
    prediction.controller = undefined;
    prediction.runId++;
  };
  const cancelPredictionForKey = (key, clearSuggestion = true) => {
    interruptPrediction(key);
    if (clearSuggestion)
      suggestions.delete(key);
    if (isCurrentKey(key))
      syncGhost();
  };
  const cancelAllPredictions = (clearSuggestions = true) => {
    for (const key of [...predictions.keys()])
      interruptPrediction(key);
    if (clearSuggestions) {
      suggestions.clear();
      acceptedSuggestions = new WeakSet;
    }
    syncGhost();
  };
  const warnGeneration = (error) => {
    if (warned)
      return;
    warned = true;
    const message = error instanceof SuggestionModelError || error instanceof Error && /^(No suggestion model|No default small model|Invalid suggestion model)/.test(error.message) ? error.message : "Suggestions unavailable. Configure a supported model in the Ghost plugin options.";
    notify(message, "error");
  };
  const resetWarning = () => {
    warned = false;
  };
  const warnSync = () => {
    if (disposed || syncWarned)
      return;
    syncWarned = true;
    notify("Suggestions unavailable: session messages could not sync.", "error");
  };
  const fetchMessages = async (session) => {
    const response = await server.RequestAsync("GET", `/api/session/${server.EncodeUri(session.id)}/message?order=desc&limit=${Math.max(30, opts.recentMessages + 5)}`, undefined, { server: session.serverId, directory: session.directory, timeout: REQUEST_TIMEOUT_SECONDS });
    const data = payload(response);
    return Array.isArray(data) ? [...data].reverse() : [];
  };
  const fetchAgentsAt = async (location) => {
    const response = await server.RequestAsync("GET", "/api/agent", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS
    });
    const data = payload(response);
    return Array.isArray(data) ? data : [];
  };
  const fetchModelsAt = async (location, signal) => {
    if (signal?.aborted)
      return [];
    const response = await server.RequestAsync("GET", "/api/model", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS
    });
    const data = payload(response);
    return Array.isArray(data) ? data : [];
  };
  const locationRef = (location) => ({ directory: location.directory });
  const catalog = createCatalog({
    model: {
      list: async (input, requestOptions) => {
        const location = {
          directory: input?.location?.directory ?? "",
          ...input?.location?.serverId ? { serverId: input.location.serverId } : {}
        };
        return { location: locationRef(location), data: await fetchModelsAt(location, requestOptions?.signal) };
      },
      default: async () => ({ location: locationRef({ directory: "" }), data: null })
    }
  });
  const rpcGenerate = async (session, input, requestOptions) => {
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
  };
  const clientFor = (session) => {
    const location = locationFor(session);
    return {
      model: {
        list: async (_input, options) => ({
          location: locationRef(location),
          data: await fetchModelsAt(location, options?.signal)
        }),
        default: async (_args, options) => {
          const models = await fetchModelsAt(location, options?.signal);
          return {
            location: locationRef(location),
            data: session.providerId && session.modelId ? models.find((item) => item.providerID === session.providerId && item.id === session.modelId) ?? null : null
          };
        }
      },
      agent: { list: async () => ({ location: locationRef(location), data: await fetchAgentsAt(location) }) },
      generate: { text: (input, options) => rpcGenerate(session, input, options) }
    };
  };
  const resolveDisabledPaths = async () => {
    disabledPaths = opts.disabledPaths;
    if (latestRawDisabledPaths.length === 0) {
      syncGhost();
      return;
    }
    try {
      const response = await server.RpcAsync("ghost", "resolvePaths", { paths: latestRawDisabledPaths }, { timeout: RPC_TIMEOUT_SECONDS });
      const body = response.ok ? response.json : undefined;
      const output = body?.output ?? body?.data ?? body;
      if (output && Array.isArray(output.paths)) {
        disabledPaths = output.paths.filter((value) => typeof value === "string");
        syncGhost();
      }
    } catch {}
  };
  const generate = async (session, signal, run, prediction) => {
    await pathResolution;
    const live = latestSession(session);
    if (signal.aborted || run !== prediction.runId || !canGenerate(live))
      return;
    const key = sessionKey(live);
    const result = await runSuggestion({
      sessionID: live.id,
      location: locationFor(live),
      session: sessionPromptInfo(live),
      opts,
      modelOverride: stateStorage.get().model,
      client: clientFor(live),
      catalog,
      fallbacks,
      missingModels,
      signal,
      allowed: () => !disposed && run === prediction.runId && canGenerate(latestSession(live)),
      loadMessages: () => fetchMessages(live),
      claimTurn: (messages) => turns.claim(key, messages),
      onNewTurn: () => {
        if (suggestions.delete(key) && isCurrentKey(key))
          syncGhost();
      },
      onIneligible: () => cancelPredictionForKey(key),
      record: note,
      warnGeneration,
      warnSync
    });
    if (signal.aborted || run !== prediction.runId)
      return;
    if (result.suggestion) {
      suggestions.set(key, { sessionKey: key, ...result.suggestion });
      if (isCurrentKey(key))
        syncGhost();
    }
  };
  const predict = async (session) => {
    const live = latestSession(session);
    if (!canSchedule(live))
      return;
    const key = sessionKey(live);
    const prediction = predictionFor(key);
    if (prediction.timer !== undefined) {
      clearTimeout(prediction.timer);
      prediction.timer = undefined;
    }
    if (prediction.controller !== undefined) {
      prediction.controller.abort();
      turns.clear(key);
    }
    const run = ++prediction.runId;
    const current = new AbortController;
    prediction.controller = current;
    try {
      await generate(live, current.signal, run, prediction);
    } finally {
      if (prediction.controller === current)
        prediction.controller = undefined;
    }
  };
  const schedulePrediction = (session) => {
    if (!canSchedule(session))
      return;
    const live = latestSession(session);
    const key = sessionKey(live);
    const prediction = predictionFor(key);
    if (prediction.controller !== undefined)
      return;
    if (prediction.timer !== undefined)
      clearTimeout(prediction.timer);
    prediction.timer = setTimeout(() => {
      prediction.timer = undefined;
      predict(live);
    }, opts.idleDelayMs);
  };
  const canAccept = (session = currentSession()) => {
    if (disposed || !stateStorage.get().enabled || !session)
      return false;
    if (dialog?.AnyOpen?.())
      return false;
    if (statusOf(session) !== "idle" || isReverted(session) || !composer.Active() || composer.Composing() || pickerOpen() || composer.Text() !== "")
      return false;
    const current = suggestions.get(sessionKey(session));
    return !!current && current.sessionKey === sessionKey(session);
  };
  const accept = (requireFocus) => {
    const session = currentSession();
    if (!canAccept(session) || !session)
      return false;
    if (requireFocus && !composer.Focused())
      return false;
    const current = currentSuggestion();
    if (!current)
      return false;
    try {
      if (!acceptedSuggestions.has(current)) {
        acceptedSuggestions.add(current);
        usage.count(current.model, "accepted");
      }
      composer.InsertText(current.text);
      composer.Focus();
      composer.ClearGhostText();
      lastGhost = undefined;
      return true;
    } catch (error) {
      notify(`Ghost insert failed: ${errorDetail(error)}`, "error");
      return false;
    }
  };
  const checkModels = async (signal) => {
    await pathResolution;
    const session = currentSession();
    if (!session)
      return ["Open a session before running /suggest doctor."];
    if (isDisabledSession(session))
      return ["Suggestions are disabled for this directory."];
    const allowed = () => !disposed && isCurrentKey(sessionKey(session)) && !isDisabledSession(session);
    return checkModelAvailability({
      opts,
      modelOverride: stateStorage.get().model,
      location: locationFor(session),
      session: sessionPromptInfo(session),
      client: clientFor(session),
      catalog,
      missingModels,
      fallbacks,
      signal,
      allowed,
      stop: () => isDisabledSession(session) ? ["Suggestions are disabled for this directory."] : []
    });
  };
  const commands = createSuggestCommands({
    options: opts,
    state: stateStorage,
    catalog,
    missingModels,
    fallbacks,
    usage,
    diagnostics,
    displayLog,
    location: () => {
      const session = currentSession();
      return session ? locationFor(session) : {};
    },
    live: () => {
      const session = currentSession();
      const current = currentSuggestion();
      return [
        `route ${session ? "session" : "home"}`,
        `suggestion ${current ? `retained (${graphemeLength(current.text)} chars)` : "none"}`,
        `display ${current ? displayStatusFor(current, session) : "n/a"}`,
        `focused ${composer.Active() ? composer.Focused() ? "yes" : "no" : "n/a"}`,
        `mode ${composer.Active() ? "composer" : "no composer"}`
      ].join(`
`);
    },
    toast: (message, variant) => notify(message, variant === "warning" ? "error" : "default"),
    alert: async (title, message) => {
      if (dialog?.AlertAsync)
        await dialog.AlertAsync({ title, body: message });
      else
        notify(`${title}: ${message}`);
    },
    clearSuggestion: () => cancelAllPredictions(true),
    onEnabled: () => {
      const session = currentSession();
      if (!session)
        return;
      turns.clear(sessionKey(session));
      predict(session);
    },
    resetWarning,
    doctor: checkModels
  });
  const acceptContributions = [];
  const registerAcceptCommands = () => {
    for (const contribution of acceptContributions)
      contribution.Withdraw?.();
    acceptContributions.length = 0;
    opts.acceptKeys.forEach((key, index) => {
      const id = index === 0 ? "accept" : `accept-${key}`;
      const result = ctx.AddCommand({
        id,
        title: "Accept Ghost suggestion",
        description: "Fill the empty composer with the predicted next message",
        section: "prompt",
        bind: key,
        editable: true,
        ...index > 0 ? { hidden: true } : {},
        enabled: () => canAccept(sessions.Routed()),
        run: () => accept(true) ? undefined : false
      });
      if (result && typeof result === "object" && "Withdraw" in result && typeof result.Withdraw === "function") {
        acceptContributions.push(result);
      }
    });
  };
  registerAcceptCommands();
  ctx.AddCommand({
    id: "suggest",
    title: "Prompt suggestions",
    description: "Toggle, configure, debug or check Ghost prompt suggestions",
    section: "prompt",
    slash: { name: "suggest", arguments: true },
    run: (input) => commands.run(input)
  });
  const fetchReloadedOptions = async () => {
    try {
      const response = await server.RpcAsync("ghost", "options", {}, { timeout: RPC_TIMEOUT_SECONDS });
      if (!response.ok)
        return;
      const body = response.json;
      const output = body?.output ?? body?.data ?? body;
      const raw = output && typeof output === "object" ? output.options : undefined;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return;
      if (stableStringify(raw) === stableStringify(rawOptions))
        return;
      applyOptions(raw);
    } catch {}
  };
  const scheduleOptionsReload = () => {
    for (const timer of optionsReloadTimers)
      clearTimeout(timer);
    optionsReloadTimers = [
      setTimeout(() => void fetchReloadedOptions(), 100),
      setTimeout(() => void fetchReloadedOptions(), 700)
    ];
  };
  const applyOptions = (raw) => {
    const next = resolveOptions(raw, parseDisabledPaths);
    const acceptChanged = opts.acceptKeys.join("\x00") !== next.acceptKeys.join("\x00");
    Object.assign(opts, next);
    rawOptions = raw;
    latestRawDisabledPaths = rawDisabledPaths(rawOptions);
    notifyOptionWarnings(raw);
    catalog.clear();
    missingModels.clear();
    fallbacks.clear();
    turns.clear();
    cancelAllPredictions(true);
    if (acceptChanged)
      registerAcceptCommands();
    pathResolution = resolveDisabledPaths();
    const session = currentSession();
    if (session)
      schedulePrediction(session);
  };
  const onExecutionStarted = (session) => {
    cancelPredictionForKey(sessionKey(session));
  };
  sessions.RoutedChanged.Connect(() => {
    commands.abortDoctor();
    lastGhost = undefined;
    try {
      composer.ClearGhostText();
    } catch {}
    syncGhost();
  });
  sessions.Changed.Connect((session) => {
    const key = sessionKey(session);
    if (statusOf(session) !== "idle") {
      cancelPredictionForKey(key);
      return;
    }
    schedulePrediction(session);
    if (isCurrentKey(key))
      syncGhost();
  });
  composer.TextChanged.Connect(() => syncGhost());
  composer.FocusChanged.Connect(() => syncGhost());
  composer.PickerChanged?.Connect(() => syncGhost());
  server.OnEvent("session.", { server: "*" }).Connect((event) => {
    const sessionID = eventSessionID(event.data);
    if (!sessionID)
      return;
    const action = sessionEventAction(event.type, event.data);
    if (action.type === "ignore")
      return;
    const eventKey = event.serverId ? `${event.serverId}
${sessionID}` : undefined;
    if (action.type === "deleted") {
      if (eventKey) {
        reverted.delete(eventKey);
        turns.clear(eventKey);
        cancelPredictionForKey(eventKey);
        suggestions.delete(eventKey);
      } else {
        const session = findSession(sessionID, event.serverId);
        if (session) {
          const key = sessionKey(session);
          reverted.delete(key);
          turns.clear(key);
          cancelPredictionForKey(key);
          suggestions.delete(key);
        }
      }
      return;
    }
    const session = findSession(sessionID, event.serverId);
    if (!session)
      return;
    const key = sessionKey(session);
    if (action.type === "cancel") {
      if (event.type === "session.execution.started")
        reverted.delete(key);
      onExecutionStarted(session);
    } else if (action.type === "revert") {
      reverted.add(key);
      turns.clear(key);
      cancelPredictionForKey(key);
    } else if (action.type === "revert-cleared") {
      reverted.delete(key);
      schedulePrediction(session);
    } else if (action.type === "schedule")
      schedulePrediction(session);
  });
  server.OnEvent("config.", { server: "*" }).Connect((event) => {
    if (event.type === "config.updated")
      scheduleOptionsReload();
  });
  pathResolution = resolveDisabledPaths();
  if (storeValue?.Changed) {
    storeValue.Changed.Connect(() => {
      if (!stateStorage.get().enabled)
        cancelAllPredictions(true);
      else
        syncGhost();
    });
  }
  const dispose = () => {
    if (disposed)
      return;
    disposed = true;
    for (const timer of optionsReloadTimers)
      clearTimeout(timer);
    optionsReloadTimers = [];
    commands.abortDoctor();
    turns.clear();
    for (const key of [...predictions.keys()])
      interruptPrediction(key);
    predictions.clear();
    suggestions.clear();
    reverted.clear();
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
