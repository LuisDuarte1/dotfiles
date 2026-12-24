# dotfiles

Linux (x86_64) workstation setup: i3 and Hyprland (hy3), Kitty, Zed, tmux, and the
[pi](https://pi.dev) coding agent with local extensions. System packages come from a Nix flake,
and config files are plain symlinks made by `install.sh`.

> These are my personal dotfiles, shared as-is. They're tuned to my own machines and change
> whenever I feel like it, so I'm not taking issues or feature requests, and nothing here is
> supported. That said, you're very welcome to read, copy, fork or borrow any of it: do whatever
> you like with it. If you run `install.sh`, read it first; it was written for my setup, not yours.

```bash
git clone https://github.com/LuisDuarte1/dotfiles ~/dotfiles
cd ~/dotfiles && ./install.sh
```

`install.sh` installs Nix if needed, installs the flake into your Nix profile, installs a few
non-Nix tools (nvm, rustup, pyenv, Docker), links configs, and enables the user timers. Re-run it
at any time. `dotfiles-sync` re-links pi resources and re-renders the config files that tools
rewrite at runtime.

## Highlights

- `pi/extensions/`: subagents with a live inspector, deferred subagents and codemode scripts,
  `/btw` side sessions in git worktrees, auto-retry, MCP profiles, compaction that edits the last
  summary instead of rewriting it. Provider-native web search ships disabled: drop
  `-extensions/web-search/index.ts` from `extensions` in the settings to use it.
- `hypr/agent-layout/`: snapshots and restores pi agent terminals together with their hy3 layout.
- `nix/`: reproducible builds of pi and several pi extensions, with small patches.
- `bin/`: review helpers for GitHub/GitLab (`solve-mr-comments`, `update-pr-description`, …).

## Overlays

Machine- or employer-specific config belongs in a separate repo that layers on top of this one:
shell drop-ins, settings fragments, an auth hook, extra pi extensions/agents. The hooks are listed
in [AGENTS.md](AGENTS.md#overlay-hooks). The shipped `overlays/sandbox/` profile is activated by
infrad's sandbox bootstrap and swaps provider-native web search for `pi-web-access`.

## License

MIT, see [LICENSE](LICENSE).

`pi/prompts/improve-codebase-architecture.md` and `pi/prompts/improve-codebase-architecture/`
are adapted from Matt Pocock's [skills](https://github.com/mattpocock/skills), also MIT; his
notice is in [that directory's LICENSE](pi/prompts/improve-codebase-architecture/LICENSE).
