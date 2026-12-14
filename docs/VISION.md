# Vision (draft)

## In one sentence

A personal assistant that runs on your own computer or server: you talk to one assistant, it keeps an eye on what matters, hands the work to the right agent, and comes to you only when it truly needs you.

## Why

Agents can already write code, research and handle chores, but using them is still tiring:

- **You have to babysit them.** An agent stops to wait for a confirmation, and if you are away from your desk it simply waits.
- **There are too many places to check.** GitHub, chat apps, terminals and each agent's own interface all need watching separately.
- **Either you don't trust it, or it asks too much.** Without permissions it asks about everything; with them you worry about what it might do.
- **You are locked in.** Each product supports only its own models or subscription; switching vendors means switching tools.

## What we believe

1. **One way in.** You talk to one main assistant. It understands, breaks work down, delegates and reports back, so you never have to decide which agent a job belongs to.
2. **Interrupt only when needed.** Everything that needs your decision collects in **Needs you**; everything else carries on quietly.
3. **Boundaries before trust.** Inside its own workspace an agent acts freely. How much it may do beyond that is your choice. Whatever Quokka itself does in your name, in public, with money or beyond undoing always comes to you first, and you see exactly what will happen. The agent CLIs you bring keep their own approval settings, and Quokka tells you which of them ask and which don't.
4. **Your data stays on your machine.** It runs locally by default and depends on no cloud service of ours. The model providers and apps you connect are the exception, and you know which they are.
5. **Bring your own agent.** Use the subscriptions and API keys you already have; Claude Code, Codex and other runtimes plug in. We build the layer above the agents.
6. **Pick up on any device.** Desktop, web and phone show the same assistant and the same progress.
7. **Only what you choose.** Every outside service and every agent is a plugin you control. Account-bound and third-party plugins start off until you add them; read-only web search ships on out of the box so the assistant can answer live questions right away, and turning any plugin off takes everything it had back.

## What we don't do

- **No hosted service.** The first version has no hosted edition and relays no data through our servers.
- **No signing in to subscriptions on your behalf.** You sign in yourself: to the vendor's official CLI, or, if you choose, to the subscription through pi's sign-in, after Quokka tells you the vendor may not allow it.
- **No team or enterprise features.** No organizations, members or admin console.
- **No do-everything showcase.** First make a few scenarios something you can't do without every day.
- **No money.** The first version does no payments, transfers or finance.

## What success looks like

- The author uses it every day for GitHub activity and everyday tasks, and keeps work moving from the phone when away from the desk.
- A technical newcomer installs it, signs in to a subscription they already have, sends their first task within ten minutes, and approves its first boundary crossing on their phone.
- People are willing to let it work freely, because they chose how far it may go, the few things that must never happen by themselves are always asked, and they can look up what went ahead without asking.
