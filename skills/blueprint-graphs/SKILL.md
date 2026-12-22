---
name: blueprint-graphs
description: "House rules for reading, creating and editing Unreal Blueprint graphs (event graphs, functions, macros, widget and ability Blueprints): layout, function size, getters, self pins, node placement, MCP pitfalls, and how to inspect a Blueprint without changing it. Use before any Blueprint graph edit or Blueprint read."
---

# Blueprint graphs

## Reading a Blueprint

* An MCP read loads the package, and the editor may write loaded packages back on close, so even a read-only look can
  leave a modified `.uasset` in `git status`. `read_graph_dsl` marks the package dirty as well; `find_nodes` with
  `get_node_infos` does not.
* Prefer an offline path when the project has one, for example a commandlet that exports Blueprints to text or JSON. It
  runs in its own process and saves nothing.
* Use Unreal Editor MCP for the graphs you edit.

## Layout rules

The user reads and maintains these graphs by hand; a correct but messy graph costs them a manual cleanup.

* Split a function with 5 or more exec nodes into sub-functions wherever its steps form logical units, for example
  "clear the grid", "build one line", "lay out the columns".
* Lay out the exec flow along straight horizontal lines: align the exec pins of consecutive nodes and never route an
  exec wire up, down or back.
* Do not fan one variable getter (or one cheap pure node) out to many nodes; place a copy next to each consumer.
  An expensive pure call is the exception: it runs again for every consumer and every loop iteration, so make it
  impure or keep its result in a local variable.
* Do not wire a `Self` node unless the compiler warns or fails without it; self is passed implicitly.
* Never let nodes overlap; leave clear space between them so each one is easy to tell apart.
* The finished graph should read like an electrical schematic: neatly placed nodes, as few crossing wires as
  possible, compact but readable.
* Lay the graph out as a table: each column is one step of the flow (an exec node, or a node of the main chain in a
  material), each horizontal band is one partial result.
* Keep the graph narrow: pure nodes that feed a step (getters, conversions) get no column of their own. Stack them
  vertically under the flow line, also under the previous node, and space the steps only as far as these stacks need.
  A short data wire that runs back into a pin just above it is fine.
* No wire passes behind a node. Route long wires along free lanes with reroute nodes, placed only where a lane
  changes height; keep each segment's height change within its length (same-X reroutes draw loops).
* Order inputs so wires do not cross: stack the bands in the input pin order of the node they feed, and for nodes
  where order does not matter (Multiply, Add, Max, Min) connect the higher source to the upper pin.
* Remove empty `Construct`, `Tick` and `PreConstruct` events.

## Editing procedure

* Plan positions before creating nodes: the exec chain on one row, pure inputs in the band right below their consumer.
* Nodes created through MCP land on top of each other unless a position is given. Always pass `pos`, on the 16 px grid.
* After the edit, read the node positions back (`get_node_infos`) and fix overlaps and crossings before reporting
  the work as done.
* Then run `graph_lint.mjs` with measured geometry (`--geom`) and fix every finding before reporting. Positions can
  be correct while wires still run behind nodes, or empty gaps and dead links remain.
* Never drive the editor UI while the user works at the machine: the Slate inspector `Click`, `PressKey`, `Type`,
  `Drag` and `Windows` `select` take the user's mouse and focus. `Snapshot` and `Screenshot` are safe; they capture
  the view as it is. `editor_ui.mjs` and `relayout.mjs` without `--measured` click, so run them only when the user
  allows it. Without them, check the layout with `get_node_infos` and `graph_lint.mjs`, and ask the user to open the
  graph when the current view does not show it.
* When re-laying out an existing graph, never merge duplicated getters back into one node: that undoes the user's
  own cleanup.

## Scripts

