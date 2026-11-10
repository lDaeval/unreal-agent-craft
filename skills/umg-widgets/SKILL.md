---
name: umg-widgets
description: "House rules for UMG widgets: what lives in C++ and what in the Widget Blueprint, panel choice (Overlay, box panels, Canvas), padding and layout conventions, UI performance (draw calls, ticking, bindings, visibility, lists), Designer defaults and overrides, truthful designer previews, style tables, and how widget work is verified. Use when creating or changing a UserWidget class, a WBP_ asset, its layout, styles or preview data, or when UI costs frame time."
---

# UMG widgets

Graph layout rules for widget Blueprints are in `blueprint-graphs`.

## C++ and Widget Blueprint

* Widget logic may live in C++: data, state and behaviour (gathering what to show, hover, interactivity).
* Widget layout must live in the Widget Blueprint: the widget tree, which child widgets are created and where they
  go, textures and brushes, visibility, texts, sizes and paddings. C++ never builds or styles widgets; it reports new
  data to the Blueprint through a `BlueprintImplementableEvent`.
* Design-time preview data belongs to the Blueprint as well: an instance-editable `Preview` variable shown from
  `Event PreConstruct` when `IsDesignTime` is true. Take the samples from real data.

## Designer values are defaults

* The value set in the Designer is the default. Do not copy it into a variable that a graph always applies: the
  Designer value then never shows, and per-instance tuning stops working.
* When subclasses or instances must differ, add a `bOverrideX` flag next to the value and apply the value only when
  the flag is set.
* Graphs set only what depends on data: texts, icons by kind, visibility by state. Static values (slot paddings,
  default colours) stay in the Designer.

## Layout conventions

* A widget of the tree is a variable (`Is Variable`) only when a graph or the C++ class refers to it: a text set from
  data, a visibility, a brush, a bound event, a `BindWidget`. Panels, dividers, frames, spacers and labels with a fixed
  text stay non-variables. Widgets created through MCP are variables by default, so reset `bIsVariable` on every widget
  you add or touch, and again after a graph stops using one. Check the list of variables before finishing: compare the
  widget tree of a Blueprint export with the variable get and set nodes (the output pin carries the widget name) and
  the C++ `BindWidget` names.
* Left and right paddings are equal; most margins are 6. To fix an uneven pair, keep the left value and mirror it,
  so left-aligned content does not move. A gap between siblings is not a margin.
* No padding on a wrapper slot when its children already pad themselves.
* No SizeBox where an Overlay or the brush size is enough, and no chains of single-child Overlays or SizeBoxes.
* Panel choice, including the narrow cases for a CanvasPanel, is in "Panels and draw calls" below.
* A frame that wraps content is a `Border` background, not an `Image`: an Image in an Overlay adds its brush
  `ImageSize` to the desired size. A decorative Image that must stay goes into a SizeBox with width and height
  overrides of 0.
* A frame fits inside its widget; never stretch it past the widget with negative outsets.
* Text that Figma fills with a vertical gradient maps to a font material (a material instance on the text). A Figma drop
  shadow maps to `ShadowOffset` and `ShadowColor` (no blur).
* Before creating a style DataTable, compare the project's existing style tables. If none fits exactly, show the
  closest one next to the option of a new asset and let the user choose.

## Panels and draw calls

Slate merges draw elements into one draw call only when they share a layer, a texture or material, draw effects and a
clip region (`FSlateRenderBatch::IsBatchableWith`). Children of box panels (Horizontal, Vertical, Uniform Grid, Wrap,
ScrollBox; Grid within one slot Layer) are painted on one shared layer. Every Overlay child after the first, and by
default every Canvas child, is painted on a new layer (`SOverlay::OnPaint`, `SConstraintCanvas::OnPaint`).

* Siblings that do not overlap go into a box panel, not into an Overlay or a Canvas.
* Overlay is the default for real layering (background, content, frame). Its size follows the content and its children
  are placed by alignment and padding, so the widget adapts to other texts and data. Keep its child count small.
* A CanvasPanel only in two cases:
	* the root of a full-screen widget (HUD, screen, menu) whose children are anchored to screen edges;
	* a fixed composition of overlapping parts at arbitrary offsets (parchment, circle, badge, name), placed with Figma
	  coordinates inside a fixed-size parent, where an Overlay would need negative paddings. A ScaleBox in such a fixed
	  area needs `StretchDirection` `DownOnly`, or short text grows.
* Never a CanvasPanel at the root of a reusable small widget (icon, badge, button, list entry, card element), never a
  Canvas inside a Canvas, never a Canvas with a single child. When touching such a widget, replace its Canvas root
  with an Overlay or a box panel and check the result in the designer.
* Keep `Clipping` at Inherit. Clip to Bounds only where content really overflows: every clip region splits batches.
* New UI textures use Texture Group `UI` (no mips) and compression `UserInterface2D (RGBA)`. A frame or panel that
  stretches uses a Box (9-slice) brush with margins, not a texture per size.

## Size, scale and text

* Reserve space with a Spacer, not an empty SizeBox: a Spacer is much cheaper to measure.
* Do not let a ScaleBox and a SizeBox size each other. A ScaleBox lays out again whenever its area changes, and the pair
  can flip between two sizes every frame. Build the layout around the content's native size instead.
* `AutoWrapText` computes the wrap one frame late, so the text can jump. Prefer `WrapTextAt` when the width is known,
  and use auto wrap only where the text size does not drive the layout of other widgets.
* RichTextBlock is much more expensive than TextBlock. Use it only for inline styles or images inside one text; text
  in a single style is a TextBlock with the right font.

## Visibility and hit testing

* `Collapsed` skips layout for the whole subtree. `Hidden` still measures it every frame and keeps its space: use it
  only when the space must stay.
