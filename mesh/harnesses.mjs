// Runtime-specific commands are selected here, before handing a command to Rex.
export const harnesses = {
  pi: { command: "pi", format: piItem, launch: 'exec pi' },
  codex: { command: "codex", loginCheck: "codex login status", format: workerItem, launch: 'exec node "$HOME/.pi/agent/mesh/codex.mjs"' }
};

export function validName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(name))
    throw Error('Choose a short agent name using letters, numbers, dots, underscores or hyphens');
  return name;
}

export function launchCommand(harness, name, prompt) {
  if (!Object.hasOwn(harnesses, harness)) throw Error('Unknown harness: ' + harness);
  validName(name);
  if (prompt && !/^[A-Za-z0-9+/]+=*$/.test(prompt)) throw Error('Invalid prompt encoding');
  const { launch } = harnesses[harness];
  const input = prompt ? ' "$(printf %s ' + prompt + ' | base64 -d)"' : '';
  // Use a positional argument for Pi only after --, even for prompts starting with "-".
  return harness === 'pi'
    ? 'export PI_MESH_NAME=' + name + '; ' + launch + (input ? ' --' + input : '')
    : launch + ' ' + name + input;
}

export function normalizeAgent(a) {
  return { ...a, harness: a.harness ?? 'pi' };
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p) => {
		if (p.type === "text") return p.text;
		if (p.type === "toolCall") return `→ ${p.name}(${JSON.stringify(p.arguments ?? {}).slice(0, 160)})`;
		return "";
	}).filter(Boolean).join("\n");
}

function piItem(e) {
  const m = e.type === "message" ? e.message : null;
  if (!m || !["user", "assistant", "toolResult"].includes(m.role)) return;
  const text = textOf(m.content).trim();
  if (!text) return;
  if (m.role === "toolResult") return "toolResult: [" + (m.toolName ?? "tool") + " result] " + text.slice(0,300);
  return (m.role === "assistant" ? "agent" : m.role) + ": " + text.slice(0,1500);
}

function workerItem(e) {
  if (typeof e.text === "string" && ["user","assistant","tool","error"].includes(e.role))
    return (e.role === "assistant" ? "agent" : e.role) + ": " + e.text.slice(0,1500);
}

export function transcriptItem(harness = "pi", event) {
  if (!event || !Object.hasOwn(harnesses,harness)) return;
  return harnesses[harness].format(event);
}
