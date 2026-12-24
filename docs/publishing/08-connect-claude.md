# Connect Claude

Connecting Claude to Lettre lets you publish by asking Claude. It drafts, tests, and schedules posts as you, and its changes show as yours, via Claude. For other MCP coding agents (OpenAI Codex, Cursor, OpenCode) and backend-managed tokens, see [Connect coding agents](12-connect-coding-agents.md).

**Your Lettre instance has to allow this first,** as [Allow Claude to connect](../guides/01-allow-claude.md) describes.

How you connect depends on where you talk to Claude:

- **In Claude Desktop or claude.ai,** add Lettre as a connector.
- **In Claude Code,** add Lettre as a connector, or sign in with the Lettre CLI to use the API directly.

## Claude Desktop or claude.ai

1. In Claude, go to **Customize → Connectors**, select **Add**, then **Add custom connector**.
1. Name it, and enter your publication's address followed by `/api/mcp`, such as `https://newsletter.example.com/api/mcp`.
1. Under **OAuth client**, choose **Register automatically**.
1. Select **Add**, then **Connect**. Sign in the way you do for the dashboard if asked, and choose **Allow**.

On a Team or Enterprise plan, an Owner of your Claude organization adds the connector under **Organization settings → Connectors** instead, and you then select **Connect** on it. Anthropic's [custom connectors guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) has the details.

To check it works, ask Claude what your publication is called.

## Claude Code

Claude Code can use the same connector as Claude Desktop and claude.ai. To reach the whole API instead, images included, sign Claude Code in with the Lettre CLI:

1. Run this, with your publication's address:

    ```bash
    bunx --package @letretro/lettre-cli lettre login https://newsletter.example.com
    ```

1. Approve the sign-in in the browser that opens. The terminal then says who you're signed in as.

The sign-in stays on your computer. Opened in your instance's repository, Claude Code then calls Lettre's API as you through `lettre api`, the way `gh` calls GitHub, following your instance's instructions for Claude. Its changes show as yours, via Claude Code.

## How long a sign-in lasts

The sign-in renews itself while you use Claude, until your instance's grant session ends, a week if it follows the setup guide. Then Claude asks you to approve a new one.

To disconnect, remove the connector under **Customize → Connectors**. To sign out of the Lettre CLI, run `bunx lettre logout`.

## Working with Claude

Ask Claude in plain words, the way you'd ask a colleague, and ask it what it can do: it knows its tools, and reads these pages from Lettre. For example:

- "Proofread my draft titled 'First frost' and schedule it to go out Friday at 7am."
- "Add jack@example.com to the list."
- "Import the subscribers in this CSV from my old newsletter."

Whatever Claude is asked, Lettre holds these for any client:

- **Every send waits out the review window,** and you can cancel it until it goes out.
- **What goes out is exactly the copy that was scheduled.** A scheduled post is locked.
- **No one is mailed twice,** and only confirmed subscribers receive a post.
- **An unsubscribe is final** until the reader subscribes again.
- **No one's edit is overwritten.** A save based on an older version is refused.
- **Only you can let an import grow a scheduled send,** in the dashboard.

Changes Claude makes show in the dashboard as yours, such as "Scheduled by you@example.com via Claude".
