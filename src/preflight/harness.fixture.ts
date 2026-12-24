import { copyFile, cp, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

const repo = join(import.meta.dir, "../..");

/** Copies the CLI into an isolated checkout so tests never write real operator approvals. */
export async function fixtureHarness(dir: string) {
  await mkdir(join(dir, "scripts"), { recursive: true });
  await Promise.all([
    cp(join(repo, "src"), join(dir, "src"), { recursive: true }),
    copyFile(join(repo, "scripts/preflight.ts"), join(dir, "scripts/preflight.ts")),
    copyFile(join(repo, ".gitignore"), join(dir, ".gitignore")),
    ...["experiments", "node_modules", ".venv", ".python-version", "pyproject.toml", "uv.lock"].map(
      (name) => symlink(join(repo, name), join(dir, name)),
    ),
  ]);
  if (Bun.spawnSync(["git", "init", "-q", dir]).exitCode !== 0) {
    throw new Error("Could not initialize the fixture harness checkout");
  }
}
