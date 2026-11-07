import { isBareGitConfig } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
};

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry !== "");

/** Git deletes a worktree's admin folder, and this file in it, when the worktree is removed. */
export const CREATED_WORKTREE_MARKER = "t3code-created";

const makeGit = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
  };
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({ command: "git", args: ["-C", cwd, ...args], env, timeoutBehavior: "timedOutResult" })
      .pipe(
        Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
        Effect.orElseSucceed(() => null),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  const listWorktrees = Effect.fnUntraced(function* (cwd: string) {
    return (
      (yield* git(cwd, ["worktree", "list", "--porcelain", "-z"])) ??
      (yield* git(cwd, ["worktree", "list", "--porcelain"]))?.replaceAll("\n", "\0") ??
      null
    );
  });
  return { git, listWorktrees };
});

/**
 * Whether a folder only holds a repository's metadata and worktrees: its `.git` file points at
 * metadata inside it, a linked worktree lives inside it, and either the repository is bare or it
 * has commits but no index. A checkout whose tracked files are all deleted keeps its index, and a
 * fresh one has no commit. Anything this cannot establish answers false.
 */
export const makeIsWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { git: gitIn, listWorktrees } = yield* makeGit;

  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  return Effect.fn("ProjectService.isWorktreeContainer")(function* (workspaceRoot: string) {
    // A `.git` directory is an ordinary checkout, so only a gitfile costs any Git process.
    const gitfileTarget = yield* fileSystem.readFileString(path.join(workspaceRoot, ".git")).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    if (gitfileTarget === undefined) return false;
    const root = yield* realPath(workspaceRoot);
    const gitDir = yield* realPath(path.resolve(workspaceRoot, gitfileTarget));
    if (root._tag === "None" || gitDir._tag === "None") return false;
    if (!isInside(root.value, gitDir.value)) return false;

    const git = (args: ReadonlyArray<string>) => gitIn(workspaceRoot, args);

    // Initializing Git in a bare container clears core.bare, so it is refused while still bare.
    const isBare = yield* git(["rev-parse", "--is-bare-repository"]);
    if (isBare === null) return false;
    if (isBare.trim() !== "true") {
      const hasCommit = yield* git(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"]);
      if (hasCommit === null) return false;
      const hasIndex = yield* fileSystem
        .exists(path.join(gitDir.value, "index"))
        .pipe(Effect.orElseSucceed(() => true));
      if (hasIndex) return false;
    }

    const worktrees = yield* listWorktrees(workspaceRoot);
    if (worktrees === null) return false;
    // The first entry is the main worktree, which Git reports as the metadata directory here.
    const linkedWorktreePaths = splitNul(worktrees)
      .filter((field) => field.startsWith("worktree "))
      .slice(1)
      .map((field) => field.slice("worktree ".length));
    for (const worktreePath of linkedWorktreePaths) {
      const worktree = yield* realPath(worktreePath);
      if (worktree._tag === "Some" && isInside(root.value, worktree.value)) return true;
    }
    return false;
  });
});

/**
 * A bare worktree container: `.git` is a file naming `.bare`, a bare repository. T3 Code takes the
 * folder as a project, runs Git in it, and keeps the repository's checkouts as its children.
 */
export const makeIsBareWorktreeContainer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("WorktreeContainer.isBareWorktreeContainer")(
    function* (folder: string) {
      const gitDir = path.join(folder, ".bare");
      const target = parseGitfileTarget(
        yield* fileSystem.readFileString(path.join(folder, ".git")),
      );
      if (target === undefined) return false;
      const [pointed, bare] = yield* Effect.all([
        fileSystem.realPath(path.resolve(folder, target)),
        fileSystem.realPath(gitDir),
      ]);
      return (
        pointed === bare &&
        isBareGitConfig(yield* fileSystem.readFileString(path.join(gitDir, "config")))
      );
    },
    Effect.orElseSucceed(() => false),
  );
});

/**
 * Who a bare container's child at `worktreePath`, which may be missing, belongs to: T3 Code when
 * Git's admin folder for it holds the marker, the owner when it does not. Git deletes that folder,
 * and the marker with it, when it forgets the worktree, which leaves the child unregistered.
 */
export const makeContainerWorktreeMark = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("WorktreeContainer.worktreeMark")(
    function* (
      worktreePath: string,
    ): Effect.fn.Return<"marked" | "unmarked" | "unregistered", PlatformError.PlatformError> {
      const adminRoot = path.join(path.dirname(worktreePath), ".bare", "worktrees");
      const names = yield* fileSystem
        .readDirectory(adminRoot)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
      for (const name of names) {
        const adminDir = path.join(adminRoot, name);
        const gitFile = yield* fileSystem
          .readFileString(path.join(adminDir, "gitdir"))
          .pipe(Effect.orElseSucceed(() => ""));
        // Git writes this path relative to the admin folder under worktree.useRelativePaths.
        if (path.resolve(adminDir, gitFile.trim()) === path.join(worktreePath, ".git"))
          return (yield* fileSystem.exists(path.join(adminDir, CREATED_WORKTREE_MARKER)))
            ? "marked"
            : "unmarked";
      }
      return "unregistered";
    },
    Effect.orElseSucceed(() => "unmarked" as const),
  );
});

export class ContainerDefaultWorktreeMissingError extends Schema.TaggedError<ContainerDefaultWorktreeMissingError>()(
  "ContainerDefaultWorktreeMissingError",
  { container: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `No worktree of ${this.container} has its default branch ${this.branch} checked out. Run git worktree add ${this.branch} ${this.branch} in that folder, or start the thread in a new worktree.`;
  }
}

/**
 * Where a project's project-folder threads work: null for the project folder itself, or in a bare
 * container, the linked worktree on the repository's HEAD branch, which T3 Code did not create.
 */
export const makeProjectFolderCheckout = Effect.gen(function* () {
  const isBareWorktreeContainer = yield* makeIsBareWorktreeContainer;
  const { git, listWorktrees } = yield* makeGit;
  return Effect.fn("WorktreeContainer.projectFolderCheckout")(function* (projectRoot: string) {
    if (!(yield* isBareWorktreeContainer(projectRoot))) return null;
    const branch =
      (yield* git(projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim() ?? "HEAD";
    const worktree = ((yield* listWorktrees(projectRoot)) ?? "")
      .split("\0\0")
      .map((entry) => entry.split("\0"))
      .find(
        (fields) =>
          fields.includes(`branch refs/heads/${branch}`) &&
          !fields.some((field) => field === "prunable" || field.startsWith("prunable ")),
      )
      ?.find((field) => field.startsWith("worktree "));
    if (worktree === undefined)
      return yield* new ContainerDefaultWorktreeMissingError({ container: projectRoot, branch });
    return { worktreePath: worktree.slice("worktree ".length), branch };
  });
});
