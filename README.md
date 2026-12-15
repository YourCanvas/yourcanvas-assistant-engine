<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/your-canvas-dark.png">
    <img src="docs/images/your-canvas-light.png" alt="Your Canvas" width="230">
  </picture><br>
  Assistant engine
</h1>

<p align="center">
  <a href="https://yourcanvas.ai/download/"><img src="https://img.shields.io/badge/beta-FFD84A" alt="Download the beta"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-AGPL--3.0--or--later-5E5A52" alt="AGPL-3.0-or-later"></a>
  <img src="https://img.shields.io/badge/Node-26%2B-2A7146" alt="Node 26 or later">
</p>

<p align="center"><b>Run a task on a schedule, when something changes or whenever you ask.</b></p>

<p align="center">
  <a href="https://yourcanvas.ai/download/">Get the app</a> · <a href="#develop">Develop</a> · <a href="https://github.com/YourCanvas/yourcanvas#source-code">All repositories</a>
</p>

A weather widget can refresh every hour without AI. A [morning summary](examples/morning-summary.json) can ask an assistant to pick out what needs your attention from Gmail, X and Reddit.

The engine stores your canvases, widgets and conversations. It runs tasks on a schedule, when a source changes or when you ask. Each AI run starts Claude Code, Codex or OpenCode in a fresh virtual machine with access only to the AI provider and the engines’ tools.

## Develop

Use Node 26 or later and pnpm 12. The fast tests use a simulated assistant and provider, so you need no AI account or virtual machine.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
```

<details>
<summary>Run the engine on its own</summary>

The [supervisor](https://github.com/YourCanvas/yourcanvas-supervisor) normally starts the engine and registers its public key with the connection engine. Set `DEV_HOME` to a separate development folder and `ENGINE_URL` to a test connection engine that trusts the public key returned by `key.get`.

```sh
node src/main.ts --home "$DEV_HOME" --connection-engine "$ENGINE_URL"
```

In a second terminal with the same `DEV_HOME`, run `node src/cli.ts --home "$DEV_HOME" task list`.

</details>

<details>
<summary>Test with real virtual machines</summary>

Use Docker and libkrun 1.19.x. On Apple Silicon, install libkrun with Homebrew or point `YCE_LIBKRUN` to your build. On Linux, follow the [host setup](docs/linux-host.md).

1. Run `sh agentvm/build.sh` with internet access to build the guest image and download Claude Code separately.
2. In the adjacent [connection engine](https://github.com/YourCanvas/yourcanvas-connection-engine) checkout, run `sh image/build.sh -t yce-engine`.
3. Back here, run `pnpm test:heavy`. The tests still use a simulated AI provider.

</details>

[Commands and events](https://github.com/YourCanvas/yourcanvas-protocol/blob/main/contracts/interface.json) · [Assistant sign-in](docs/harness-sign-in.md) · [Design decisions](docs/decisions.md)

---

[Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [AGPL-3.0-or-later](LICENSE)

[App store permission](LICENSE-APP-STORE) · [Extension permission](LICENSE-EXTENSIONS) · [Third-party notices](NOTICE)
