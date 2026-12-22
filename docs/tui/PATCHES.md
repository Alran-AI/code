# TUI feel: edits to upstream files

Alran Code keeps receiving upstream changes. Every edit made for the terminal experience to a file
that also exists upstream is listed here, so that a source sync can re-apply or drop it on purpose.
Engine edits are listed in `packages/tui/src/tui/engine/LOCAL_CHANGES.md` instead.

| File (under `packages/tui/src/tui/`) | Edit |
| --- | --- |
| `shell/chat-layout.ts` | Fullscreen composes footer and body separately, so the transcript is rendered once per frame at one width. Adds the "jump to end" row above the footer. |
| `shell/keybindings.ts` | Fullscreen jumps with Ctrl+Home / Ctrl+End; plain Home / End stay with the prompt cursor. |
| `shell/regular-feature-presenter.ts` | Panels in regular mode still scroll with plain Home / End. |
| `transcript/view.ts` | Optional wider turn window for a view that scrolls itself. |
| `app.ts` | Passes that window for fullscreen. |
| `app-composition.ts` | Three lines per wheel notch (`ALRAN_SCROLL_SPEED`, 1-20); passes the entry count to the layout. |
| `controller/interaction/interaction-flow.ts` | All blocking prompts are shown through one method that applies the typeahead guard. |
| `app.ts` | Hands the guard the prompt editor, so text typed into a new prompt stays in the draft. |
| `launcher.ts`, `../types/tui-app.ts` | `promptQuietMs` option; the interactive start sets 600 ms. |
| `shell/inline-panel.ts`, `shell/composer.ts`, `shell/chat-layout.ts` | Pass mouse clicks on to panels and to the prompt. |
| `widgets/editor/editor.ts` | Forwards clicks to the engine editor. |
| `features/session/manager.ts` | A click on a session row switches to it. |
| `features/interaction/questionnaire-picker.ts`, `plan-entry-panel.ts` | Numbered rows are clickable. |
| `widgets/editor/editor.ts`, `app.ts`, `launcher.ts`, `../types/tui-app.ts` | Prompt history is kept across runs (`features/history/prompt-history-store.ts`). |
| `controller/interaction/input-flow.ts` | `?` on an empty prompt opens the shortcut list. |
| `features/settings/hotkeys-picker.ts` | The list no longer shows internal binding names. |
| `transcript/view.ts`, `shell/chat-layout.ts` | A click on a tool row opens or folds it (`toggleRow`). |
| `transcript/view.ts`, `shell/chat-layout.ts` | A scrolled-up reader keeps their place when the width changes. |
| `features/interaction/permission-picker.ts` | The reason is shown without internal wording; one focus marker. |
| `../index.ts` | Turns on Node's compile cache in the data directory (`cli/compile-cache.ts`). |
