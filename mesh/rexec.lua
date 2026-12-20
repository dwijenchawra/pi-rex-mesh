-- rexec.lua: run a command on the Rex server you're connected to, in a hidden (unplaced) terminal,
-- and return its output. Used by pi-mesh for cross-host calls without opening windows.
--   rex -S <host> do -s <session> rexec.lua --args '{"argv":["node","x.mjs"],"timeout":30}'
-- The command must print its result between MESH> and <MESH (base64); this returns that payload.
local T = "com.superlogical.terminal"
local a = rex.args or {}
local timeout = tonumber(a.timeout) or 30

local b, err = rex.session.new_block{
  flavor  = "com.superlogical.terminal.shell",
  label   = "mesh-exec",
  options = { command = a.argv, exit = { on_completion = false }, size = { columns = 400, rows = 60 } },
}
if not b then error("new_block: " .. tostring(err), 0) end
local id = b.block_id

local deadline, payload, text = os.time() + timeout, nil, ""
while os.time() <= deadline do
  local r = rex.block.call(T, "format", { block_id = id, format = "text", unwrap = true })
  text = (r and r.content) or text
  local flat = text:gsub("%s+", "")
  payload = flat:match("MESH>([A-Za-z0-9+/=]*)<MESH")
  if payload then break end
  rex.sleep(0.05)
end
rex.call("block.close", { session_id = rex.session_id, block_id = id })
if not payload then error("no reply within " .. timeout .. "s: " .. text:sub(-300), 0) end
return payload
