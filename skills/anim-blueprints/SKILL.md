---
name: anim-blueprints
description: "House rules for Animation Blueprints (AnimInstance classes, AnimGraph, state machines, linked anim layers, notifies, curves): where data is gathered, thread-safe update and Property Access, Fast Path, AnimGraph and state machine layout, LOD, tick and update-rate settings, profiling, and what the editor MCP can and cannot do with them. Use before creating, reading or changing an ABP_ asset, an AnimInstance class, an Animation Layer Interface, or when animation costs frame time."
---

# Animation Blueprints

Rules shared by every Blueprint graph (straight exec rows, one getter copy per consumer, no overlaps, reroutes on free
lanes, splitting large functions) are in `blueprint-graphs` and apply to the Event Graph and the functions of an Anim
Blueprint as well. This skill adds what is specific to animation.

## Where the logic lives

* The Anim Blueprint reads gameplay state and turns it into a pose. It never owns gameplay: no damage, input, spawning,
  timers or decisions that other systems read back. Gameplay talks to animation through variables it exposes, montages
  and anim notifies, never by reading AnimBP variables.
* When the project has a C++ `UAnimInstance` base, the data gathering lives there, in
  `NativeThreadSafeUpdateAnimation`, and the Blueprint keeps the AnimGraph and state machines. It is the same split as
  C++ logic and Blueprint layout in `umg-widgets`.
* One main AnimBP per skeleton family. Variants that differ only in assets (another weapon set, another creature of the
  same skeleton) are Anim Blueprint child classes with asset overrides, or template Anim Blueprints, never a copied
  graph.
* Parts that change with equipment or stance (unarmed, rifle, pistol) are Linked Anim Layers behind an Animation Layer
  Interface: the main AnimBP calls the layer, each item class links its own layer AnimBP. Reusable sub-graphs shared
  between characters are Linked Anim Graphs. Turn on `Enable Linked Anim Layer Instance Sharing` (Class Settings >
  Optimization) when several layers come from one class.
* One-off actions (attack, reload, interact, hit react) are montages played into a Slot, not states driven by bools.
  States are for continuous modes (locomotion, in air, swimming, crouch).
* Choosing among many animations by data (direction, speed band, weapon type) is a Blend Space, a Chooser Table, or
  Motion Matching when the project uses it, not a long chain of `Blend Poses by bool`.

## Data flow and thread safety

The Event Graph runs on the game thread, one Anim Blueprint after another; Epic's guidance names it the most expensive
part of an Anim Blueprint. The update can run on worker threads only when nothing forces it back
(`UAnimInstance::NeedsImmediateUpdate`).

* Leave `Event Blueprint Update Animation` empty and delete it. Gather data in `Blueprint Thread Safe Update Animation`,
  which calls small functions with the `Thread Safe` flag, one per data group: `UpdateVelocityData`,
  `UpdateAimingData`, `UpdateLocomotionState`. This is how Lyra's AnimBPs are built.
