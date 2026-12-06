# @quokka/plugin-sdk

What a plugin is to Quokka (PRODUCT 7): a manifest that says what it reaches, and an `activate` that returns what it adds. A plugin gets a `PluginContext` limited to its own Needs you items and the programs it declares; it never sees the approval gate or the ledger. Its tools say what they would do, and Quokka asks the gate, runs them and records them.

Only plugins written by us and shipped with the app run inside the daemon, from the fixed list in `apps/daemon/src/plugins/bundled.ts`. There is no way to load one from disk.

- `src/index.ts`: the manifest, the context, and what a plugin can add (event sources, chat channels, actions on its own items, marking an item done at its source, tools, repositories, a few lines for the main assistant). A manifest can declare fields the user fills in (a secret is write-only and only the plugin reads it) and a binding: the one person on an outside service the plugin answers, bound by a one-time code from Settings. A plugin can also offer a one-step setup (`setup`), such as creating a Feishu app by scanning: it runs only when the user presses its button, shows a link to scan, and returns the field values and the person to bind. A chat channel talks to the main assistant as the user and answers cards once or deny, only for that person.
