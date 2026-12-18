// oxlint-disable effecttsgo/node-builtin-import -- the pre-ready Electron path resolves the home synchronously, before any Effect runtime starts.
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "./HostProcess.ts";

// Other programs also write under the XDG `t3code` folder, so a home counts once it holds T3 state.
const holdsState = (home: string) =>
  NodeFS.statSync(NodePath.join(home, "userdata"), { throwIfNoEntry: false })?.isDirectory() ===
  true;

/** Linux uses the XDG data home unless only ~/.t3 holds T3 state. */
export function defaultT3Home(input: {
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly xdgDataHome: string | undefined;
}): string {
  const legacyHome = NodePath.join(input.homeDirectory, ".t3");
  if (input.platform !== "linux") {
    return legacyHome;
  }
  const xdgHome = NodePath.join(
    input.xdgDataHome?.trim() || NodePath.join(input.homeDirectory, ".local", "share"),
    "t3code",
  );
  return holdsState(xdgHome) || !holdsState(legacyHome) ? xdgHome : legacyHome;
}

export const defaultT3HomeForHost = Effect.gen(function* () {
  return defaultT3Home({
    platform: yield* HostProcess.Platform,
    homeDirectory: yield* HostProcess.HomeDirectory,
    xdgDataHome: (yield* HostProcess.Environment).XDG_DATA_HOME,
  });
});
