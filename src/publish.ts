import { dlopen } from "bun:ffi";
import { relative } from "node:path";

/** Checks containment of already resolved paths, including the root itself. */
export function isInside(root: string, path: string) {
  const location = relative(root, path);
  return location !== ".." && !location.startsWith("../");
}

/** Atomically renames a completed directory without replacing any existing destination.
 * @throws On unsupported platforms or when the native rename API cannot be loaded. */
export function publishDirectory(staging: string, target: string) {
  const source = Buffer.from(`${staging}\0`);
  const destination = Buffer.from(`${target}\0`);
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    });
    try {
      return library.symbols.renamex_np(source, destination, 0x4 /* RENAME_EXCL */);
    } finally {
      library.close();
    }
  }
  if (process.platform !== "linux") throw new Error("Dry runs require Linux or macOS.");
  const library = dlopen("libc.so.6", {
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  try {
    const atFdcwd = -100;
    return library.symbols.renameat2(
      atFdcwd,
      source,
      atFdcwd,
      destination,
      1 /* RENAME_NOREPLACE */,
    );
  } finally {
    library.close();
  }
}
