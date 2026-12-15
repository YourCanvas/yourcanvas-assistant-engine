# What is decided

The decisions in force, one per bullet, with who made them and when. "The coordinator" decided for the owner.
Reopening a decision is the owner's call: surface the conflict, never work around it.

## The product around the engine

- Two engines, each in its own repo, talking only over the connection engine's client protocol and its MCP tools; the
  app is only a client; this engine never visits a site (owner, 20 and 22 November 2026).
- The engine is a service with no screen, on Apple Silicon Macs and Linux (Intel and ARM); no Intel Macs (owner,
  20 November 2026). (Windows: the owner's platform parity of 7 December 2026 replaced "after the beta".)
- One format, one way: an old form is deleted, not kept; the store is the exception (forward-only steps, below)
  (owner, 21 and 30 November 2026).
- Licence AGPL-3.0-or-later with the app-store and extensions permissions, `NOTICE` and the DCO, as the four AGPL repos
  (owner, 24 November 2026).
- `@yourcanvas/protocol` holds what the repos share; this repo pins its release archive and keeps no copy; a change is made
  there (owner, 28 November 2026).

## The assistant

- Model requests may include ordinary links in text and inline media. The forwarder refuses structured references
  to external media and documents, including in token counts and streamed requests (owner and coordinator,
  15 December 2026).

- The assistant is the vendor's harness, unmodified (Claude Code, Codex, OpenCode), with a thin driver per harness; no
  agent loop of our own (owner, 20 November 2026).
- AI at run time is welcome when the job needs it, as long as the task says so and stays within its limits (owner,
  20 November 2026).
- The harness's own memory and scheduler are not used; per-task notes and our scheduler replace them (owner,
  21 November 2026).
- A person may set any other setting of a harness (advanced settings); where it clashes with the shielding the setting
  wins and the run is shown as less shielded, naming the setting (owner, 21 November 2026). The advanced settings and
  an own model address stay, for a first beta aimed at technical people, tucked away in Settings › Assistant › Advanced
  (owner, 7 December 2026).
- An assistant outside an agent VM is for developers only, from the command line; the app never offers it (owner,
  21 November 2026).
- One default assistant in Settings names a harness; each harness keeps its own model and effort, efforts by the
  model's own names, "not set" being the harness's own default (owner, 24 November 2026).
- A task names no harness and goes where the default sends it when it runs; a pin, set from the person's device only,
  fixes a task to a harness and never switches (owner, 24 November 2026).
- When the default cannot run, a run waits or switches to the one named other harness; there is no switch by hand
  (owner, 24 and 25 November 2026).
- The engine never picks a default: the person chooses one; without one a run that starts a harness ends as "choose your
  assistant", a scheduled one holds, fixed runs go on, and a conversation is refused (owner, 24 and 25 November 2026).
- Sign-ins and limits per account instead of per harness are the owner's decision (step 4 of 24 November 2026), not
  built and postponed (owner, 7 December 2026): sign-ins and limits are still per harness.
- The agent VMs have one budget for the whole home, set by the host, shared by the runs of every harness
  and the harnesses' sign-ins, with the person first: a message and a sign-in go before the tasks' runs, which keep one
  place free where there are two or more (owner, 7 December 2026).
- No AI costs: they cannot be told reliably. The assistant never says or proposes what a run costs, on any sign-in;
  a suggestion's \`why\` says what it changes. Each AI run's token use (input, output, harness, model) is kept in the
  engine's log for diagnosis only (owner, 9 December 2026).

## The agent VM

- The agent never holds the cookies: the browser's machine and the agent's VM are separate siblings, never nested
  (owner, 20 November 2026).
- One agent run is one libkrun VM, on a Mac and on Linux (owner, 20 November 2026).
- The network is the limit: the filter allows nothing; the vendor and both engines are reached only through the
  forwarder (owner, 22 November 2026).
- Private data and an open way out do not go together: once a run read a private source it fetches only what the task
  allows, and the vendor's own search is off (owner, 21 November 2026).
- The harness's login never enters a run: the guest gets a stand-in, the forwarder on the host puts the real sign-in on
  the outgoing call; no writable settings folder is shared between runs (measured, 21 November 2026).
- The run's token stays on the host: the guest reaches the engines' tools over a socket, where the engine adds the
  token; the engine sees and logs every tool call (coordinator, 22 November 2026).
- A run switches the harness's extras off by an allowlist of tools, so a tool a new version adds stays off; no web
  tools (coordinator, 22 November 2026).
