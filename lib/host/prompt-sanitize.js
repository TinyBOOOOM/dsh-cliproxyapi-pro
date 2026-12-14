// System-prompt sanitizing: the `system-prompt/assemble` waterfall hook that
// removes text some upstreams reject before a request leaves DSH — the brand
// phrase (replaced) and known trigger sentences (removed).

/**
 * Default text substituted for every "DeepSeek Harness" phrase, used when the
 * account leaves its replacement blank. The phrase is used as a proper noun
 * throughout the prompt ("powered by ___.", "the ___ implementation
 * checkout", "the ___ Web GUI"), so the default is an article-free proper
 * noun that reads grammatically in every position and is free of the brand
 * words the upstream blocks.
 */
export const DEFAULT_SANITIZE_REPLACEMENT = "Custom Harness";

/**
 * The phrase some upstream gateways refuse in the system prompt. Antigravity
 * Gemini accounts reject requests whose system text contains "DeepSeek
 * Harness" (any letter case, across whitespace) with an unexplained 429, so
 * every occurrence is replaced as one whole phrase — wherever it appears,
 * including inside the fixed identity opener.
 */
export const PROMPT_PHRASE_PATTERN = /deepseek\s+harness/gi;

/**
 * The replacement text one account configured: its trimmed value, or the
 * default when blank/missing.
 */
export function sanitizeReplacement(configured) {
  return typeof configured === "string" && configured.trim() !== ""
    ? configured.trim()
    : DEFAULT_SANITIZE_REPLACEMENT;
}

/**
 * Build a sentence matcher that tolerates any whitespace between words, in
 * any letter case, and also consumes the horizontal whitespace around it.
 */
function sentencePattern(sentence) {
  const words = sentence.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`[ \\t]*${words.join("\\s+")}[ \\t]*`, "gi");
}

/**
 * Whole sentences removed from the prompt because upstream content screening
 * rejects them in context. Google is not a plain keyword filter here: this
 * sentence of DSH's Web GUI orientation (`app:web-surface`, also in its
 * frozen legacy paragraph) passes on its own but 429s together with its
 * neighbours ("…they mean this GUI. … The client-plugin…"); the full prompt
 * passes once it is removed. Losing it only drops the hint that the browser
 * supplies no implicit page context.
 */
export const PROMPT_SENTENCE_REMOVALS = [
  sentencePattern("The browser provides no implicit DOM, route, or screenshot context."),
];

/**
 * Drop one matched sentence, keeping a single space only where it sat between
 * two pieces of text on the same line (no doubled or dangling spaces).
 */
function removeSentence(match, offset, whole) {
  const before = whole[offset - 1];
  const after = whole[offset + match.length];
  const textBefore = before !== undefined && before !== "\n" && before !== "\r";
  const textAfter = after !== undefined && after !== "\n" && after !== "\r";
  return textBefore && textAfter ? " " : "";
}

/**
 * Sanitize one string: remove every known trigger sentence, then replace each
 * "DeepSeek Harness" phrase with `replacement`, verbatim — a function replacer
 * keeps `$`-sequences in custom text literal. Returns the input when nothing
 * matched.
 */
export function sanitizePromptText(text, replacement = DEFAULT_SANITIZE_REPLACEMENT) {
  const target = sanitizeReplacement(replacement);
  let out = text;
  for (const pattern of PROMPT_SENTENCE_REMOVALS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, removeSentence);
  }
  PROMPT_PHRASE_PATTERN.lastIndex = 0;
  return out.replace(PROMPT_PHRASE_PATTERN, () => target);
}

/**
 * Suffix of the name a sanitized runtime context is re-emitted under when the
 * Host would otherwise re-resolve it from its registered provider.
 */
export const SANITIZED_CONTEXT_SUFFIX = "#cliproxyapi-sanitized";

/** The waterfall-owned name of one sanitized runtime context. */
export function sanitizedContextName(name) {
  return String(name).endsWith(SANITIZED_CONTEXT_SUFFIX) ? String(name) : `${name}${SANITIZED_CONTEXT_SUFFIX}`;
}

