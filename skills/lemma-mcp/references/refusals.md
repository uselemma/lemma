# When Lemma Refuses a Call

You reach Lemma through the `lemma` server in your MCP config, either signed
in as the user with OAuth or with an organization API key. Never read, print,
echo, or write a key or token into any file, and never ask the user to paste
one into this conversation. Don't read a key back out of a file or the
environment to check it.

A refusal is the user's to fix. Tell them what happened and what to do, stop,
and don't retry the call until they say it's fixed. A refused tool call comes
back as an error result with a `detail` and a `code`, not as an HTTP status;
read both.

- **`401`**: the server isn't signed in, its sign-in ended (for example the
  user left the organization or the connection was revoked), or its key is
  missing, expired, or revoked.
  - No key in the server's config: ask the user to sign in again with their
    harness's sign-in for that server, such as `claude mcp login lemma` or
    `/mcp` in Claude Code, or `codex mcp login lemma`.
  - A key: ask the user to replace it wherever the server gets it, its
    `Authorization` header or `LEMMA_MCP_API_KEY` when the header refers to
    that variable, with a new key from **Developer → API keys** in their
    organization settings: **Read** for reads, **Admin** for any change.
- **`organization_role_required`**: the user is signed in, but their
  organization role doesn't allow the operation. The `detail` names the role
  it needs. Tell the user someone with that role in their organization can do
  it.
- **`api_key_scope_denied`**: the server sends a key whose scope doesn't allow
  the operation. Reads need a **Read** or **Admin** key and changes need
  **Admin**. Ask the user to replace it with a key whose scope covers the call, **Read** for a read and **Admin** for a change; see
  [Connect a machine with an API key](https://docs.uselemma.ai/connections/mcp#connect-a-machine-with-an-api-key).
- **No `lemma` server, or it won't connect**: say so and stop. Don't answer
  from memory as if Lemma had replied. A key with the default **Ingest** scope
  is refused at connection; it needs a **Read** or **Admin** key.
