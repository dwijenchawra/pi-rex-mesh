import { pi } from "./harnesses/pi.mjs";
import { codex } from "./harnesses/codex.mjs";
export const harnesses = { pi, codex };
export function validName(name) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(name))
    throw Error("Choose a short agent name using letters, numbers, dots, underscores or hyphens");
  return name;
}

export function launchCommand(harness, name, prompt) {
  if (!Object.hasOwn(harnesses, harness)) throw Error("Unknown harness: " + harness);
  validName(name);
  if (prompt && !/^[A-Za-z0-9+/]+=*$/.test(prompt)) throw Error("Invalid prompt encoding");
  const { launch } = harnesses[harness];
  const input = prompt ? ' "$(printf %s ' + prompt + ' | base64 -d)"' : "";
  return launch(name, input);
}

export function normalizeAgent(a) {
  return { ...a, harness: a.harness ?? "pi" };
}

export function transcriptItem(harness = "pi", event) {
  if (!event || !Object.hasOwn(harnesses, harness)) return;
  return harnesses[harness].format(event);
}
