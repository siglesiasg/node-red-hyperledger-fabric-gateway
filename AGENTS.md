# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Copilot, Cursor...) working in this repository.
`CLAUDE.md` only imports this file. Keep project instructions here, not there.

## What this is

`@siglesiasg/node-red-hyperledger-fabric-gateway`: Node-RED nodes, written in TypeScript, for talking to
Hyperledger Fabric (v2.4+, Gateway-enabled peer) through `@hyperledger/fabric-gateway`.
It is published to npm and installed by Node-RED users through the palette manager.

| Runtime | Supported |
| --- | --- |
| Node.js | `>=22.12.0` (floor set by `@hyperledger/fabric-gateway` 1.13) |
| Node-RED | `>=4.0.0` (tests run on 5.x by default and pass on 4.x) |

## Layout

```
src/
  libs/      gateway connection pool, identity/signing, block parsing, error handling, Node-RED helpers
  models/    connection config, block and channel-info models (protobuf -> plain JSON)
  nodes/
    config/     config nodes: fabric-peer, fabric-gateway, fabric-mspid, fabric-identity, fabric-channel, fabric-contract
    chaincode/  fabric-cc-evaluate, fabric-cc-submit, fabric-cc-generic, fabric-block-listener(+ -commit)
    channel/    fabric-channel-info, fabric-block-info (query qscc)
test/        node:test suites run against the built dist/
  helpers/   protobuf fixtures and an in-process fake Fabric peer
dist/        build output (git-ignored, the only code shipped to npm)
docker/      microfab setup for manual testing against a real Fabric
local-env/   Node-RED user dir for `npm start`
```

Every node is three files with the same basename: `<name>.ts` (runtime), `<name>.def.ts` (config typing) and
`<name>.html` (editor UI and help). Node-RED loads `<name>.html` from the **same folder** as `<name>.js`, and the
icon from an `icons/` folder next to it.

## Commands

```bash
npm ci                 # install exactly what the lockfile says
npm run build          # clean, copy html/icons into dist/nodes, tsc
npm test               # build, then node --test over test/**/*.test.js
npm run lint           # eslint (0 errors required; existing warnings are tolerated)
npm start              # run Node-RED with ./local-env and the built nodes (debugger on)
npm run start:debug    # tsc-watch + restart
```

Run one suite: `node --test --test-reporter=spec test/flows.test.js` (build first).
Run the flow tests against another Node-RED: `NODE_RED_PATH=/abs/path/node_modules/node-red node --test test/flows.test.js`.

## Tests

No Docker is needed. Three suites:

- `test/package.test.js` - every type in `package.json#node-red.nodes` has its `.js` and `.html` side by side in
  `dist`, icons exist, and `npm pack` ships `dist/` without `src/`, `test/`, `docker/` or `local-env/`.
- `test/unit.test.js` - identity/signer creation, transaction name resolution and block/channel decoders, using
  the real `fabric-gateway` and `fabric-protos` packages.
- `test/flows.test.js` - real Node-RED runtime (`node-red-node-test-helper`) with every node loaded. The nodes reach
  `test/helpers/fake-fabric-peer.js` over gRPC: it implements the Gateway (evaluate/endorse/submit/commitStatus) and
  Deliver services, **verifies every client signature**, and streams blocks from the requested seek position.

When you add or change a node, add a flow test for it. When you touch block parsing, add a fixture case in
`test/helpers/fabric-fixtures.js`.

## Conventions

- TypeScript, CommonJS output, 2-space indent, single quotes, semicolons (see `.eslintrc.yml`).
- Node modules use `export = (RED: NodeAPI) => { RED.nodes.registerType(...) }`.
- A new node needs: the three files, an entry in `package.json#node-red.nodes`, and a flow test.
- Config nodes keep their resolved config with `addConfiguration(this, config)`; other nodes read it with
  `getConfigValidate(RED, id)`. Gateways and gRPC clients are shared through `src/libs/fabric-connection-pool.ts`.
- Secrets (identity `cert` and `privateKey`) are Node-RED **credentials**, not node properties. In tests pass them as
  the third argument of `helper.load(nodes, flow, credentials)`.
- Import only from a package's public entry point; never from `@hyperledger/fabric-gateway/dist/...`.
- `@grpc/grpc-js` is imported directly, so it must stay a declared dependency.

## Pitfalls already hit

- **Asset copy paths.** `cpy-cli` keeps the source path, so the script is
  `cpy "nodes/**/*.html" "nodes/**/icons/*" ../dist/nodes --cwd=src`. Other forms put files at
  `dist/nodes/config/src/nodes/config/...` or copy nothing, and Node-RED then shows the nodes without an editor.
  `test/package.test.js` guards this.
- **`@chriscdn/promise-semaphore`.** Use `import { Semaphore } from ...` and stay on 3.x: 2.0.12 changed the CJS
  export shape in a patch release (the default import broke the block listener), and 4.x is ESM-only, which this
  CommonJS package cannot `require`.
- **Protobuf field `extension`** has the accessors `getExtension$` / `setExtension$`; the plain `setExtension` is
  the google-protobuf proto2 API and fails with `a.F is not a function`.
- **Block listener checkpoints.** The commit node stores *the next* transaction index to process
  (`currentTx + 1`), so the listener skips `transactionIndex < checkpointTx`; a fresh checkpoint has no transaction id
  (treat as `0`). World-state values may be deletes (no value) or non-JSON text.
- `fabric-protos` must resolve to the same version `fabric-gateway` uses (one copy in `npm ls`), otherwise
  `instanceof Block` checks and types diverge.

## Upgrading dependencies

1. `npm outdated`; read the changelogs of `@hyperledger/fabric-gateway`, `@hyperledger/fabric-protos` and
   `@grpc/grpc-js`. Align `fabric-protos` and `@grpc/grpc-js` with what `fabric-gateway` declares.
2. If `fabric-gateway` raises its `engines.node`, raise ours to match.
3. `npm test` and `npm run lint` must pass. Check the flow tests on the oldest Node-RED you claim with `NODE_RED_PATH`.
4. ESLint is still on 8 with `.eslintrc.yml`; moving to 9+ needs the flat config, so do it as its own change.
5. TypeScript is pinned to `~5.9`: 7.x drops `baseUrl` and the implicit `node10` resolution this `tsconfig.json`
   relies on, and `@typescript-eslint` 6 does not support it. Move it together with the ESLint upgrade.
6. `local-env/settings.js` names an editor theme from `@node-red-contrib-themes/theme-collection`; check it still
   exists after a major bump of that package (5.x removed `dark-scroll`).

## Releasing to npm

1. Bump `version` in `package.json` (semver) and run `npm install` so the lockfile matches.
2. `npm test` and `npm run lint`.
3. Check the tarball: `npm pack --dry-run`.
4. `npm publish` (needs `npm login` as the package owner; `prepublishOnly` runs lint and the tests again,
   and `publishConfig.access` is `public`).
5. Commit, tag `vX.Y.Z`, push the tag.

Never publish without a green `npm test`; never publish from a dirty tree.

## Do not

- Commit `dist/`, `node_modules/`, keys, certificates or the files under `local-env/` that `.gitignore` lists.
- Edit files in `dist/`; they are regenerated by every build.
- Change node type names or config property names: users' saved flows depend on them.