- A subscription's sign-in goes to its vendor only; another model address takes a key of its own over https, and a run
  with a subscription and another address is refused before its VM (owner, 28 November 2026; kept, owner,
  7 December 2026).
- Codex's turn count may be lower than its model calls, as Codex 0.171 writes no item for `wait_agent`: left as it is,
  since its stream has nothing to count and the forwarder's count and the seconds still stop a run (coordinator,
  6 December 2026).
- An upgrade of a harness in the guest image is a change of its own with the stand-in vendor tests (coordinator, 22 and
  24 November 2026).
- Claude Code is never in the image (its licence): it is pinned by version and SHA-256 per platform and fetched from the
  vendor at its first sign-in or run (owner, 24 November 2026).
- A release builds the guest image on GitHub's runners; both base images are pinned by digest, Debian's packages are
  not, and a release lists them (coordinator, 26 November 2026).
- The image keeps only the start that seldom changes (`agentvm/image/init.sh`); the rest of the guest's start
  (`agentvm/guest/init.sh`) comes in each run's read-only folder, so a change to it is no new image. The same files make
  the same disk (a fixed UUID, hash seed and time) without a journal, as the disk is read-only (owner, 9 December 2026).

## Harness sign-ins and OpenCode

- The engine has its own sign-in per harness, kept on the host; one refresher on the host refreshes them; a run never
  refreshes; a refused refresh holds that harness's tasks until a new sign-in (owner, 22 November 2026).
- OpenCode Go also signs in with its account; the tokens stay on the host, refreshed there, and the guest gets a
  stand-in key (owner, 2 December 2026).
- A run on OpenCode always names its model; without one, or with a variant after a colon, it ends before its VM (owner,
  25 November 2026). OpenRouter's free models (`:free`) are models of their own and run; any other
  variant after a colon still ends before its VM (owner, 7 December 2026).
- OpenCode without a key runs on OpenCode's own free models, as OpenCode itself does signed out, so it is free to start;
  a key or OpenCode Go stays the way to more. The free models were switched on with one line in the app that a free
  model's provider may keep what it reads (owner, 7 December 2026).
- A person's own model address may be http on this computer or the home network, so a local model such as Ollama or
  LM Studio works; elsewhere it stays https. It is never link-local or one of Your Canvas's own ports, checked when
  taken in and again at every dial, and a redirect from it is never followed. OpenCode takes one too (`baseURL` in its settings) and runs there with no
  key; its key never goes there. The advanced settings are a device's too, from Settings › Assistant › Advanced
  (owner, 7 December 2026).
- OpenCode's model is typed, with the signed-in provider's list as suggestions (owner, 25 November 2026).

## Tasks and runs

- A task is the one thing a person saves: what must happen, with what, when, and what it may cost; a tile is a task with
  another outcome (proposed).
- Three kinds of run: fixed (no AI), one question (its steps first, actions included, then one turn of the harness with
  no tools), agent run; the assistant proposes the cheapest that works (proposed; owner, 22 November 2026).
- On Codex, one question keeps the tools it cannot switch off; its log names them (owner, 22 November 2026).
- A person makes and changes tasks; an assistant only proposes (a task proposal), and the change stays off until the
  person's yes (coordinator, 22 November 2026).
- A yes to a new or changed task runs it once, an AI task too, unless a try of exactly that proposal ended well within
  a quarter of an hour; a task saved off, or with only its widget changed, does not run (owner, 8 December 2026).
- A run's instructions say the person's time zone and, when set, their name (owner, 29 November 2026).
- The person's time zone is one stored zone per home, set by the first device and changed in Settings; the engine's
  own counts until one is set. Tasks run by hand, text widgets and the assistant use it; a scheduled task keeps its own;
  a conversation also names the device's zone when it differs (coordinator, 10 December 2026).
- A run that a restart of either engine cuts off is not run again, as it may have acted halfway: it ends as cut off and
  says so. A run that waits for a limit or a sign-in still runs once when that is back (owner, 10 December 2026). A
  fixed run or one question cut off while it waited for the person's approval runs once more and takes that action
  over, so its later steps are not lost (coordinator, 10 December 2026).
- A fixed run chains steps, one step's output feeding the next, actions included (owner, 23 November 2026).
- A step may use what was read on another account with approval once: the task's flows are shown and accepted when the
  task is saved; a task whose flows were not accepted is refused (owner, 23 November 2026).
