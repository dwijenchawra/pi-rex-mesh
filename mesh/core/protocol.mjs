import { randomUUID } from "node:crypto";
export const PROTOCOL_VERSION = 1;
export function envelope(msg) {
  const { messageId = randomUUID(), version = PROTOCOL_VERSION } = msg;
  if (version !== PROTOCOL_VERSION) throw Error("Unsupported message protocol");
  if (typeof messageId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(messageId))
    throw Error("Invalid message ID");
  if (typeof msg.text !== "string" || Buffer.byteLength(msg.text) > 64000)
    throw Error("Invalid message text or length");
  return { ...msg, messageId, version };
}
