import * as assert from "assert";
import {
  describeRow,
  emptyStore,
  knownRepositories,
  parseStore,
  problemAdding,
  remember,
  serializeStore,
  Sightings,
  stopWatching,
  typedRepository,
  watchAgain,
  watchedRepositories,
} from "../../src/repositoryStore";

const nothing: Sightings = { listed: [], open: [], localClones: {} };
const everywhere = () => true;

describe("repositories.json", () => {
  it("reads the earlier array of remembered clones", () => {
    const store = parseStore(
      JSON.stringify([
        { repository: "acme/api", clone: "/src/api" },
        { repository: "acme/web", clone: "relative/web" },
        { repository: "not a name", clone: "/src/x" },
      ])
    );

    assert.deepStrictEqual(store, {
      remembered: [{ repository: "acme/api", clone: "/src/api" }],
      stopped: [],
    });
  });

  it("keeps remembered repositories without a clone, and the stopped ones", () => {
    const store = stopWatching(
      remember(remember(emptyStore, { repository: "acme/api" }), {
        repository: "acme/web",
        clone: "/src/web",
      }),
      "acme/api"
    );

    assert.deepStrictEqual(parseStore(serializeStore(store)), store);
  });

  it("reads as empty when missing or malformed", () => {
    assert.deepStrictEqual(parseStore(undefined), emptyStore);
    assert.deepStrictEqual(parseStore("{"), emptyStore);
    assert.deepStrictEqual(parseStore("42"), emptyStore);
    assert.deepStrictEqual(
      parseStore(JSON.stringify({ remembered: "x", stopped: [1, "acme/api"] })),
      { remembered: [], stopped: ["acme/api"] }
    );
  });
});

describe("Remembering a repository", () => {
  it("keeps its clone when added again without one", () => {
    const store = remember(
      remember(emptyStore, { repository: "acme/api", clone: "/src/api" }),
      { repository: "Acme/API" }
    );

    assert.deepStrictEqual(store.remembered, [
      { repository: "Acme/API", clone: "/src/api" },
    ]);
  });

  it("leaves a stopped repository stopped", () => {
    const stopped = stopWatching(emptyStore, "acme/api");

    const store = remember(stopped, { repository: "acme/api", clone: "/a" });

    assert.deepStrictEqual(store.stopped, ["acme/api"]);
  });
});

describe("The watched repositories", () => {
  const sightings: Sightings = {
    listed: ["acme/listed", "acme/api is:closed"],
    open: [
      { clone: "/src/open", repository: "acme/open", named: ["acme/open"] },
    ],
    localClones: {},
  };
  const store = remember(emptyStore, { repository: "acme/kept", clone: "/k" });

  it("come from the setting, the open folders, then those remembered", () => {
    assert.deepStrictEqual(watchedRepositories(sightings, store), [
      "acme/listed",
      "acme/open",
      "acme/kept",
    ]);
  });

  it("leave out a stopped repository, whatever its source, until watched again", () => {
    let stopped = store;
    for (const name of ["ACME/listed", "acme/open", "acme/kept"])
      stopped = stopWatching(stopped, name);

    assert.deepStrictEqual(watchedRepositories(sightings, stopped), []);
    assert.deepStrictEqual(
      watchedRepositories(sightings, watchAgain(stopped, "acme/open")),
      ["acme/open"]
    );
  });
});