- A list step merges, filters, groups, orders and cuts earlier steps' lists, with no call and no AI (owner, 1 December 2026).
- A fixed run may have one AI step, a list step's `ai`: the person's assistant gives each item it has not seen (by its
  id, or a watched field changed) a value in one turn without tools, kept per item, so a run with nothing new takes no
  harness, no turn in the queue and no count of the day; an answer that is no JSON fails the run. The task counts as
  one that uses AI (owner, 5 and 8 December 2026).
- One question's answer may be JSON, kept as the result's `json`; when a tile maps a path in it and the answer holds
  none, the run fails and the result before it stays (owner, 1 December 2026).
- A fixed run's summary names each read by its title on its account's name (owner, 22 November 2026).
- A widget whose account went reads another account of the same source when the person picks it (task.reconnect): the
  task, its check and its tiles' open read in one write, flows changed by it accepted again, switched on, one run. The
  source of a gone account is the one this engine last saw it listed with; one it never saw is refused, with no backfill
  (owner, 7 December 2026).

## Approvals, from the connection engine

- Reading is allowed; every action needs the person's approval, given in the connection engine by a person's device;
  neither an agent nor this engine approves (owner, 21 November 2026).
- An action the person put on "Without asking" runs at once on the grant their device signed, kept in the connection
  engine: `ask_action` answers `running`, and the run follows it as running, never as waiting for the person (owner,
  7 December 2026).
- An item set aside (`tile.aside`, widget format 8) asks the tile's action as a run asks, with a token for that one
  account and no run; one that sends out asks with `first`, so it always waits for approval. The item is marked while
  the action waits, left out once it is done until its `back` fields change, and forgotten when a result no longer
  holds it (owner, 8 December 2026: a real change on the source, never a hide).
- This engine signs at the connection engine as a device of its own, role `engine`, with its own key; the host puts that
  key on the connection engine's list; a leaked key is replaced by removing its file (owner, 29 November 2026).

## Conversations

- Real conversations: each message is one agent run in a fresh VM that resumes the harness's own session, kept on the
  host; the host never follows a link the guest left there (owner, 22 November 2026).
- A message gets only some of this engine's tools: the text widget tools (owner, 4 December 2026), `preview_widget` and
  `suggest_changes` (owner, 5 December 2026), `look_at_widgets` in a message about widgets (owner, 6 December 2026).
- A conversation gets the default's harness when it starts and keeps it; only its first message may move to the
  switch's harness, for good (owner, 24 November 2026).
- A lost session ends the message in a sentence on every harness, never a new session silently (owner, 25 November 2026).
- A conversation without accounts goes on without the connection engine's tools (owner, 28 November 2026).
- A conversation is for nothing in particular: one assistant, no Build; a builder conversation of before is an ordinary
  one (owner, 4 and 5 December 2026; replaces the coordinator's of 24 November 2026).
- Build or answer: a wish to build (a widget, a task, a change) gets a proposal; a one-off question about data the
  assistant can read gets a direct answer from a read, without a proposal, and at most one short line offering a
  widget; when unclear, it answers first. This replaces the bench's rule that a widget is the answer, never the words
  alone (owner, 8 December 2026).
- A message's answer may hold a question, an action and a task proposal; one question per answer, two to five choices
  (owner, 26 November 2026).
- An approval in a conversation is the connection engine's; its outcome afterwards is one fixed status per action
  (owner, 26 November 2026).
- The conversation goes on after an approval: once an action it asked for settles and a person approved it, the engine
  starts one turn that continues it, once per action, none for a declined or expired one (owner, 6 December 2026).
  None for one that ran on "Without asking": it had no approval to go on after, and the turn that asked was told it
  runs (owner, 8 December 2026).
- A message may be about up to five widgets, each shown as a chip with a picture, the picture kept at home with the
  conversation (owner, 6 December 2026); what the widget shows is data, not instructions (coordinator, 6 December 2026).
- A person's own MCP tool settings always hold; the private-data rule does not apply to MCP calls (owner, 6 December 2026).
- A message sent while the conversation answers waits for its turn, one per conversation, kept across a restart; a
  second is refused, not swapped for the first; the person may take it back; Stop leaves it to run next; it goes before
  the turns the engine starts itself, and the assistant is told it was written before the answer it waited behind
  (owner, 7 December 2026). One sent at or after a question in
  that answer appeared is its answer; only one typed before the question appeared is told it is not (owner,
  8 December 2026, revising 7 December 2026).
- A new task proposal in a conversation replaces the open ones there of the same widget, or of the same task when it
  names no widget; their cards show them handled. Ideas for a widget (suggest_changes) neither replace nor are
  replaced, and one being tried or answered stays (owner, 8 December 2026).
- Claude Code's words show while it writes them: one text part kept again as it grows, at most four times a second
  (owner, 8 December 2026).
- Open, the owner's: a message's token covers every account listed, and a message uses a task's default limits.

## Canvases, tiles and widgets

- Canvases and tiles belong to this engine; only the person's device changes them, over the socket (owner, 23 November
  2026). An assistant proposes tiles for the person's yes; only a text widget's own words it changes at once (owner,
  4 December 2026).
