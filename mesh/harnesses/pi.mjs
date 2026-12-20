function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => {
      if (p.type === "text") return p.text;
      if (p.type === "toolCall") return `→ ${p.name}(${JSON.stringify(p.arguments ?? {}).slice(0, 160)})`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function piItem(e) {
  const m = e.type === "message" ? e.message : null;
  if (!m || !["user", "assistant", "toolResult"].includes(m.role)) return;
  const text = textOf(m.content).trim();
  if (!text) return;
  if (m.role === "toolResult")
    return "toolResult: [" + (m.toolName ?? "tool") + " result] " + text.slice(0, 300);
  return (m.role === "assistant" ? "agent" : m.role) + ": " + text.slice(0, 1500);
}

export const pi = {
  command: "pi",
  format: piItem,
  launch: (name, input) => "export PI_MESH_NAME=" + name + "; exec pi" + (input ? " --" + input : ""),
};
