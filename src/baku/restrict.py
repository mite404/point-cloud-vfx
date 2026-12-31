import ctypes
import json
import os
import shutil
import sys
from pathlib import Path

CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = (1 << i for i in range(4))


class PathRule(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("access", ctypes.c_uint64), ("fd", ctypes.c_int)]


def restrict(bundle, runtime, executable):
    if sys.platform != "linux" or os.uname().machine not in ("x86_64", "aarch64"):
        raise OSError("Coverage requires macOS, or Linux Landlock on x86-64 or ARM64")
    libc = ctypes.CDLL(None, use_errno=True)

    def checked(result):
        if result < 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        return result

    abi = checked(libc.syscall(CREATE_RULESET, 0, 0, 1))
    if abi < 2:
        raise OSError("Coverage requires Landlock ABI 2 or newer")
    all_rights = (1 << (15 if abi >= 3 else 14)) - 1
    rights = ctypes.c_uint64(all_rights)
    rules = checked(libc.syscall(CREATE_RULESET, ctypes.byref(rights), ctypes.sizeof(rights), 0))

    def allow(path, access):
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            rule = PathRule(access, fd)
            checked(libc.syscall(ADD_RULE, rules, 1, ctypes.byref(rule), 0))
        finally:
            os.close(fd)

    read = READ_FILE | READ_DIR
    try:
        for path in (bundle, runtime):
            allow(path, all_rights & ~EXECUTE)
        for path in {executable.parent, executable.parent.parent / "lib", Path("/usr/lib")}:
            allow(path, read | EXECUTE)
        for path in (
            "/etc/ld.so.cache",
            "/proc/cpuinfo",
            "/proc/meminfo",
            "/proc/self/maps",
            "/dev/urandom",
        ):
            allow(path, READ_FILE)
        allow("/dev/null", READ_FILE | WRITE_FILE)
        checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
        checked(libc.syscall(RESTRICT_SELF, rules, 0))
    finally:
        os.close(rules)


def seatbelt(bundle, runtime, executable):
    """Writes the macOS sandbox profile. The last rule that matches wins."""

    def under(*paths):
        return " ".join(f"(subpath {json.dumps(os.path.realpath(p))})" for p in paths)

    install = executable.parent.parent
    # ponytail: system files stay readable. Deny them too once Blender's reads on macOS are known.
    return f"""(version 1)
(allow default)
(deny network*)
(allow network-bind network-inbound {under(runtime)})
(deny process-exec*)
(allow process-exec* {under(install)})
(deny file-write*)
(allow file-write* {under(bundle, runtime)} (literal "/dev/null"))
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders"))
(allow file-read-data {under(bundle, runtime, install)})
"""


if __name__ == "__main__":
    bundle, runtime, socket = sys.argv[1:]
    try:
        cli = shutil.which("ba")
        if not cli:
            raise OSError("Cannot locate Baku")
        executable = Path(cli).resolve().with_name("ba-daemon")
        command = [str(executable), "--socket", socket, "--no-gpu", "--no-default-extensions"]
        if sys.platform == "darwin":
            profile = seatbelt(bundle, runtime, executable)
            command = ["/usr/bin/sandbox-exec", "-p", profile, *command]
        else:
            restrict(bundle, runtime, executable)
        os.chdir(bundle)
        os.execve(
            command[0],
            command,
            {"HOME": runtime, "BAKU_RUNTIME_DIR": runtime, "TMPDIR": runtime, "PATH": "/usr/bin"},
        )
    except OSError as error:
        sys.exit(f"Cannot start confined Baku: {error}")