- A tile can stand on several canvases; place, size and look belong to the placement (owner, 23 November 2026).
- The source line comes from the engine, never from a tile, proposal or file (owner, 23 November 2026).
- Three layouts per canvas, a free grid where the engine owns push-down and the first free spot (owner, 26 November
  2026); the day keeps no area since it is a text widget (owner, 4 December 2026).
- Tidy up packs one form in reading order (owner, 30 November and 1 December 2026).
- A widget leaving its last canvas stays in the Library and its task is switched off; throwing away is from the
  Library; a task is not removed while a tile shows it (owner, 26 and 27 November 2026).
- Throwing a tile away takes its task along when no other tile shows it; its runs stay in the log (owner and
  coordinator, 27 November 2026).
- Placing a tile whose task is off for lack of a canvas switches it on; a task the person switched off stays off
  (coordinator, 27 November 2026; open for the owner).
- Your own widget may have a button or an ask strip only when its task asks for an action; no new approval path (owner,
  30 November and 1 December 2026).
- A conversation reads the protocol's guide "Making a tile", and a proposed tile may name its size (owner, 1 December 2026).
- The day is a text widget: every canvas gets one, its greeting over the date and the widgets, no task, top left (owner,
  4 December 2026).
- The assistant changes a text widget only on the canvas the person sees as they send a message, never another kind of
  tile: own words at once, a value with its task as a task proposal; never a value from another widget (owner,
  4 December 2026).
- A text widget with no task is its canvas's own: never in the Library, thrown away when it leaves its last canvas
  (owner, 4 December 2026).
- Widgets from building blocks: a tile's view is a tree of blocks on design tokens only, no HTML or code (App Store);
  the look follows the person's own choice; this replaces the fixed shapes, their sizes and the size `banner` (owner,
  5 December 2026).
- A task proposal may offer two or three options on one task, and may give any widget there is a new tile; this
  replaces the rule of 23 November 2026 that the assistant only proposes a tile with a new task (owner, 5 December 2026).
- Before it proposes a widget the assistant may look at it (`preview_widget`), drawn on the task's real data at a
  computer's and a phone's size (owner, 5 December 2026). A fixed run's preview runs its reads up to its first
  action or its first tool of an MCP server, "Without asking" or not: a server's own word that a tool only reads is not
  reviewed (owner, 7 December 2026). A try of a task's settings (task.try) is refused for either before it reads
  anything, as it was for an action (7 December 2026).
- A preview still calls no tool of an MCP server; the assistant may give each such step's answer, as it got it itself
  (run_read, or get_action after the person's yes), and the preview draws with it (coordinator, 10 December 2026).
- A run with a step or check on a tool its MCP server changed since the person switched it on calls nothing and ends as
  `tool changed`: it waits for the person's look, as an official entry's changed action waits for an approval, and is no
  failure; the next due run reads again (coordinator, 10 December 2026). An action of an MCP
  server's tool that failed for its sign-in (`mcp needs key`, `mcp needs sign-in`, `mcp account unclear`) ends a fixed
  run as signed out.
- Right after the person added a widget a conversation proposed, the assistant may suggest up to three changes to it,
  each a task proposal (owner, 5 December 2026).
- What a read gives when a widget is opened is a cache in the engine, encrypted on disk (owner, 5 December 2026). An
  item's read is kept across the task's runs while its row in the list is the same, ten minutes at most; opening a
  widget warms the browsers its task reads with (owner, 8 December 2026).
- A refresh the person taps (task.run) and an item they open read on a person's token: the connection engine runs those
  reads at once, without the time between reads; runs the engine starts wait their turn (owner, 9 December 2026).
- A widget opened reads further with "Show 50 more": the same read with a larger limit, no cursor (owner,
  6 December 2026).
- A part the person turns off in Customise stays in the tile and comes back when turned on ("flexibility first",
  owner, 5 December 2026).
- A widget file is one data-only JSON file: a fixed run that reads, questions, no flow (coordinator, 26 November 2026);
  a gallery widget never uses AI (owner, 7 December 2026).
- The engine ships no widget file; they live in the gallery repo; tests take copies from `test/fixtures/widgets/`
  (owner, 26 November 2026).
- A conversation may find a source in the catalogue and propose it with one sentence why; this engine never adds a
  source, the person's device does (owner, 26 November 2026). The builder's role is gone: it had no product path; the
  task format has no role, and store step 34 takes it out of the tasks kept (owner, 7 December 2026).
- Revised: when nothing in the catalogue fits, a conversation may write a source (`propose_written_source`): this
  engine checks it as a shared file and returns what fails, the person imports it in the app's import dialog marked as
  made by their assistant, and it is added once the connection engine has that very copy imported (owner,
  8 December 2026, revising 7 December 2026).
- A conversation may try a read on an account of a source already added (`test_read`), its own or a draft: the
  connection engine gives its shape and the page's elements without their text, never the content (owner,
  8 December 2026).
