---
name: materials
description: "House rules for Unreal materials: choosing between a new Material, a Material Instance and a Material Function, master material design, static switches and shader permutations, usage flags, parameters and groups, material graph layout, per-pixel cost (blend mode, samplers, texture packing, vertex math, preshaders), Nanite, WPO and PDO, runtime parameters (MPC, Custom Primitive Data, dynamic instances), profiling, and pitfalls of the editor MCP MaterialTools. Use before creating, reading or changing an M_, MI_, MF_ or MPC_ asset, or when a material costs GPU time or shader compile time."
---

# Materials

The table layout rule in `blueprint-graphs` (each column one step of the main chain, each band one partial result,
no wire behind a node) applies to material graphs too. This skill adds what is specific to materials.

## Choosing the asset

Epic's decision order (`material_basics`, the skill that ships with the editor MCP):

1. Search for an existing Material or Material Instance that already covers the need.
2. If a fitting parent exists, create a Material Instance of it.
3. Create a new Material only when nothing close enough exists. Each new Material adds shaders for every usage, static
   switch combination, quality level and platform, and compile time for everyone on the project.

* Before creating graph logic, search for Material Functions that already do it (the engine ships many under
  `/Engine/Functions`). Create a new function only when the logic is shared by several materials.
* A material that differs from an existing one only by textures, colours and numbers is an instance, never a copy.

## Master materials and instances

* Keep a few master materials per surface class: opaque props, characters, foliage, landscape, decals, UI, translucent
  VFX. Each master exposes what its instances vary; instances never need a graph of their own.
* Every unique combination of static parameter values (static switch, static component mask) used by an instance is a
  separate set of shaders. An instance that overrides base properties (`Blend Mode`, `Shading Model`, `Two Sided`) is
  one as well. N independent switches allow 2^N combinations: keep them few on a master.
* Use a static switch to remove an expensive feature that most instances do not use (detail normal, parallax, a second
  UV set with its samples). For a cheap difference (a tint, a multiplier, a lerp between two values) use a scalar or
  vector parameter: no new shaders.
* When a switch changes what the material fundamentally is (opaque against translucent, lit against unlit), make a
  separate master instead.
* Make instance hierarchies shallow: a master, a shared instance per family (`MI_Rock_Master`), then leaf instances.
  Set static switches as high in the hierarchy as possible, so leaf instances share shaders.
* Usage flags (`Used with Skeletal Mesh`, `Used with Niagara Sprites`, `Used with Instanced Static Meshes`, ...) each
  add shader variants. Tick only those the material is really used with. `Automatically Set Usage in Editor` ticks a flag
  silently when the material is assigned in the editor; review the Usage list of a master before you finish. In a
  cooked build a missing flag cannot be set, and the mesh renders with the default material.

## Parameters

* Name a parameter by what it controls, in words the artist uses: `Base Color Tint`, `Roughness Scale`,
  `Normal Strength`, `Emissive Intensity`. One name means one thing across all masters of the project, so instances
  and Blueprints can set the same name everywhere.
* Put every parameter in a group and give groups a numbered order (`01 Base`, `02 Normal`, `03 Detail`, `04 Emissive`)
  so the instance editor reads top to bottom like the graph. Use `Sort Priority` inside a group.
* Defaults make the master's own preview look right and give a valid result in an instance that overrides nothing.
  A neutral normal is (0, 0, 1), not zero. A texture parameter's default is a real texture of the right type
  (a flat normal for normals, a white or grey mask), never left empty.
* Fill the `Desc` field of parameters whose effect or range is not obvious; it shows as a tooltip on instances.
* Use slider ranges (`Slider Min` / `Slider Max`) for scalars with a meaningful range.

## Graph layout

* The graph reads left to right into the material output node at the right edge. Each output pin that is in use (Base
  Color, Metallic, Specular, Roughness, Emissive, Opacity, Normal, World Position Offset) gets its own horizontal band,
  stacked in the pin order of the output node so wires do not cross.
* In each band: parameters and coordinates at the left, texture samples in the next column, then math, then the
  connection to the output. A band that grows beyond a screen becomes a Material Function with a clear name.
* Compute shared values once and hand them on with Named Reroutes: one declaration where the value is made (`UV_Base`,
  `WorldAlignedMask`, `DetailBlend`) and a usage node next to each consumer, instead of long fan-out wires across the
  bands. This is the material version of one getter copy per consumer.