describe("A known repository", () => {
  it("names every source it comes from", () => {
    const [known] = knownRepositories(
      {
        listed: ["acme/api"],
        open: [
          { clone: "/src/api", repository: "acme/api", named: ["acme/api"] },
        ],
        localClones: {},
      },
      remember(emptyStore, { repository: "acme/api", clone: "/src/api" }),
      everywhere
    );

    assert.deepStrictEqual(known.sources, [
      "Open folder",
      "Repositories setting",
      "Remembered",
    ]);
  });

  it("takes its clone from Local Clones first, even when that folder is gone", () => {
    const [known] = knownRepositories(
      {
        listed: [],
        open: [
          { clone: "/src/api", repository: "acme/api", named: ["acme/api"] },
        ],
        localClones: { "acme/api": "/gone/api" },
      },
      emptyStore,
      (folder) => folder !== "/gone/api"
    );

    assert.deepStrictEqual(known.clone, {
      path: "/gone/api",
      fromLocalClones: true,
      missing: true,
    });
  });

  it("takes an open folder whose remotes name it over the remembered clone", () => {
    const [known] = knownRepositories(
      {
        listed: [],
        open: [
          {
            clone: "/src/fork",
            repository: "me/api",
            named: ["me/api", "acme/api"],
          },
        ],
        localClones: {},
      },
      remember(emptyStore, { repository: "acme/api", clone: "/old/api" }),
      everywhere
    ).filter((k) => k.repository === "acme/api");

    assert.strictEqual(known.clone?.path, "/src/fork");
  });

  it("flags a remembered clone that is gone, and has none when added by name", () => {
    const known = knownRepositories(
      nothing,
      remember(remember(emptyStore, { repository: "acme/web" }), {
        repository: "acme/api",
        clone: "/gone/api",
      }),
      () => false
    );

    assert.deepStrictEqual(
      known.map((k) => [k.repository, k.clone]),
      [
        [
          "acme/api",
          { path: "/gone/api", fromLocalClones: false, missing: true },
        ],
        ["acme/web", undefined],
      ]
    );
  });

  it("is listed stopped, and sorted by name whatever its case", () => {
    const store = stopWatching(
      remember(remember(emptyStore, { repository: "zeta/b" }), {
        repository: "Alpha/a",
      }),
      "zeta/b"
    );

    assert.deepStrictEqual(
      knownRepositories(nothing, store, everywhere).map((k) => [
        k.repository,
        k.stopped,
      ]),
      [
        ["Alpha/a", false],
        ["zeta/b", true],
      ]
    );
  });

  it("isn't listed once nothing names it, though it stays stopped", () => {
    const store = stopWatching(emptyStore, "acme/gone");

    assert.deepStrictEqual(knownRepositories(nothing, store, everywhere), []);
    assert.deepStrictEqual(
      watchedRepositories({ ...nothing, listed: ["acme/gone"] }, store),
      []
    );
  });
});

describe("A row of Manage Repositories", () => {
  const row = (clone?: {
    path: string;
    fromLocalClones: boolean;
    missing: boolean;
  }) =>
    describeRow({
      repository: "acme/api",
      sources: ["Open folder", "Remembered"],
      ...(clone && { clone }),
      stopped: false,
    });

  it("joins its sources, and shows its clone", () => {
    assert.deepStrictEqual(
      row({ path: "/src/api", fromLocalClones: false, missing: false }),
      { description: "Open folder · Remembered", detail: "/src/api" }
    );
  });

  it("says when the clone comes from the Local Clones setting", () => {
    assert.strictEqual(
      row({ path: "/src/api", fromLocalClones: true, missing: false }).detail,
      "/src/api (Local Clones setting)"
    );
    assert.strictEqual(
      row({ path: "/gone", fromLocalClones: true, missing: true }).detail,
      "$(warning) Clone missing: /gone (Local Clones setting)"
    );
  });

  it("warns when there is no clone, or it is missing", () => {
    assert.strictEqual(row().detail, "$(warning) No clone");
    assert.strictEqual(
      row({ path: "/gone", fromLocalClones: false, missing: true }).detail,
      "$(warning) Clone missing: /gone"
    );
  });
});

describe("Adding a repository by name", () => {
  const known = knownRepositories(
    nothing,
    stopWatching(
      remember(remember(emptyStore, { repository: "acme/api" }), {
        repository: "acme/old",
      }),
      "acme/old"
    ),
    everywhere
  );

  it("is offered straight from the filter for an owner/name not listed", () => {
    assert.strictEqual(typedRepository(" acme/new ", known), "acme/new");
    assert.strictEqual(typedRepository("ACME/API", known), undefined);
    assert.strictEqual(typedRepository("acme/old", known), undefined);
    assert.strictEqual(typedRepository("acme", known), undefined);
  });

  it("asks for owner/name, refuses one already watched, and takes a stopped one", () => {
    assert.strictEqual(problemAdding("", known), undefined);
    assert.strictEqual(
      problemAdding("acme", known),
      "Type the GitHub repository as owner/name, such as acme/api."
    );
    assert.strictEqual(
      problemAdding("Acme/Api", known),
      "acme/api is already on the Dashboard."
    );
    assert.strictEqual(problemAdding("acme/old", known), undefined);
    assert.strictEqual(problemAdding("acme/new", known), undefined);
  });
});
