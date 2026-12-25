# Microsoft Store submission

Texts for the Partner Center form of **AgentDesk Studio** (product type: MSIX or PWA app).

## Properties

- Category: Developer tools
- Privacy policy: https://github.com/Zekk-jpg/AgentDesk/blob/main/PRIVACY.md
- Website: https://github.com/Zekk-jpg/AgentDesk
- Support: https://github.com/Zekk-jpg/AgentDesk/issues
- Uses live generative AI: yes, wherever the form asks.

## Description

> Needs an AI model: either an account and API key of a provider such as Anthropic, OpenAI or
> OpenRouter (their prices apply), or a model server on your own computer, which needs no key.
> Git features need Git for Windows.
>
> AgentDesk Studio lets you run a software project like a small company. You are the boss: set up
> departments, give each its own AI agents, and tell them what you want built.
>
> - Describe your project to the consultant, and it proposes departments, agents and rules. You
>   decide what is set up.
> - Agents answer in their department's chat, give each other tasks and ask other departments.
> - Changes to files wait for your approval, with a view of every changed line.
> - Commands run only when you allow them.
> - Rules you make apply to every agent, including token limits the app enforces.
> - Commit, fetch, pull and push from the app.
>
> The replies, code and other content agents write are generated live by AI models and can be wrong
> or unsuitable. Check them before you use them. To report inappropriate AI content, choose
> "Report AI content" in a message's menu or in Settings.
>
> Your projects, chats and settings stay on your computer. What an agent needs for a reply is sent
> to the AI provider you chose. API keys are stored encrypted. No usage data is collected.
>
> AgentDesk is open source (MIT license).

## Why the app needs runFullTrust

> AgentDesk Studio is a desktop (Electron) development tool. It reads and changes files in project
> folders the user picks, runs Git, and runs build or test commands that the user allows. This needs
> the normal rights of a desktop app. It doesn't ask for administrator rights.

## Notes for certification

> The app shows live generative AI content. Users can report it with "Report AI content" in the
> menu (⋯) of an agent's message, or in Settings under About.
>
> No sign-in or account with us is needed, and we sell nothing. Replies need an AI model. An API key
> is optional: the app also works without one, with a local model server such as Ollama.
>
> To try it without a key:
> 1. Install Ollama and run: ollama pull qwen3:4b
> 2. In the app, choose + next to Workspaces and pick an empty folder.
> 3. In the Workspace tab choose Add provider, then the type "Local or other (OpenAI-compatible)",
>    with the address http://localhost:11434/v1 and no key.
> 4. Choose + Add agent above the chat, pick the model, and write a message.
