# How Alran Code feels today

The worst things first, sorted by how often a daily user meets them. Recorded on 22 December 2026 with a build of 1.5.2 in tmux, using a scripted model, plus code reading. Not yet covered: an hour of work with a real model, VS Code and plain xterm.

## Thirty things

Every screen, fullscreen mode unless said otherwise. **S** is the stage that fixes it.

| # | What happens | S |
|---|---|---|
| 1 | Every tool step costs three rows ("Looking at part 3" + "Ran …" + blank). A long task fills the screen; grouping only works inside one message. | 5 |
| 2 | A click in the prompt did not move the cursor (fixed). | 2 |
| 3 | A click on a `/` or `@` menu entry did nothing (fixed). | 2 |
| 4 | A click on a tool row did nothing (fixed: it opens or folds the row). | 2 |
| 5 | Permission prompts and agent questions could not be answered with the mouse (fixed). | 2 |
| 6 | Enter and the digits answered a permission prompt the moment it appeared, also when the key was meant for the draft (fixed). | 5 |
| 7 | The preselected answer is "Allow for this conversation". There is no plain "yes, once". | 5 |
| 8 | The reason on a permission prompt is internal text ("bash subcommand decision for … SOFT permission-change"). | 5 |
| 9 | After "deny", the same internal text appears again as an error block. | 5 |
| 10 | "Completed in 0s · ⚡ 208 tok/s" follows every answer. It also counts the time you spent reading a prompt. | 5 |
| 11 | The hint line above the prompt changes its advertisement ("Tip: …") between turns. | 4 |
| 12 | `?` typed a question mark instead of showing key help (fixed). | 3 |
| 13 | Ctrl+R said "No prompt history yet" after a restart (fixed: the last 100 prompts are kept). | 3 |
| 14 | Resizing while reading moves the reading position (top line went from part 17 to part 14). | 1 |
| 15 | A long history makes resize and first frame slow (0.75 s at 600 turns). | 1 |
| 16 | Prose uses the full width: 150 characters per line at 160 columns. | 5 |
| 17 | Third-level headings show their raw `###`. | 5 |
| 18 | Nothing is on screen for about 3 s after start; "Ready" takes about 5 s (server load 26, rough figures). | 6 |
| 19 | The prompt looks usable while the footer still says "no model" and "Starting server". | 6 |
| 20 | The large banner stays at the top of the conversation (7 rows) and loses the word "CODE" at 80 columns. | 6 |
| 21 | The footer title stays on the first prompt ("◇ run rm -r…") after the topic has changed. | 6 |
| 22 | The permission list shows two arrows (`› ›`). | 5 |
| 23 | Fullscreen is not the default, so most users get none of the mouse, search and jump features. | 1 |
| 24 | No vim mode. | 3 |
| 25 | No reduced-motion setting and no screen-reader mode. | 6 |
| 26 | Interface texts are fixed English; the TUI has no translation layer. | 6 |
| 27 | Home, End and the wheel behaved differently between the two modes (fixed in stage 0). | 1 |
| 28 | Earlier turns of a long conversation could not be scrolled back to (fixed in stage 0). | 1 |
| 29 | Fullscreen lagged in long conversations: three transcript renders per frame (fixed in stage 0). | 1 |
| 30 | Scrolled up, nothing said that new output had arrived (fixed in stage 0). | 1 |

## One thing that is not a comfort question

Plan Mode is an instruction to the model. No technical block was found in the permission layer: with permission mode Auto, a delete inside the project ran in Plan Mode without a prompt (the file went to the trash). Changing this changes the product, so it is left for the owner to decide.

## Where we start from

100×30 unless noted. The server was heavily loaded, so compare runs only with runs made under similar load.

| Measure | Value |
|---|---|
| `alran --version` | 0.1 s |
| First screen / "Ready" | about 3 s / 5 s |
| Keypress to frame, 60 turns (render probe) | 80 ms before stage 0, 1.5 ms after |
| Streaming frame, 30 turns (render probe) | 86 ms before, 4 ms after |
| Streaming output | 1.5 KB per frame, synchronized, no full clears |
| Memory: start / after 100 tool steps | 294 MB / 497 MB |
| Idle CPU over 10 s | about 0.1 % |

## Next

Row 7 (safety), then stage 1 (rows 14, 15, 23), then the mouse.