* A thread-safe function reads game objects only through Property Access nodes (or a pin's Property Access binding),
  never by calling a getter on the owner. Functions that are not thread safe (`TryGetPawnOwner`, most actor and
  component calls, `Random*` math) fail to compile there; that is the intended check, do not work around it.
* Cache owner references once in `Event Blueprint Initialize Animation` (the owning character, its movement component)
  and read their properties through Property Access in the thread-safe functions.
* Keep every value the AnimGraph and the transition rules read in a member variable, computed once per update. Name
  variables by what they mean (`GroundSpeed`, `bIsFalling`, `bHasAcceleration`, `LocomotionDirection`) and give them
  categories that match the update functions.
* Guard owner data so the Anim Blueprint preview, where there is no pawn, shows a valid idle pose without
  `Accessed None` errors.
* Keep both switches on: Project Settings > General Settings > `Allow Multi Threaded Animation Update`, and the AnimBP's
  Class Settings > Optimization > `Use Multi Threaded Animation Update`.
* Things that force the update back onto the game thread: root motion mode `Root Motion from Everything` when a valid
  root motion is needed (use `Root Motion from Montages Only` unless the design needs more), a debugged instance or any
  breakpoint in the Blueprint in the editor, and the CVars `a.ParallelAnimUpdate 0` or
  `a.ParallelAnimEvaluation 0`. Clear breakpoints and the debug object before profiling.

## AnimGraph: Fast Path

On Fast Path a node copies its inputs straight from member variables instead of running Blueprint VM code each update.

* Feed AnimGraph pins only from member variables, negated bool members, or members of a struct (split pin or
  `Break Struct`). Any math, comparison, function call or `Break Transform` on the pin takes the node off Fast Path:
  compute the value in the update function instead.
* Turn on Class Settings > Optimization > `Warn About Blueprint Usage`, compile, and fix every warning. After compiling,
  each node that stays on Fast Path shows the lightning icon; check them.
* Set node properties that do not change per frame (a sequence, a blend space, a play rate) on the node itself, or once
  from an Anim Node Function, not from a pin wired to a constant variable.
* Use Anim Node Functions (`On Initial Update`, `On Become Relevant`, `On Update`) with thread-safe functions to drive a
  node by data, for example choosing the sequence of a Sequence Player with `Set Sequence` from an Anim Node
  Reference. They replace exposed pins and state-local bools.

## AnimGraph layout

* The pose flows left to right into `Output Pose` along one main horizontal line, the way exec flows in
  `blueprint-graphs`. Each stage is a column: locomotion, then additives and aim offset, then the Slot for montages,
  then layered blends, then IK and Control Rig, then `Output Pose`. The order also matters for the result: IK after the
  Slot corrects feet in montages as well.
* Branch poses (upper body, additive bases) run on parallel bands above or below the main line and join it at the
  blend node they feed, in that node's pin order so pose wires do not cross.
* Save a pose that several stages need with `Save Cached Pose` once, named after its content (`Locomotion`,
  `UpperBodyOverride`), and put a `Use Cached Pose` copy next to each consumer, like one getter copy per consumer.
  A cached pose is evaluated once per frame however many times it is used; a long pose wire across the graph is not
  cheaper, only harder to read.
* Keep the AnimGraph short: a state machine or a linked layer per concern. When the main graph needs more than about
  ten pose nodes on its main line, move a stage into a linked layer or a state machine.

## State machines

* One state machine per concern: locomotion, in air, cover. Nest a machine inside a state, or move it to a linked layer,
  when a machine grows past about ten states.
* Place states on a grid: the entry at the left, the main loop (Idle, Start, Cycle, Stop) on one row, rare states
  (Land, Pivot) on a row below. Transitions should not cross; when many states lead to one (anything to Falling), use a
  State Alias, and route a choice among several targets through a Conduit instead of a fan of direct transitions.
* A state holds little: one player or blend space, at most a small blend. Logic that differs per state belongs in Anim
  Node Functions or in the update functions.
* A transition rule reads one member bool, or a simple comparison of member variables. Every rule is Blueprint code
  evaluated on each update while its source state is active; compute anything more in the update function.
* For "leave when the animation ends", use `Automatic Rule Based on Sequence Player in State` instead of a rule that
  compares `Time Remaining`.
* Prefer `Inertialization` blends on transitions to long crossfades: only the target pose is evaluated. It needs an
  `Inertialization` (or `Dead Blending`) node downstream of the state machine, before `Output Pose`. Check that one is
  there whenever you add such a transition.
* Keep `Max Transitions Per Frame` at its default (3) unless chained conduits need more, and leave
  `Skip First Update Transition` and `Reinitialize on Becoming Relevant` on unless a state must keep its time.
* Sync Groups (or sync markers on the sequences) keep walk, jog and run feet in phase during blends. Give every
  locomotion cycle in a blend the same group name, set by the state, not by hand on each player.

## Notifies and curves

* Frequent notifies (footsteps, VFX) are native `UAnimNotify` classes or the engine's own notifies. A Blueprint notify
  runs Blueprint code on the game thread each time; a Blueprint `Notify State` with `Received_NotifyTick` runs it every
  frame.
* Notifies are not a timing guarantee for gameplay: they can be skipped by LOD, update-rate throttling, montage blend
  out, or an off-screen mesh that does not tick. Gameplay that must happen (damage windows, spawn points) uses montage
  notifies with `Branching Point` timing or a gameplay-side timer, and checks for a skipped end notify.
* A continuous value (foot locking, weapon lowering, distance to a landing) is an animation curve read in the update
  function, not a pair of notifies that set a bool.
* Remove curves nothing reads. Every curve is evaluated and blended; material and morph target curves also cost game
  thread time.

## Cost and LOD

* Give expensive nodes a `LOD Threshold`: IK, Control Rig, Layered blend per bone, Look At, AnimDynamics and RigidBody,
  Copy Pose From Mesh. Above the threshold LOD the node passes its input through.
* Use skeletal mesh LODs with bone reduction for distant characters; nodes that drive removed bones stop costing.
* `Visibility Based Anim Tick Option` on the skeletal mesh component: the engine default is
  `Always Tick Pose and Refresh Bones`, and `ACharacter` sets its mesh to `Always Tick Pose`. For NPCs and crowds use
  `Only Tick Pose When Rendered` or `Only Tick Montages When Not Rendered`, unless gameplay reads sockets or bone
  positions of unseen meshes (aiming from a hidden muzzle, hit boxes on server). Dedicated servers usually need the
  pose ticked for root motion and hit detection; check before changing it there.
* For many animated characters, use the Animation Budget Allocator plugin (`SkeletalMeshComponentBudgeted`, enable
  with `Enable Animation Budget`, budget in `a.Budget.BudgetMs` per scalability level). Epic prefers it to Update Rate
  Optimizations (`Enable Update Rate Optimizations` on the component); registering a component with the budgeter turns
  its URO off, so do not tune both on one mesh.
* `Component Use Fixed Skel Bounds` on meshes that do not need bounds from the Physics Asset skips the per-frame bounds
  update.
* Modular characters (head, body, armour parts on one skeleton) run one AnimBP on the leader mesh and set the others
  with `Set Leader Pose Component`. `Copy Pose From Mesh` costs a full pose copy and an AnimBP per part; use it only when
  the parts need their own post-processing. Never give each part its own full AnimBP.
* Post-process AnimBPs (physics, dynamics) assigned on the skeletal mesh asset run on every instance of that mesh. Give
  them a LOD threshold too.

## Profiling

* `stat anim` and `stat game`; Unreal Insights with `-trace=default,animation` for per-instance timing; the Rewind
  Debugger for pose, curve and notify history.
* In Insights, `FParallelAnimationCompletionTask` on the game thread is what remains after the update went parallel.
  Event Graph and Blueprint VM time on the game thread means something still forces the immediate update.
* `a.Budget.Debug.Enabled 1` and Stat > Advanced > `AnimationBudgetAllocator` for the budgeter; the component's
  `Display Debug Update Rate Optimizations` for URO.
* `showdebug animation` in PIE prints the active states, montages, sync groups and curves of the viewed pawn.
* Check the Compiler Results for Fast Path warnings and the lightning icons after every AnimGraph change.

## Editing through MCP

The Unreal Editor MCP of 5.8 has no toolset for anim graphs. `BlueprintTools` treats an Anim Blueprint as a Blueprint;
`AnimationAssistantToolset` covers Sequencer and Control Rig, not Anim Blueprints.

* The Event Graph and functions of an Anim Blueprint are ordinary K2 graphs: the `blueprint-graphs` rules and pitfalls
  apply, including that an MCP read can leave the package modified.
* Reading the AnimGraph, state machines and transition graphs with `list_graphs`, `find_nodes` and `get_node_infos` is
  untested. Creating anim graph nodes, states and transitions with `create_node` is unproven: treat every such call as
  an experiment, read the result back, compile, and look at the graph before reporting it as done. When it does not
  work, give the user exact steps for the editor instead of forcing it through Python.
* `add_function_graph` has no parameter for the `Thread Safe` flag, and no `BlueprintTools` call sets it. Create the
  function, then ask the user to tick `Thread Safe` (or set it from editor Python and confirm in the Details panel), and
  compile: the compiler reports every non-thread-safe call in it. Do not tick it yourself through the Slate inspector:
  that takes the user's mouse (see `blueprint-graphs`). Better, design so no new flag is needed: compute the data in
  the C++ `UAnimInstance` and let the graphs read its members.
* `Switch on Gameplay Tag` is not thread safe (it calls `NotEqual_TagTag`). A wildcard `Select` does not rebuild its
  option pins when an enum is connected to its index through MCP. Choose by enum or tag in C++.
* `delete_node` and `connect_pins` work inside state, transition and blend space sample graphs; `create_node` does
  not. A getter there cannot be pointed at another variable, so a state that must read new data keeps reading the
  variable it reads now, and the new value is written into that variable.
* A pin can read a variable through a Property Access binding with no getter node. Before removing a variable,
  compile and read the `ErrorMsg` of every node: a broken binding shows as "Invalid field".
* Class Settings such as `Use Multi Threaded Animation Update` and `Warn About Blueprint Usage` are properties of the
  Anim Blueprint asset, not of its class default object. Check their values in the Class Settings panel after changing
  them from a script.
* Compile the Anim Blueprint after each change and read the compiler messages: Fast Path, thread safety and missing
  inertialization are reported only there.

## Verification

* Compile with no warnings. Check the lightning icons on the AnimGraph nodes.
* Look at the result in the Anim Blueprint preview (idle pose, no errors without a pawn) and in PIE with
  `showdebug animation`: states change as expected, montages blend in and out through the slot, feet stay in sync.
* After a performance change, compare `stat anim` or an Insights trace before and after, with breakpoints and the debug
  object cleared.
