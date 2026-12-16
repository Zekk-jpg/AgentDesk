# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

## What is signed

The Windows release files of AgentDesk:

- `AgentDesk.exe`, the application;
- `AgentDesk-<version>-setup-x64.exe`, the installer.

They are built from this repository's source code by the
[Release workflow](.github/workflows/release.yml) on GitHub-hosted runners, when a version tag
is pushed. SignPath checks that each file it signs comes from that workflow run. Every signing
request for a release is approved by hand by an approver (below) before it is signed.

Only AgentDesk's own files are signed. Files that come from other projects, such as the
Electron runtime's libraries, keep the form their projects publish them in.

Signed files carry the product name `AgentDesk` and the release's version; SignPath refuses to
sign files whose version information doesn't match. The rules are in
[`.signpath/artifact-configurations`](.signpath/artifact-configurations).

## Team

| Role | Members |
|---|---|
| Committers and reviewers | [Zekk-jpg](https://github.com/Zekk-jpg) |
| Approvers | [Zekk-jpg](https://github.com/Zekk-jpg) |

- Committers may change the source code without further review.
- Reviewers review every change from anyone who is not a committer (pull requests) before it
  is merged.
- Approvers approve each signing request.

All team members use multi-factor authentication for GitHub and for SignPath.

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