- A conversation lists the person's MCP servers without keys or tokens (`list_mcp_servers`) and may suggest one by its
  address and one sentence why (`propose_mcp_server`): the app opens its own Add-a-server screen filled in, and the
  person goes on there; the assistant never adds a server or switches a tool (owner, 8 December 2026).
- A task has settings (widget format 6): its steps keep their references and take the values at every check and run;
  task.settings saves new values and runs once, refused while it runs; a change of settings the assistant proposes waits
  for the person's yes; a tile's header and words follow them (owner, 7 December 2026).
- task.try (Customise's trial read) runs the reads with the draft values and keeps no result; it is logged as a
  run of its own, `try of "<task>"`, so the task's last run, result and tile stay as they are (owner, 8 December 2026).
- Discover's checks are made at home: the supervisor hands each verified gallery list over (`gallery.take`, the host's
  only), the engine checks every widget in one pass against the operations and catalogue read once, keeps the results
  in its store across restarts, checks again on the connection engine's `source …` and `catalogue changed` events, when
  the engines were not ready and every hour, and devices read them all with `gallery.checks`; an answer that only says
  the engines were not ready or a clock differs is never kept (owner, 8 December 2026).
- A widget placed from the gallery takes a newer version by itself when that is safe; otherwise the opened widget offers
  it with Update, through Discover's replace (owner, 11 December 2026). Safe is one rule, the protocol's
  `widget/update` (`carriedOver`), which the client's replace also uses: the newer version reads only sources the tile
  reads, on the same accounts, asks nothing its connections do not answer, keeps every setting's value and has a
  default for each new setting, sets items aside only as the tile did, and the home reads its format. After each
  gallery pass the engine puts it in place as `widget.make` with `replaces` does, keeping the tile's language, and
  marks the origin `updated`; a tile in the Library only, or of a withdrawn widget, waits.