Scripts in `scripts/` are Node ES modules (Node 18 or newer, no dependencies). They talk to the Unreal Editor MCP
plugin (Epic's built-in editor MCP, toolsets `BlueprintTools` and `SlateInspectorToolset`), which must be running in
the editor, through the one client of this repository, `mcp/ue_mcp.mjs`: one shared session, an error reply raises, a
write is never sent twice. The endpoint is read from the nearest `.mcp.json` (entry `unreal-mcp`) or from the
environment variable `UE_MCP_URL`. Run a script with `node <path to this repository>/skills/blueprint-graphs/scripts/<name>.mjs`.
A graph path looks like `/Game/Folder/BP_Name.BP_Name:FunctionName`. They change assets in memory only; save the assets
afterwards. Every write is checked (an error reply raises).

* `relayout.mjs <Blueprint asset path> <graph name> [...] [--geom-out <dir>] [--locals]` - re-lays out graphs from the
  node sizes measured in the open editor; `--geom-out` writes the measured geometry of each graph to a JSON file for
  `graph_lint.mjs --geom`. Needs the Blueprint editor maximised and idle; it clicks and presses keys in that window,
  so never run it while someone works in the editor.
  `relayout.mjs --measured <geometry json> <graph path> [--dry] [--locals]` does the same without the editor window
  (geometry from a JSON file, a copy uses the geometry of its original); `--dry` writes nothing and prints the copies,
  lanes and reroute positions. `--geom-cache <file>` (also on `graph_lint.mjs`) keeps measured geometry by node
  signature (type id and pin names): a node without measured geometry takes its height and pin rows from the cache
  (its width only when its input default values equal the cached node's, else the larger of cache and estimate), and
  every measured node updates the file. Nothing is written unless the option points at a file.
  The run: remove reroute nodes, copy cheap pure chains for far consumers, lay out, (with `--locals` keep the outputs
  whose wire finds no lane in a local variable and lay out again), route lanes. Every move of nodes ends in the lane
  step. When a step fails, the whole graph is still laid out (estimated sizes for nodes without measured geometry)
  before the lanes; if that fails too, no lane is routed. The set of connections before and after (reroute nodes
  collapsed, copies mapped to their originals, local getters to their source pin, the value wire of every Set checked)
  is compared: a difference raises. The layout keeps the entry nodes (events, function entry) in one column whose origin is
  the top-most default event or function entry as it is now, and no node stands left of it. The Return node of a side
  branch stands below all nodes in the drop column of its exec wire (right of the branch node's pin plus the drop
  distance), its input tree may go under earlier nodes; the wire drops through one reroute node and runs straight.
* `dedupe.mjs <graph path> [...] [--dry] [--locals]` - copies a cheap pure node (getter, literal, operator, array item,
  math, string and array library call) together with its cheap input chain for every consumer that is far from the
  nearest one. An input that is not cheap (a loop Index, a function input) is wired to the copy from the same source
  pin. A node that reads a clock or a random stream, or takes an input by reference, is never copied. A copy gets every
  default value of the original (an empty text too), read back; a copy that cannot be made is reported and the
  consumer keeps the original. It reports expensive pure nodes and, without `--locals`, outputs of impure nodes that
  feed far consumers. Run `relayout.mjs` afterwards.
  With `--locals`, in a function graph, an output of an impure node (a loop Index, a call result; never a Set) goes into
  a new LOCAL variable of that function (`add_variable` with the graph, a renamed variable is removed again; never a
  member variable) only when it has 2 or more consumer nodes and they are far apart (laid out graph) or its wire found
  no lane within the limit (`relayout.mjs`): one Set right after the exec output, one getter next to every consumer.
  The Set must run before every consumer on every path: every exec entry into the part behind the output that leads
  to a consumer comes from inside that part. Otherwise nothing is created and the reason is printed. The nodes are read
  back from the editor. A failure removes the variable and the nodes again. An event graph, a macro or a collapsed
  graph gets no variable; it is only reported.
* `knots.mjs` (library: `strip`, `add`, `connectionSet`, `checkSetters`, `compareConnections`) - writes link the new
  route first and delete or replace the old one last, so no pin is left without its source. It routes every long data
  wire, wire behind a node or crossing wire along a horizontal lane: straight from the output pin when that line is
  free, else through reroute nodes below the exec row. A lane sits at most two track spacings below the lowest node of
  its x range; a wire with no lane within that limit is kept direct and reported (with 2 or more consumers `--locals`
  keeps it in a variable; in an event graph move the part into a function). A wire whose last leg has no clean way
  keeps that leg behind a node and is reported.
* `literals.mjs <graph path> [...]` - replaces Make Literal nodes with default values on the pins they feed. A literal
  whose output feeds nothing is deleted.
* `graph_lint.mjs <graph path or Blueprint object path> [...] [--geom <geometry json>] [--geom-cache <file>]` - reports overlaps, long data
  wires, wires behind nodes, wire-wire crossings, a cheap pure node whose consumers are spread over more than 250 units,
  and functions with too many exec nodes. It also reports empty space and empty links: an empty gap wider than 100
  units (twice the layout's exec gap) along X over the whole graph, along Y inside a stack of nodes that overlap in
  X (an exec wire's reroute node is not counted), and along a row (a node and the nearest node right of it at the
  same height); a reroute node without input or output, a reroute chain that reaches no node, a pure node whose
  outputs feed nothing, an exec node that nothing calls (dead code), and a local variable of the function that no
  getter reads. It reports an exec wire that is not level (pin rows differ by more than 2 units; reroute nodes
  excluded). A node without measured or cached geometry is estimated: exec wires that touch it are not checked, and
  the notes `estimated geometry` and `exec wires unchecked` list them (notes are not findings).
  Exit code 1 when it finds anything. Its node sizes are estimates unless `--geom` gives measured geometry.
* `graph_layout.mjs [--apply] <graph path or Blueprint object path> [...]` - plans positions from estimated sizes
  (prints them, or moves the nodes with `--apply`). `relayout.mjs` is the measured, better version.
* Libraries, not run directly: `graph_model.mjs` (reads a graph, `write` for checked BlueprintTools calls, size
  estimates), `graph_util.mjs`, `editor_ui.mjs` (Slate inspector helpers; they click, so never use them while the user
  works in that editor), `graph_geom.mjs` (measures real node geometry), `graph_layout2.mjs` (layout from measured
  geometry).
* `node tests/run_tests.mjs` runs the scripts against a fake editor (`tests/fake_editor.mjs`, no Unreal needed). Run
  it after every change to `dedupe`, `knots` or `relayout`; exit code 1 on a failure.

## MCP pitfalls

Facts about the editor MCP `BlueprintTools` (UE 5.8). A wrong call often returns a schema as plain text instead of an
error, so check every edit by reading the graph back, never by the reply.

**Orphan pins**

* `set_pin_value` on an orphaned pin (left behind when a function parameter was removed) crashes the editor
  (`Assertion failed: OwningNode`), and `get_node_infos` lists it like a live pin. If the pin was connected
  (`In use pin X no longer exists`), `break_pins` is enough. If it held a literal (`... specifying non-default value
  no longer exists`), capture the connections, `delete_node`, `create_node` again and rewire. `remove_node_pin` only
  serves nodes with dynamic pins.
* Removing a function or dispatcher parameter does not refresh the existing call nodes: recreate them.

**Writing graphs**

* `write_graph_dsl` appends to a graph, it does not replace it, and it cannot round-trip a graph that was just read
  (it cannot resolve the Blueprint's own member functions, flattens Sequence nodes, binds struct and array pins
  wrongly). Use it only to write a brand-new graph once, in one call; edit existing graphs with the single-node tools.
* In DSL, positional arguments of a member-function call bind to the hidden `self` pin. Use keyword arguments
  (`:Param value`).
* `read_graph_dsl` labels nodes by name, not by owner, and can drop whole branches. Treat it as evidence that something
  is there, never that something is not. Check the `self` pin type with `get_node_infos`.
* `arrange_nodes` collapses the graph into one column and ignores the grid. Use `set_node_position` instead.
* Comment boxes cannot be created through `create_node`; leave grouping comments to the user.
* Argument names are not guessable: `connect_pins` takes `output_pin` and `input_pin`, `create_node` and
  `set_node_position` take `pos`, `find_node_types` needs `graph`, `type_id_filter` and `context_pins` (`[]` is fine).

**Creating nodes**

* `find_node_types` reads a stale action list: variables and parameters added in this session may be missing.
  `create_node` with the guessed id often works anyway, so an absent id is unproven, not wrong. Ids differ from what
  `get_node_infos` reports (`CallFunction|Name` for a call, `|Name` when read).
* A getter id can resolve to a same-named engine property. For own variables use the `Variables|<Category>|Get<Name>`
  id (the category without spaces), not a substring match; otherwise the node wants a `Target`.
* A bool parameter named `bSomething` has no resolvable getter id. Rename it, pass another parameter, or wire the
  function entry pin.
* `Class|<Type>|Set<Prop>` creates a property Set node, not the setter function. When the setter must run (for
  example it pushes the value to Slate), use the function id, with `declaring_class` when the name is ambiguous.
* `Utilities|IsValid` always creates the exec macro; for a plain bool compare with `!=` against an unlinked pin. A
  cast from `Utilities|Casting|CastTo<X>` is always the exec variant: put it on the exec chain and wire both `then`
  and `CastFailed` onward to get pure behaviour.
* Operators are promotable (`Utilities|Operators|GreaterEqual(>=)`, `...|Subtract`). Unlinked they read back under odd
  labels: link pin A first, then set B. A wildcard `Select` refuses option values until its output is linked to a typed
  pin. `FormatText` grows an argument pin per `{Name}` only after `Format` is set.
* A function made with `add_function_graph` is impure. Wiring only its output compiles but the call never runs: put the
  call on the exec chain.
* There is no "call to parent" node for events. Add an empty hook function in the parent and call it from the parent's
  event.
* A parent function with no outputs is event-shaped: `add_function_graph` refuses to override it, use `add_event` with
  the function name. `add_event` with a name that is not inherited creates a named custom event.
* Bind a delegate with `EventDispatchers|CreateEvent` and `set_create_event_function`. The DSL form leaves the delegate
  pin unconnected, so connect the `K2Node_CreateDelegate` output to the Add Delegate input yourself.
* `add_function_param` has no `TSubclassOf<T>` type and fails when `container_type` is passed at all, even `"None"`.
  Map and class variables cannot be added with `BlueprintTools`; use editor Python (`EdGraphPinType().import_text`).

**Assets and calls**

* `BlueprintTools.create`: `asset_type` is the parent class (`/Game/.../BP_X.BP_X_C`). The generic
  `/Script/Engine.Blueprint` opens a modal picker in the editor and MCP hangs. `set_parent` reparents Blueprints and
  Widget Blueprints alike; recompile after.
* `remove_function_graph` keeps the name reserved until a compile and `collect_garbage`.
* `get_node_infos` reports no `connected_pins` on the own outputs of `K2Node_EnhancedInputAction`. Verify the wiring
  on the node it connects to.
* `find_nodes(title=...)` matches the function or member name without spaces, not the display title. An empty title
  returns every node.
* `save_assets` skips packages that are not dirty, and a compile does not dirty them. `AssetTools.duplicate` and
  `UMGToolSet.CreateWidgetBlueprint` may stage the new asset in git; unstage it.
* Each call takes 10 to 15 s on a debug editor, and `remove_variable` triggers a long recompile. Batch calls in one
  MCP session and use a long timeout.
