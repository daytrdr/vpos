# Brandon AI, the Workshop MCP server

Connect your MCP client to `https://<workshop>/mcp` using your Workshop’s public hostname.
Anyone with a Workshop account can connect as themselves. The server runs in the Workshop backend.
There is nothing to install or copy from the browser. Deployments behind Cloudflare Access do
not serve MCP.

## Connect

Replace `os.example.com` with your Workshop host. In Claude Code, run

```sh
claude mcp add --transport http brandonai https://os.example.com/mcp
```

In Codex, run

```sh
codex mcp add brandonai --url https://os.example.com/mcp
```

In claude.ai, add a custom connector named **Brandon AI** with the same URL.

Start authentication in the client and sign in to the Workshop as usual. Check the account and
return destination before choosing **Allow**. The app supplies its own name, so only continue
if you started the connection. **Cancel** returns to the app without granting access.

Access ends after at most 30 days or when the authorizing sign-in ends, including when you sign
out in that browser. Authenticate in the client again to reconnect. See
[how MCP sign-in works](../../docs/oauth-signin.md#hosted-mcp-access).

If you used the former local server, remove its stdio entry and the copied `CFOS_API_TOKEN`
from the client environment. Sign out of the session you copied to invalidate that credential.

## What it can do

| Tools | |
| --- | --- |
| `list_workspaces`, `get_workspace`, `create_workspace` | Find workspaces, and their gadgets, chats and models |
| `list_files`, `read_file` | Read a gadget's files, as last accepted or as a chat's draft has them |
| `start_chat`, `create_gadget`, `write_file`, `edit_file`, `delete_file` | Propose changes in a chat's draft |
| `send_message`, `wait_for_agent`, `read_chat` | Work with the Workshop's own agent, which uses your models |

Every change to a gadget waits in a chat's draft until you accept it in the Workshop. There is no tool
to accept one, because that also applies the chat's pending actions, such as sending an email. The
server starts chats in Review mode and refuses to add to one it finds in Auto. Use the Workshop itself for Orbit.
Your existing auto-approval rules still apply when an agent finishes a turn. Changes to a
worktree, a repository checkout private to its chat, also take effect at the end of a turn.

Whatever a tool reads goes to your MCP client and its model. Workshop agent runs use your
configured models and can incur costs.

To give the Workshop access to an external MCP server, see
[`gatekeeper-mcp`](../gatekeeper-mcp/README.md).