* Cheap constants: set the value on the node's own pin default (`Const A` / `Const B` of Multiply, Add, Lerp), not
  through a separate Constant node, unless the constant feeds several nodes and has a name.
* Plain reroutes (knots) only to carry a wire along a free lane, as in `blueprint-graphs`.
* Each band in its own comment box named after the output it feeds (`Base Color`, `Normal`, `WPO`). Comments that
  describe *why* (a magic number, a platform workaround) sit next to the node.
* Make/Break Material Attributes only where attributes are really blended as sets (material layers, blending two
  surfaces); otherwise wire the output pins directly.
* Material Functions: inputs on the left, outputs on the right, each input with a description and a preview value,
  `Expose to Library` with a category when other materials should find it.
* No dead nodes: remove expressions that feed no output before you finish.

## Per-pixel cost

* Blend mode, cheapest first: Opaque, Masked, Translucent. Masked costs in every pass it is drawn in (base pass,
  depth, shadows), and with Nanite it takes the programmable rasterizer: Epic says masked-out pixels there cost nearly
  as much as drawn ones. Translucency costs overdraw for every layer on screen.
* Fading geometry in and out: `Masked` with `DitherTemporalAA` on the opacity mask, not translucency.
* Translucent lighting mode: pick the cheapest that looks right; `Surface ForwardShading` is the most expensive. VFX and
  UI that need no lighting are `Unlit`.
* `Two Sided` only where back faces are seen.
* Texture samples are the main cost. Sample each texture once and reuse the result through Named Reroutes.
* Pack grey masks into the channels of one texture (for example R occlusion, G roughness, B metallic) with compression
  `Masks (no sRGB)`. Normal maps use `Normalmap` compression. Data textures never have sRGB on.
* Most platforms allow 16 samplers per material. Set `Sampler Source` to `Shared: Wrap` or `Shared: Clamp` on samples
  that do not need their own filtering; this lifts the limit and frees sampler slots.
* Math that combines only parameters and constants runs once per draw on the CPU (a preshader), not per pixel. Group it
  before it meets per-pixel values: `Texture * (Tint * Intensity)`, not `(Texture * Tint) * Intensity`.
* Math that is linear across a triangle (UV tiling and offset, world-space projections, per-object values) runs in the
  vertex shader through `Customized UVs` or a `Vertex Interpolator` node instead of per pixel.
* `If` and `Switch` nodes are not branches: the GPU computes every input and selects one. To remove work, use a static
  switch, `Quality Switch`, `Feature Level Switch` or `Shading Path Switch`.
* Expensive nodes per pixel: the `Noise` node (bake it into a texture), Scene Color and Scene Texture reads, `Depth
  Fade` on large translucent surfaces, loops in Custom HLSL. Use them only where their cost is measured.
* Platform scaling: lower-quality branches with `Quality Switch`, mobile paths with `Feature Level Switch` or
  `Shading Path Switch`. Check the result with the material editor's Platform Stats.

## World Position Offset, Pixel Depth Offset and Nanite

* World Position Offset makes Nanite use the programmable rasterizer and invalidates cached Virtual Shadow Map pages
  every frame the vertices move. Set `Max World Position Offset Displacement` on the material (or as an instance
  override) to the real maximum, so cluster culling and bounds stay tight. On components and foliage types, use
  `World Position Offset Disable Distance`, or turn `Evaluate World Position Offset` off where nothing moves.
* Pixel Depth Offset makes the pixel shader write depth: it loses early depth rejection and is expensive in shadow
  passes, especially on Nanite meshes. Use it only for the blend it is made for, never on large surfaces or foliage.
* Nanite foliage: geometry leaves on an opaque material are cheaper than masked cards.
* Keep the Nanite tessellation `Magnitude` (displacement) as small as the look allows; large values widen culling bounds
  and cost in Virtual Shadow Maps.

## Runtime parameters

* Values shared by the whole world (wind, wetness, time of day, a global tint) go into a Material Parameter Collection.
  Changing an MPC value recompiles nothing. A material can reference at most 2 collections.
