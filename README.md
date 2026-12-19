# unreal-agent-craft

Opinionated house rules for an AI agent that edits Unreal Engine Blueprint graphs, UMG widgets, Animation Blueprints and
materials through the Unreal Editor MCP. The rules come from real project work, Epic's documentation and the engine
source: they say how a graph, widget or material should look, what it costs, how to edit it safely, and which MCP calls
fail in ways that are hard to see.

## Skills

| Skill | Use before |
|---|---|
| [`blueprint-graphs`](skills/blueprint-graphs/SKILL.md) | reading, creating or editing a Blueprint graph. Layout rules, editing procedure, MCP pitfalls, helper scripts. |
| [`umg-widgets`](skills/umg-widgets/SKILL.md) | any UMG work: C++ versus Widget Blueprint, panel choice, layout, UI performance, designer previews, defaults. |
| [`anim-blueprints`](skills/anim-blueprints/SKILL.md) | any Animation Blueprint work: data flow, thread-safe update, Fast Path, AnimGraph and state machine layout, LOD and tick settings. |
| [`materials`](skills/materials/SKILL.md) | any material work: new material versus instance, master materials, permutations, graph layout, per-pixel cost, Nanite, runtime parameters, `MaterialTools` pitfalls. |

`blueprint-graphs/scripts/` holds Node scripts that lint and re-lay out graphs through the editor MCP endpoint, and
`mcp/ue_mcp.mjs` is the one client they share: it also calls any toolset from the command line, saves images, and runs
editor Python (`py`).

## Install for Claude Code

```bash
claude plugin marketplace add lDaeval/unreal-agent-craft
claude plugin install unreal-agent-craft@unreal-agent-craft
```

The marketplace and the plugin are both named `unreal-agent-craft`, so the install id repeats the name.

## Use from Codex or another agent

Add the repository as a git submodule and point your `AGENTS.md` at the skill files:

```bash
git submodule add https://github.com/lDaeval/unreal-agent-craft.git .agents/unreal-agent-craft
```

```markdown
| Skill | Read before |
|---|---|
| `.agents/unreal-agent-craft/skills/blueprint-graphs/SKILL.md` | reading or editing any Blueprint graph |
| `.agents/unreal-agent-craft/skills/umg-widgets/SKILL.md` | any UMG work |
| `.agents/unreal-agent-craft/skills/anim-blueprints/SKILL.md` | any Animation Blueprint work |
| `.agents/unreal-agent-craft/skills/materials/SKILL.md` | any material, material instance or material function work |
```

After cloning your project, run `git submodule update --init`.

## Requirements

* Unreal Engine 5.x with the Unreal Editor MCP plugin (Epic's built-in editor MCP, toolsets `BlueprintTools`,
  `MaterialTools`, `MaterialInstanceTools`, `UMGToolSet`, `SlateInspectorToolset`) enabled, for the MCP parts of the
  skills. The pitfalls were collected on 5.8.
* Node 18 or newer for the scripts and the client (no packages to install).
* The endpoint is read from the nearest `.mcp.json` (entry `unreal-mcp`, searched from the client folder and the
  working directory upwards), or from the environment variable `UE_MCP_URL` (default `http://127.0.0.1:8000/mcp`).

## Prior art

* [UE5 Style Guide by Allar](https://github.com/Allar/ue5-style-guide) - naming and asset conventions. These skills
  do not repeat it.
* Epic's "Optimization Guidelines for UMG" - related reading for the UI performance rules in `umg-widgets`.
* Epic's "Animation Optimization" and "Animation Budget Allocator" pages, and the Lyra sample's Animation Blueprints -
  the basis of the performance rules in `anim-blueprints`.
* Epic's "Working with Nanite-Enabled Content" and the `material_basics` skill that ships with the editor MCP - the
  basis of the Nanite rules and the asset decision order in `materials`.

## License

MIT. See [LICENSE](LICENSE).
