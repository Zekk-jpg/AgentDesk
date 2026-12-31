# Privacy policy

AgentDesk doesn't collect or send any usage data, analytics or crash reports. It sends data
over the network only:

- to the AI model providers you set up yourself (for example Anthropic, OpenAI, OpenRouter or a
  model server on your own computer), with the content needed for each request: your messages
  and attachments, instructions and rules, and what agents read, such as project files or the
  output of commands. What those providers do with it is governed by their own terms;
- to OpenRouter's public model list (openrouter.ai), when the consultant compares models of a
  provider that doesn't publish test scores itself. The request contains no key and nothing you
  wrote, but as with any web request OpenRouter can see your IP address;
- to GitHub, to check for and download new versions of AgentDesk. Automatic checks can be
  turned off in Settings → About → Updates ("Check automatically"). Copies from the Microsoft
  Store don't do this: the Store updates them;
- when you fetch, pull or push, to the Git server your project uses;
- when a command you allowed an agent to run uses the network;
- when you open a link, which opens in your web browser.

Your conversations, projects and settings are stored only on your computer. API keys are kept
encrypted with the operating system's credential protection. Removing a provider deletes its key.

"Report AI content" opens a new public issue on GitHub in your browser. AgentDesk doesn't put any
of your content into it; you decide what to write.

Questions: open an issue at https://github.com/Zekk-jpg/AgentDesk/issues.
