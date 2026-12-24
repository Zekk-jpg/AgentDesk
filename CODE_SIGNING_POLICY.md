# Code signing policy

AgentDesk's release files are **not code-signed** at the moment. Windows PCs with Smart App
Control turned on block the unsigned installer; elsewhere SmartScreen may warn before it runs.

Official releases are published only on this repository's
[releases page](https://github.com/Zekk-jpg/AgentDesk/releases). They are built from its source
code by the [Release workflow](.github/workflows/release.yml) on GitHub-hosted runners, when a
version tag is pushed.

If releases are signed later, this page will say by whom and which files.

## Team

| Role | Members |
|---|---|
| Committers and reviewers | [Zekk-jpg](https://github.com/Zekk-jpg) |

- Committers may change the source code without further review.
- Reviewers review every change from anyone who is not a committer (pull requests) before it
  is merged.

All team members use multi-factor authentication for GitHub.

## Privacy policy

AgentDesk doesn't collect or send any usage data, analytics or crash reports. It sends data
over the network only:

- to the AI model providers you set up yourself (for example Anthropic, OpenAI, OpenRouter or a
  model server on your own computer), with the conversation content needed for each request.
  What those providers do with it is governed by their own terms;
- to GitHub, to check for and download new versions of AgentDesk. Automatic checks can be
  turned off in Settings → About → Updates ("Check automatically");
- when you open a link, which opens in your web browser.

Your conversations, projects and settings are stored only on your computer. API keys are kept
encrypted with the operating system's credential protection.

## Installing and removing

The Windows installer installs AgentDesk for the current user only, with no administrator
rights, and creates Start menu and desktop shortcuts. AgentDesk can be removed from Windows
Settings → Apps; your data folder is kept so that a reinstall finds it, and can be deleted by
hand.