* Per-object variation (colour, damage, a random seed) uses Custom Primitive Data on the component, or
  `PerInstanceCustomData` on instanced and hierarchical instanced meshes. Both keep draw calls merged and work with
  Nanite, with no dynamic material instance.
* When a dynamic material instance is needed, create it once (Begin Play or construction), keep the reference, and
  only set parameters afterwards. Never create one per tick or per hit. Each one is a unique material, so meshes using it
  no longer merge with others.
* An animated value that only depends on time (pulse, scroll, flicker) is computed in the material from `Time`, not set
  from a Blueprint Tick.

## Project-wide permutations

* Project Settings > Rendering has switches that add shader permutations to every material: `Support Stationary
  Skylight`, `Support low quality lightmap shader permutations`, `Support PointLight WholeSceneShadows`,
  `Support Sky Atmosphere Affecting Height Fog`, `Support Hardware Ray Tracing`, and others. Turning off unused ones
  shortens shader compiles for everyone, but it is a project decision: propose it with the list, do not change it.

## Profiling

* The material editor's Stats panel: instruction counts per shader, texture samplers, texture lookups. Compare against
  the project's other masters of the same class rather than an absolute number. Platform Stats for the target
  platforms.
* Viewport view modes: Optimization Viewmodes > `Shader Complexity`, `Quad Overdraw`; Nanite Visualization >
  `Overdraw`, `Evaluate WPO`, `Programmable Raster`.
* `stat GPU`, `ProfileGPU` (Ctrl+Shift+,) or Unreal Insights with the GPU channel for real pass timings.
* Shader compile cost: after adding a static switch, a usage flag or a base property override, watch how many shaders
  the editor compiles (the counter at the bottom right). A jump in the hundreds means a new permutation set.

## Editing through MCP

Facts about the editor MCP `MaterialTools` and `MaterialInstanceTools` (`EditorToolset`, UE 5.8). Like
`BlueprintTools`, a read loads the package; check `git status` after a read-only look.

* `add_expression` takes `x` and `y`; always pass them, planned on the layout above. Nodes created without a position
  pile up at the origin.
* There is no tool to move an expression. Set its `material_expression_editor_x` and `material_expression_editor_y`
  with `ObjectTools.set_properties`, then check the positions in the editor.
* `layout_expressions` places only expressions that reach an output, one column per depth and stacked rows, and leaves
  every other node where it was. It does not know bands, reroutes or comments: use it at most as a first pass, never as
  the final layout.
* Parameter names, groups, defaults and node constants are properties of the expression: set them with
  `ObjectTools.set_properties` (`parameter_name`, `group`, `sort_priority`, `default_value`, `const_a`, ...). Read the
  names with `ObjectTools.list_properties` first; they are not guessable.
* `connect_expressions` and `connect_to_output` raise on failure, but still read the wiring back with
  `get_expression_inputs` and `get_property_input`. Pin names come from `get_expression_input_names` and
  `get_expression_output_names`; the empty string is the default output.
* Edits do not compile. Call `recompile` once after a set of edits; it raises with the compile errors. Recompiling a
  Material Function also recompiles every material that uses it, so batch function edits.
* `delete_unused_expressions` deletes every expression that no output reaches, parameters included. Instances that
  override such a parameter lose that override silently. List what it would remove (`get_expressions` against the
  connected set) before calling it on a master.
* `FunctionInput` and `FunctionOutput` exist only in Material Functions; `add_expression` refuses them in a Material.
* `create_material` warns about compile cost for a reason: follow "Choosing the asset" before calling it.
* `MaterialInstanceTools.set_static_switch_parameter` compiles a new shader permutation for that instance. Prefer
  setting static switches on a shared parent instance.
* `set_parameter_override(..., False)` on a scalar, vector or texture parameter discards the old value; turning the
  override back on restores the parent value, not the old one. Static switches and component masks keep theirs.
* `clear_parameters` drops every override of an instance. Read them with `list_parameters` first if they may be needed.

## Verification

* `recompile` without errors, and the Stats panel checked: no unexpected rise in instructions or samplers, no new
  permutation from a switch nobody uses.
* Look at the material in the material editor preview and on a real mesh in the level, in light and in shadow, at near
  and far distance. For a master, check at least one instance that overrides nothing and one that overrides everything.
* After a performance change, compare the shader complexity view or a GPU profile before and after.
