# Architecture model JSON

The interface between Fleet's [architecture maps](../plain/internal/core/architecture-maps.plain) and whatever
describes a system's architecture. An architecture's `map` and `diff` commands write one JSON
object in this shape. Fleet's viewer ([`web/arch-viewer`](../web/arch-viewer/README.md)) draws it.
Fleet doesn't care how the model is made: a compiler over spec files, a script that reads
manifests, or a hand-written file all work.

This is a stable contract (see CLAUDE.md → JSON contracts). Adding optional fields is fine.
Renaming, removing or retyping a field is a breaking change.

## Shape

```jsonc
{
  "name": "Shop",                 // optional: the system's name (the viewer's title)
  "source": "architecture specs", // optional: what it was built from, shown under the title
  "repos": [                      // optional: the repos it spans
    { "name": "api", "remote": "acme/api", "branch": "main" }   // remote or url: for contract links
  ],
  "groups": [                     // optional: labelled regions (domains, layers)
    { "id": "People", "title": "People", "parent": null, "description": "…" }
  ],
  "elements": [                   // required: the boxes
    { "id": "Api", "kind": "service", "title": "API", "repo": "api", "scope": "central", "tech": "Node" },
    { "id": "Api.Orders", "kind": "component", "title": "Orders", "parent": "Api", "code": "src/orders/" }
  ],
  "entities": [                   // optional: data entities, inside a datastore element
    { "id": "Order", "store": "Db", "table": "orders", "owner": "Api.Orders", "links": [{ "type": "belongs to", "target": "Customer" }] }
  ],
  "relations": [                  // required: the edges
    { "source": "Api.Orders", "target": "Db", "kind": "data", "title": "stores orders", "contract": "providers/api/orders" }
  ],
  "flows": [                      // optional: use cases, step by step
    { "id": "Checkout", "title": "A shopper checks out", "steps": [{ "n": 1, "source": "User", "target": "Api.Orders", "label": "POST /orders" }] }
  ],                              // a flow whose id starts with a container's id and a dot (Api.Refund) is that repo's own
  "contracts": {                  // optional: what a relation's `contract` points at
    "providers/api/orders": { "repo": "api", "path": "docs/orders.md", "branch": "main" }   // or { "url": "…" }
  },
  "files": [{ "file": "api:arch/orders.plain" }],   // optional: the source files
  "diff": { … }                   // only in a diff, see below
}
```

### Boxes

- `elements[].id` is unique across elements, groups and entities. `parent` (another element) or
  `group` (a group id) places a box; with neither it sits at the top level. An element with a
  `repo` and `"scope": "central"` is drawn as that repo's container.
- `kind` sets the colour and the shape: `actor`, `system`, `webapp`, `service`, `component`,
  `datastore`, `queue`, `job`, `scheduler`, `external`, `pack`, `module`. Another kind is drawn as a
  plain box.
- Optional: `description`, `tech`, `code` (paths in the repo), `owner`, `evidence`, `file` and
  `line` (where it is stated; shown in the side panel).
- A `system` with a `repo` (an infra repo, say) is drawn as a box like a service; a `system`
  without one is the labelled region around the system.
- The groups that hold repos' containers are the system's domains: the viewer's landing lists them
  with their `description` and their repos. A group that holds only `external` elements starts
  closed.
- Optional `deploy` (a string): where the element runs when no deployment node in the model runs it
  (`"installers on a download site"`).

### Edges

- `relations[].kind`: `call`, `uses`, `data` (stores in), `enqueue`, `publish`, `subscribe`,
  `webhook`, `async` (traces, mirrors) and `devtime`. These are the edge filter's switches.
- Optional: `title`, `via`, `tags`, `evidence`, `contract` (a key of `contracts`, or several
  separated by commas), `file`, `line`.
- An entity's `links` become edges between entities, which the Entities perspective shows.
- Optional `deploy`: `"runs"` (a deployment node, such as an ECS service or a Lambda, runs the
  target: a container, one of its parts, or an external product the system hosts) or `"backs"` (a
  managed store or queue is the target store or queue). These edges are drawn only in the viewer's
  Deployment perspective, which shows when the model has any.

### Contract links

A contract resolves to `contracts[ref].url` when it has one. Otherwise it resolves to its repo's
`url` (or `https://github.com/<remote>`) plus `/blob/<branch>/<path>`. If neither is there, the
contract has no link.

## A diff

A `diff` command writes the union of the base and head models. Each item that changed carries a
`diff` field with one of three values: `"added"`, `"changed"` or `"removed"`. A changed item can
also carry `dfields: [{ field, from, to }]` and `dbase` (its base version). The model adds a
top-level `diff` summary:

```jsonc
"diff": {
  "title": "Orders move to a queue",
  "prs": [{ "repo": "api", "number": 12, "title": "…", "url": "…", "branch": "…", "baseBranch": "main" }],
  "counts": { "added": 4, "changed": 2, "removed": 1 },
  "changes": [{ "op": "added", "type": "element", "id": "Api.OrderQueue", "title": "Order queue", "repo": "api" }],
  "notice": "No architecture change: …"     // optional, e.g. when no PR touches the architecture
}
```

The viewer colours added items green, changed items amber and removed items as red ghosts. It
lists `changes` in its side panel and opens the map on the region that changed.

## How Fleet runs a command

- The command is a line run with `/bin/sh -c`. It runs in the architecture's central folder, or in
  the home folder when there is none.
- `{out}` is replaced by a temp file path, and `{prs}` by the PR links, each shell-quoted.
- The environment adds `FLEET_ARCH_ID`, `FLEET_ARCH_NAME`, `FLEET_ARCH_KIND` (`map` / `diff`),
  `FLEET_ARCH_OUT`, `FLEET_ARCH_PRS` (the links, space-separated), `FLEET_ARCH_REPOS` (the
  checkouts, one per line) and `FLEET_ARCH_CENTRAL`.
- Fleet reads the model from `{out}` when the command wrote it, and from stdout otherwise.
- Exit 0 means success. Fleet keeps the last 8 KB of the command's output and shows it when a
  build fails.
- The command is stopped after `timeoutMinutes` (default 15).