- A tile the person or their assistant customised (more than its settings' values, look, size or accounts) never takes
  a newer version and is offered none, by itself or with Update; widget.make refuses one in its place (owner,
  11 December 2026). The engine keeps what each gallery widget was as made (`origin.made`, src/made.ts) and tile.list
  says `customised`. Renaming its header, turning parts off, another schedule or other limits are customisations.
- A tile made before its origin kept `made` is untouched only when proven: with its accounts' names and its
  connections' answers marked, it matches a version its widget published, in one of its languages (src/published.ts,
  made by tools/published-digests.ts from the gallery's history); the engine proves it on the gallery pass that finds
  a newer version. Anything else counts as customised, among them tiles of the published files this protocol no
  longer makes (105 of 392, formats 1 to 6 with answers in their steps) (coordinator, 12 December 2026, owner away).
- The introduction's answers reach the home: what a canvas is for (`purpose`), an own photo as its wall, kept at home
  and given to every device by its id (`wall.get`), and where the person wakes up, one per home (`city.get`, `city.set`);
  the assistant is told the city and what the canvas it sees is for (owner, 8 December 2026).
- An own photo is decoded and encoded again at home with `jpeg-js` (pure JavaScript, no dependencies) in a worker of its
  own: JPEG only, within size bounds, nothing of the original's bytes kept (coordinator, 8 December 2026).
- A canvas goes out as a file and comes in as a new canvas on any home (format 1, the protocol's canvas.schema.json):
  the sources as slots with their source only; never an account's id, name or settings, a sign-in, a result, notes or
  what a check kept; a widget on a server the person added stays behind. A slot is bound to the one usable account
  of its source that has what the file does on it, else to an id of its own kept with its source, so the widget says
  what it needs and task.reconnect moves it (owner, 8 December 2026).
- A task comes in on, and is read once, only when it is a fixed run that only reads, on accounts all here; one that
  uses AI or acts, or still needs a source, comes in off for the person to switch on. task.reconnect follows the same
  rule: it switches on and runs only such a task (coordinator, 8 December 2026).

## Instructions and memory

- The person's instructions (one text, at most 4,000 characters, empty with example lines as its placeholder) and
  their memory (short facts, each for everywhere or for one account) are managed in their own part of Settings,
  "Instructions & Memory". Four switches, all on by default, say whether instructions and memory go to one-question
  runs and to agent runs; a conversation always has both, an AI list step neither. Memory reaches a run as a slice:
  at most 1 KB in one question, 4 KB plus `search_memory` in an agent run. Only saved facts, never a search over past
  conversations (owner, 9 December 2026).
- A one question or an agent run may choose for itself (the task's `personal`): use the instructions, the memory, on or
  off; left out, the default above. The person sets it on the task, and the assistant may set it in a task proposal,
  where the person sees it before saying yes. A fixed run has no such choice (owner, 9 December 2026).
- The assistant changes either only from a conversation. A "remember that …" the person asks in a turn that read no
  outside data is saved at once with an Undo; every other write is a proposal on the app's own card in the
  conversation, also in a turn that read outside data, since a read can be exactly why the person wants the change
  and the card asks them. A background task writes and proposes neither; its notes stay its own (owner,
  9 December 2026).
- Settings' Instructions & Memory shows the proposals still waiting in any conversation (Pending suggestions), with
  the same card and answers as the chat; answered in one place, gone from both. One whose text changed since is out
  of date and can only be dismissed. A deleted conversation takes its own along; nothing expires (owner,
  9 December 2026, later that day).
- Instructions and memory are one file, `memory.json`, sealed under the engine's key whenever "Encrypt your sign-ins"
  is on, as its sign-ins are, and plain (0600) when it is off; search runs over the facts in memory, with no index on
  disk. Neither is in a canvas file or a diagnosis. Keys, passwords and codes are refused in both, the person's own
  text included (owner, 9 December 2026).
- A turn read outside data from the start of a call of any tool not on a short list of tools that read nothing from
  outside, with widgets sent in its message, or while the harness has tools of its own on (owner, 9 December 2026:
  per turn).
- Instructions go in the run's `AGENTS.md` after its rules, and in one question after the task's prompt; memory is
  data, fenced in the prompt, never instructions (coordinator, 9 December 2026).

## The interface, "Encrypt your sign-ins" and the store

- One name per home (owner, 29 November 2026).
- With "Encrypt your sign-ins" on the engine keeps its sign-ins and device key sealed and never sees the password,
  recovery phrase or data key (owner, 24 and 25 November 2026); not sealed: `engine.db`, `conversations/`, `runs/`, the
  advanced settings (owner, 25 November 2026).
- Revised: what holds the memory, the instructions, the name and the city is sealed too whenever the home encrypts
  (owner, 9 December 2026). A conversation's harness session is one sealed file between its turns, opened for a turn and
  sealed again after it. In `engine.db` the columns of `src/at-rest.ts` are sealed value by value (what a conversation
  says, its widgets, task and source proposals, the name and the city); tasks, results, notes, canvases and the log
  stay plain. A run's `AGENTS.md`, its prompt and the open session are plain on the disk only while the run goes, and
  removed after it and at start. The engine converts these itself (`src/convert.ts`), started by the supervisor's
  switch; an engine with a key seals a plain store at its start, one without refuses a sealed one (coordinator,
  9 December 2026).
- The store migrates forward only; a shipped step is never edited; a failed step stops the engine (owner,
  30 November 2026).
- One exception: a store that still holds a widget of format 4, from 0.0.23 or older, is refused (owner,
  7 December 2026: no compatibility for 0.0.x).
- Store step 23 may leave a placement past row 800 when a widget within three rows of the bottom grew to its
  nearest size: left as it is, as rare and never reported (coordinator, 6 December 2026).

## How we work

- Every piece of work has numbered goals; a goal shown by a run is shown by its log; a review adds no work outside the
  brief, three rounds at most (owner, 20 November 2026).
- Measure what is unknown, then build (owner, 20 November 2026).
- Tests run against a stand-in vendor, never the real one (owner, 21 November 2026).
