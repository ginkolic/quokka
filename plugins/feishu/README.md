# Feishu plugin

Feishu (or Lark) as a chat channel for Quokka (PRODUCT 6, 7): talk to the main assistant, receive the daily brief and reminders, and answer approval cards. Bundled with the app; off until the user sets it up in Settings.

## Setting it up

**One scan (the usual way).** In Settings → Plugins → 飞书, press 扫码创建并绑定 and scan the code with Feishu (or open the link on the phone). After you confirm there, Feishu creates a new app for you and hands back its App ID and App Secret. The account that scanned is bound, the plugin turns on, and the bot says hello in Feishu.

This uses the SDK's `registerApp` (OAuth device authorization). It asks for the bot's messaging scopes, the `im.message.receive_v1` event and the `card.action.trigger` callback on the confirm page. An app created this way receives events and card presses over the long connection with no further step; this was checked with a real Feishu account.

Only in the rare case where Feishu's rollout of one-scan setup hasn't fully reached a tenant can the event, the callback or the long connection be missing. You can tell because the hello arrives but your replies get no answer. Then open the app on the Feishu open platform, set events and callbacks to the long connection, and add the event and callback above.

**By hand, for an app you already have:**

1. On the Feishu open platform, turn on the app's bot.
2. Under events and callbacks, choose the long connection, and subscribe to `im.message.receive_v1` and the `card.action.trigger` callback.
3. Give it permissions to read direct messages (`im:message.p2p_msg:readonly`), send messages as the bot (`im:message`, `im:message:send_as_bot`), and read/upload message images and files (`im:resource`).
4. In 已经有应用？手动填写, enter the App ID and App Secret and save, then turn the plugin on.
5. Press 获取绑定码 and send the six digits to the bot from your own Feishu account.

## Files

- `src/connection.ts`: Feishu's official SDK (`@larksuiteoapi/node-sdk`, MIT). `connect` uses the long connection for events and card presses, so Quokka needs no public address, and the message API for sending (with Card JSON 2.0 routing for GFM tables, bilingual `post` payloads, and `interactive` → `post` → `text` degradation on format errors). `register` creates an app by scanning. Tests replace both.
- `src/markdown.ts`: outbound Markdown normalization for Feishu (`post` `md` and Card JSON 2.0 `markdown`), `/api/assistant/attachments/<id>` extraction, relative/invalid link rewriting, Markdown-aware truncation, table card builder, and plain-text fallback conversion.
- `src/channel.ts`: who is answered (only the bound account, in a direct chat), what goes to the assistant, which messages come back (replies to a conversation started in Feishu, task notices and synthesis, the brief and reminders), approval cards (sent when one waits, answered once or denied by the bound account, changed when settled anywhere), and the hello said once to whoever was just bound.
- `src/cards.ts`: the approval anatomy in a reduced form (DESIGN 3, 15) built on Card JSON 2.0 (with Card 1.0 settlement compatibility for pre-upgrade stored cards). Everything from the card is plain text. A confirm-floor card longer than 3,000 characters cannot be confirmed here and links to the app.

Its tests live with the daemon's, in `apps/daemon/test/feishu.test.ts`, with a fake connection and a fake scan.
