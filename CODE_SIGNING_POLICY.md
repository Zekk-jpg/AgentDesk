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

See [PRIVACY.md](PRIVACY.md).

## Installing and removing

The Windows installer installs AgentDesk for the current user only, with no administrator
rights, and creates Start menu and desktop shortcuts. AgentDesk can be removed from Windows
Settings → Apps; your data folder is kept so that a reinstall finds it, and can be deleted by
hand.
