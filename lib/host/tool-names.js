// Tool-name repair for CPA tool aliases whose `mcp__<server>__` prefix the model dropped.
//
// When CPA cloaks a Claude request it declares every tool under an opaque
// MCP-style alias, `mcp__<server>__<word>_<tool>` (`<word>` is a caller-stable
// English word), and maps calls back only when the name keeps the `mcp__`
// prefix. A model that writes the bare `<word>_<tool>` (`lawn_pwsh` for `pwsh`)
// gets the name back unchanged, and DSH fails the call with UNKNOWN_TOOL.
//
// The repair runs on the model's output stream, before DSH records or runs
// the call, so the session log keeps the declared name; CPA then re-aliases it
// in later requests and the model sees its own correct call. It changes a name
// only when the name itself is not declared and dropping exactly one leading
// lowercase word leaves a declared tool name, so a declared call is never touched.

/** `<word>_<rest>`: one lowercase word, an underscore, then the candidate name. */
export const TOOL_ALIAS_PATTERN = /^[a-z]+_(.+)$/;

/** Names of the tools a request declares. */
export function declaredToolNames(options) {
  const names = new Set();
  const tools = Array.isArray(options?.tools) ? options.tools : [];
  for (const tool of tools) {
    if (typeof tool?.name === "string" && tool.name !== "") names.add(tool.name);
  }
  return names;
}

/**
 * The declared tool a model-written name stands for, or undefined to keep it.
 * @param name - tool name as the model wrote it.
 * @param declared - names the request declared.
 */
export function repairedToolName(name, declared) {
  if (typeof name !== "string" || declared.has(name)) return undefined;
  const match = TOOL_ALIAS_PATTERN.exec(name);
  if (match === null) return undefined;
  return declared.has(match[1]) ? match[1] : undefined;
}

/**
 * Re-yield a model stream with repaired tool-call names. Names appear on
 * `tool-call-delta` chunks (some adapters) and on the finished `block-end`
 * block (all adapters); both are rewritten, as fresh objects, and every other
 * chunk passes through untouched. `onRepair` runs once per call id.
 * @param source - the stream from the next `llm/stream` listener.
 * @param declared - names the request declared.
 * @param onRepair - `(from, to)` notification.
 */
export async function* repairToolCallStream(source, declared, onRepair) {
  const reported = new Set();
  const report = (id, from, to) => {
    const key = id ?? `${from}\0${to}`;
    if (reported.has(key)) return;
    reported.add(key);
    try {
      onRepair?.(from, to);
    } catch {}
  };
  for await (const chunk of source) {
    if (chunk?.type === "tool-call-delta" && typeof chunk.name === "string") {
      const fixed = repairedToolName(chunk.name, declared);
      if (fixed !== undefined) {
        report(chunk.id, chunk.name, fixed);
        yield { ...chunk, name: fixed };
        continue;
      }
    } else if (chunk?.type === "block-end" && chunk.block?.type === "tool-call") {
      const fixed = repairedToolName(chunk.block.name, declared);
      if (fixed !== undefined) {
        report(chunk.block.id, chunk.block.name, fixed);
        yield { ...chunk, block: { ...chunk.block, name: fixed } };
        continue;
      }
    }
    yield chunk;
  }
}
