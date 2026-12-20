function workerItem(e) {
  if (typeof e.text === "string" && ["user", "assistant", "tool", "error"].includes(e.role))
    return (e.role === "assistant" ? "agent" : e.role) + ": " + e.text.slice(0, 1500);
}

export const codex = {
  command: "codex",
  loginCheck: ["login", "status"],
  format: workerItem,
  launch: (name, input) => 'exec node "$HOME/.rex-mesh/mesh/codex.mjs" ' + name + input,
};
