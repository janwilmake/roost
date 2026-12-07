# Install Roost on a Mac from source

Paste this into Claude Code:

```text
Install Roost for me. Follow the steps in https://github.com/janwilmake/roost/blob/main/docs/install-from-source.md
```

Claude builds the app, adds the `roost` command, and tells every Claude session about Roost. To install by hand, do the same steps.

## Steps

Do these steps in order. Tell the user what you did at the end. In the commands, `$ROOST` is the folder of the clone.

1. **Check the requirements.** You need macOS 13 or later, Node 20 or later (`node -v`), `jq` (`jq --version`), and Swift (`swiftc --version`). If Swift is missing, ask the user to run `xcode-select --install`, and stop until it is installed.
2. **Clone.** Clone `https://github.com/janwilmake/roost` into `~/roost`, unless the user names another folder. If the clone already exists, run `git pull` in it.
3. **Build.** In `$ROOST`, run `./scripts/build-app.sh`. It builds `~/Applications/Roost.app`. Run it again after a change of the Node version or a move of the folder.
4. **Add the command.** Run `mkdir -p ~/.local/bin && ln -sf "$ROOST/bin/roost.js" ~/.local/bin/roost`. If `~/.local/bin` is not on the `PATH`, tell the user.
5. **Add the picture hook.** It gives each session without a picture the command that sets one, and on `Stop` it holds the turn until the session sets it. This command keeps every other setting and adds the hook to both events only once:

   ```bash
   f=~/.claude/settings.json; [ -f "$f" ] || echo '{}' > "$f"
   jq --arg cmd "$ROOST/bin/picture-hook.sh" \
     'reduce ("UserPromptSubmit", "Stop") as $e (.; if any(.hooks[$e][]?.hooks[]?; .command == $cmd) then . else .hooks[$e] += [{hooks: [{type: "command", command: $cmd, timeout: 5}]}] end)' \
     "$f" > "$f.tmp" && mv "$f.tmp" "$f"
   ```

6. **Add the skill.** Run `mkdir -p ~/.claude/skills && ln -sfn "$ROOST/skills/roost" ~/.claude/skills/roost`. Every session sees the `roost` skill, which tells it to keep its notes, badge and picture current after each turn.

   Your own rules, for example where to find a contact's photo, go in `~/.roost/rules.md`. A repository can add its own rules in a section headed `Roost` in its `CLAUDE.md` or `AGENTS.md`. They replace your rules on the points they cover.

7. **Open Roost.** Run `open ~/Applications/Roost.app`. Tell the user that macOS asks once for permission to control Terminal, and that Roost needs it. The hook and the skill work in sessions that start after the install.
