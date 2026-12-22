# `@gadgets/workshop-mcp`: the Workshop as an MCP server

Lets an MCP client on your machine, such as Claude Code, read and change your workspaces. It runs
locally over stdio and signs in as you to the instance you name. It is the reverse of
[`gatekeeper-mcp`](../gatekeeper-mcp/README.md), which connects other MCP servers to the Workshop.

## Setting up

It needs Node 24.19 or later and this checkout's `pnpm install`.

1. Get a session token. Sign in to the Workshop in a browser, open the developer console, and run
   `copy(localStorage.authToken)`. It lasts as long as that sign-in, and signing out ends it.
2. Put it in `CFOS_API_TOKEN` in the environment you start your MCP client from. **It has all of your
   account's access**: don't write it into a config file or a chat.
3. Add the server to your client. For Claude Code:

   ```sh
   claude mcp add workshop -- node <checkout>/packages/workshop-mcp/src/main.ts --url https://os.example.com
   ```

Without `--url` it uses `CFOS_API_URL`, else the dev server at `http://localhost:8787`. An instance
behind Cloudflare Access needs no token: run `cloudflared access login <origin>` instead. As with
[`cf-os api`](../api-cli/README.md#deployment-admins-only), on a deployment only its admins may use it.

## What it can do

| Tools | |
| --- | --- |
| `list_workspaces`, `get_workspace`, `create_workspace` | Find workspaces, and their gadgets, chats and models |
| `list_files`, `read_file` | Read a gadget's files, as last accepted or as a chat's draft has them |
| `start_chat`, `create_gadget`, `write_file`, `edit_file`, `delete_file` | Propose changes in a chat's draft |
| `send_message`, `wait_for_agent`, `read_chat` | Work with the Workshop's own agent, which uses your models |

Every change to a gadget waits in a chat's draft until you accept it in the Workshop. There is no tool
to accept one, because that also applies the chat's pending actions, such as sending an email. The
server starts chats in Review mode and refuses to add to one it finds in Auto. Review still lets two things
through when a Workshop agent's turn ends: actions covered by the auto-approval rules you have set, and
changes to a worktree, a repository checkout private to its chat.

Whatever a tool reads goes to your MCP client and its model.