* Decorative widgets and passive containers are `HitTestInvisible`: Slate adds neither them nor their children to the
  hit-test grid. `SelfHitTestInvisible` on a container keeps its children clickable. `Visible` only where the widget
  handles input or shows a tooltip.
* `ReplaceWidgetWithTemplate` keeps the old widget's `Visibility`. When a `HitTestInvisible` decorative Image becomes a
  Border that holds children, those children lose hover and tooltips, and a screenshot does not show it. Set the
  container to `SelfHitTestInvisible` and check hover in PIE, not only the layout.

## Ticks and updates

* No property bindings (the `Bind` dropdown in the Designer): they are polled every frame. Push changes from events or
  delegates with setters (`SetText`, `SetBrush`, ...).
* No Tick event in widgets. A Blueprint Tick, a latent node such as `Delay` or a playing animation makes the widget tick.
* A C++ `UUserWidget` subclass that does not override `NativeTick` is declared `UCLASS(meta=(DisableNativeTick))`.
  Without it every Blueprint child of the class ticks each frame, even with no Tick event (`UUserWidget::UpdateCanTick`,
  the note on `EWidgetTickFrequency::Auto`). Put it on every such native class: `UCommonUserWidget` repeats it even
  though `UUserWidget` has it.
* A looping effect (glow, scrolling background) is a material animation: it costs no CPU. Short frequent effects such as
  damage numbers are cheaper as Blueprint tweens than as UMG Sequencer animations, which pay a start-up cost. Avoid
  animating size or position of layout slots every frame.

## Construction and lists

* Every child of a widget is loaded and constructed even when it is hidden, including all WidgetSwitcher pages. Keep
  constructed only what must appear instantly; create rarely used panels (large popups, secondary screens) when they
  open and remove them when they close.
* A list that can grow is a ListView or TileView: it creates entry widgets only for visible rows and reuses them. Do
  not add one child widget per item to a box for such lists.

## Invalidation

Check whether `Slate.EnableGlobalInvalidation` is on and whether any widget uses an InvalidationBox. If neither is
true (the engine default), Slate paints every visible widget every frame. The cost grows with the number of visible
widgets: keep hierarchies flat and collapse what is not shown.

* If a static, widget-heavy panel shows up in a profile, wrap it in an InvalidationBox and mark the parts that change
  every frame as Volatile.
* A RetainerBox renders its children to a texture: more memory and a high repaint cost. Try it only after an
  InvalidationBox did not help.

## Profiling

* `stat Slate` - Slate CPU timings.
* `Slate.ShowBatching 1` - colours each draw batch; `Slate.ShowOverdraw 1` - shows overdraw.
* Widget Reflector (Tools > Debug > Widget Reflector) - hierarchy, desired sizes and invalidation of live widgets.
* Unreal Insights with `-trace=default,slate` - the Slate Insights plugin shows widget counts, invalidation reasons and
  ticks per frame.

## Truthful designer previews

* In the designer every widget is drawn as Visible unless `bHiddenInDesigner` is set: a Collapsed widget still draws
  and still adds its size. Express variants as data (brushes, sizes) applied both from PreConstruct and Construct.
* To fold a row in the designer as well, use a SizeBox height override of 0, not Collapsed.
* For an optional part, use a `WidgetSwitcher` with an empty `Spacer` page and switch by index. Render opacity 0 does
  not hide it: a RoundedBox outline still draws.
* A widget's own preview uses its class defaults, not the overrides on its placed instances. Set the values on the
  class as well, and look at the parent widget in the designer too.

## Changing defaults

* A new default on a Widget Blueprint reaches neither its child Blueprint classes nor instances already placed in
  other widgets: they keep the value they had, serialized as an override. After changing a default, set it on every
  child class, check every placed instance and reset stale values, then compile and save the host widgets.
* Removing a C++ `UPROPERTY` drops its serialized values on the next load. Read them from the class default and every
  placed instance first, then set them on the new Blueprint variable.
* Never compile a widget Blueprint while PIE runs: it clears the bound widgets of the live instances.
* `ObjectTools.set_properties` on a widget Blueprint's class default does not propagate like the details panel does. It
  reaches neither child classes nor placed instances, and `reset_properties` on a class default does nothing; on a
  placed instance it resets to the class default. A null class default can make C++ return early with no error, so rows
  stay empty.
* A variable added later to a base or child widget shows up on already placed instances with its zero value (a
  `LinearColor` of 0,0,0,0 makes a plate invisible), not with the default set afterwards. After adding a variable and
  setting its default, set every child class, call `reset_properties` on every placed instance, then compile the host
  widgets and save.

## Editing through MCP

* When an `execute_tool_script` fails after it compiled a widget Blueprint, the rollback can silently remove every
  instance of that widget from its parent widget trees. The parents still compile. The only signal is in the editor
  log: `Variable [<Child>] was deleted but still has a GUID referenced by WidgetBlueprint [<Parent>]`. After any failed
  script that touched widgets, search the log for `still has a GUID` and compare `UMGToolSet.GetWidgets` with a tree
  exported before the work. Restore a child with `AddWidget` at its original `childIndex`, `ToggleWidgetAsVariable`,
  and the slot padding, size and alignment copied from a sibling.
* Rename a widget with `UMGToolSet.RenameWidget`; renaming the object from Python breaks the widget GUID map.
* `ReplaceWidgetWithTemplate` swaps the panel class in place and keeps the variable name. Graph nodes that used
  functions of the old class must be recreated.
* A widget made a variable gets a getter node only after the widget Blueprint is compiled.

## Verification

* Check widget work in the designer (the widget and its parents), in PIE, and by compiling Blueprints. Do not add new
  C++ automation tests for UI work.
