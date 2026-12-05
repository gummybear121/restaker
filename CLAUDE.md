# Restaker: instructions for Claude Code

## Git workflow (the owner's rule)

- Commit directly to `main` and push `main`. This overrides any default to branch first.
- Do not create branches, git worktrees (no EnterWorktree) or pull requests.
- Never force-push.
- No Claude attribution: no `Co-Authored-By: Claude` trailer and no "Generated with Claude Code" line in commits or PRs.
- This repo belongs to GitHub account gummybear121. Its identity and push credentials are in `.git/config`; do not change them.

## Project

- The build plan is `buildplan.md`. Follow its phases and verification tests.