/**
 * Rewrite every text value the assembled prompt contributes to the request:
 * ordered sections, dynamic runtime contexts and interpolation variables.
 * Section/context objects are shallow-copied; the input assembly is never
 * mutated. Returns the original assembly reference when nothing matched, so
 * listeners downstream see one identical value.
 *
 * `options.detachContext(name)`: DSH 0.3 re-resolves every registered runtime
 * context from its provider after the waterfall (`systemPrompt.refreshContext`)
 * and keeps only contexts the waterfall added itself, so a changed context the
 * callback accepts is renamed (`sanitizedContextName`) to survive admission.
 * Without the callback (older DSH) contexts keep their names.
 */
export function sanitizeAssembly(assembly, replacement = DEFAULT_SANITIZE_REPLACEMENT, options = {}) {
  if (assembly === null || typeof assembly !== "object") return assembly;
  let changed = false;
  const detachContext = typeof options?.detachContext === "function" ? options.detachContext : undefined;
  const mapText = (entry, detach) => {
    if (entry === null || typeof entry !== "object" || typeof entry.text !== "string") return entry;
    const text = sanitizePromptText(entry.text, replacement);
    if (text === entry.text) return entry;
    changed = true;
    let renamed = false;
    if (detach !== undefined && typeof entry.name === "string") {
      try {
        renamed = detach(entry.name) === true;
      } catch {
        renamed = false;
      }
    }
    return renamed ? { ...entry, name: sanitizedContextName(entry.name), text } : { ...entry, text };
  };
  const sections = Array.isArray(assembly.sections) ? assembly.sections.map((entry) => mapText(entry)) : assembly.sections;
  const contexts = Array.isArray(assembly.contexts) ? assembly.contexts.map((entry) => mapText(entry, detachContext)) : assembly.contexts;
  let variables = assembly.variables;
  if (variables !== null && typeof variables === "object") {
    const next = {};
    let varsChanged = false;
    for (const [name, value] of Object.entries(variables)) {
      const rewritten = typeof value === "string" ? sanitizePromptText(value, replacement) : value;
      if (rewritten !== value) varsChanged = true;
      next[name] = rewritten;
    }
    if (varsChanged) {
      variables = next;
      changed = true;
    }
  }
  return changed ? { ...assembly, sections, contexts, variables } : assembly;
}

/**
 * The provider (route key) one `system-prompt/assemble` call prepares a step
 * for: the agent loop's step selection, else the Agent's option fallback (what
 * DSH's own `{{provider}}` variable reads). `undefined` for registry-only calls.
 */
export function assemblyProvider(context) {
  const selected = context?.modelSelection?.provider;
  if (typeof selected === "string" && selected !== "") return selected;
  const fallback = context?.agent?.options?.provider;
  return typeof fallback === "string" && fallback !== "" ? fallback : undefined;
}

/**
 * The `detachContext` policy for `sanitizeAssembly()` on a Host whose
 * `systemPrompt.refreshContext()` re-resolves registered contexts after the
 * waterfall (DSH 0.3). Required contexts are restored there by name, so they
 * keep their names (a renamed copy would duplicate them); optional ones are
 * renamed. `undefined` when the Host has no refresh (older DSH) or the probe
 * fails, which keeps every name.
 */
export function contextDetacher(systemPrompt, context) {
  if (typeof systemPrompt?.refreshContext !== "function") return undefined;
  let required;
  try {
    // An empty accepted list makes refreshContext return exactly the required registrations.
    const probe = systemPrompt.refreshContext({ sections: [], contexts: [], variables: {}, tools: [], systemUpdates: () => [] }, context ?? {});
    required = new Set((Array.isArray(probe?.contexts) ? probe.contexts : []).map((entry) => entry?.name));
  } catch {
    return undefined;
  }
  return (name) => !required.has(name);
}
