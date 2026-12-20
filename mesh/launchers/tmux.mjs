export async function tmuxSession(run, name, script, dir) {
  const session = "mesh-" + name.replaceAll("_", "__").replaceAll(".", "_d");
  await run("tmux", [
    "-L",
    "rex-mesh",
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    session,
    "-c",
    dir,
    "-x",
    "120",
    "-y",
    "36",
    "sh",
    "-c",
    script,
  ]);
  return { session_id: session, attach: "tmux -L rex-mesh attach -t " + session };
}
