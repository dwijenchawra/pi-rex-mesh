// Only inference is simulated. Pi must run the actual send_message tool,
// and the receiving Pi must see both the sender identity and the message.
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const fixture = {
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:8081/v1",
  apiKey: "fixture",
  models: [{ id: "test" }],
};
writeFileSync("/root/.pi/agent/models.json", JSON.stringify({ providers: { fixture } }));

createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const last = JSON.parse(body).messages.at(-1);
  const text = JSON.stringify(last.content);
  const send = last.role === "user" && text.includes("start-test");
  const received = last.role === "user" && text.includes("alice/sender") && text.includes("hello-mesh");
  const call = {
    index: 0,
    id: "call_1",
    type: "function",
    function: { name: "send_message", arguments: JSON.stringify({ to: "bob/receiver", text: "hello-mesh" }) },
  };
  const delta = send ? { tool_calls: [call] } : { content: received ? "delivery-confirmed" : "done" };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  function emit(delta, finish_reason) {
    const choices = [{ index: 0, delta, finish_reason }];
    res.write("data: " + JSON.stringify({ id: "fixture", model: "test", choices }) + "\n\n");
  }
  emit({ role: "assistant", ...delta }, null);
  emit({}, send ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
}).listen(8081, "127.0.0.1");
