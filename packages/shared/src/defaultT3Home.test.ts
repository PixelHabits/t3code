import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { defaultT3Home } from "./defaultT3Home.ts";

it.layer(NodeServices.layer)("defaultT3Home", (it) => {
  it.effect.each([
    // Desktop capture helpers write under the XDG folder before any T3 state exists there.
    {
      directories: [".t3/userdata", ".local/share/t3code/hyprland-capture"],
      home: ".t3",
    },
    { directories: [".t3/userdata", ".local/share/t3code/userdata"], home: ".local/share/t3code" },
  ])("on Linux with $directories, uses $home", ({ directories, home }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-default-home-" });
      for (const directory of directories) {
        yield* fs.makeDirectory(`${homeDirectory}/${directory}`, { recursive: true });
      }
      const resolved = defaultT3Home({ platform: "linux", homeDirectory, xdgDataHome: undefined });
      assert.equal(resolved, `${homeDirectory}/${home}`);
    }),
  );
});
