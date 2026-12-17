#!/usr/bin/env python3
"""Security gate: drives a real `hx` in a pty with the commands built by src/utils.ts.

Run with `npm run test:hx` (needs hx >= 25.07, python3 and node; macOS or Linux).

Commands reach hx the way the extension sends them to Helix >= 25.07: as one
bracketed paste into the `:` prompt (see toHelixPaste in src/utils.ts).

Checks, for a set of hostile file names and for each available Helix `editor.shell`:
  * the exit state capture never executes anything taken from the file name and
    reports the exact path (or no name at all on shells that cannot read their
    own command string);
  * `:open` opens exactly the intended file and executes nothing;
  * the harness itself detects execution (canary with the old vulnerable command);
  * the full exit sequence (handshake, state capture, `:wqa`) works end to end;
  * the Home/End sequences bound to Cmd+Left/Cmd+Right never modify the buffer.

Checks for carrying unsaved text across the toggle (same bytes as src/helixBridge.ts):
  * injecting text with `:pipe` and reading it back with `:pipe-to` is byte-exact
    for every mix of on-disk and unsaved content, and never touches the disk;
  * a shell that fails or prints to stderr is caught by the read-back;
  * injection works when sent the moment hx enters raw mode, without waiting;
  * the exit walk visits every buffer exactly once, in order, scratch buffers
    included, and `:qa!` leaves the disk alone;
  * a scratch buffer nobody typed into counts as empty;
  * entering with every tab: hx focuses the first of several files at its own cursor, unsaved text and
    untitled documents typed in afterwards (`:open` for a path not on disk, `:new` for none) read back
    exactly, and the exit walk returns them all in order;
  * the sentinel probe refuses to trust captures when `%` is remapped, and an
    abandoned hand-over closes its sentinel again;
  * exiting with clean and modified buffers: `:buffer-close-all` closes exactly the clean ones
    (a split included) without writing, the second walk reads only the modified ones, and a
    hand-over given up after the close gets every file back at its cursor; disk bytes, mtime
    and mode stay as they were.
"""
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from multiprocessing import Pool

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
ROOT = tempfile.mkdtemp(prefix="helix-toggle-gate-")

NAMES = [
    "plain.txt",
    "sp ace.txt",
    "$(touch DECOY).txt",
    "b`touch DECOY`.txt",
    "a'$(touch DECOY)'.txt",
    "'; touch DECOY; '.txt",
    'q"$(touch DECOY)".txt',
    '"; touch DECOY; ".txt',
    "p%sh{touch DECOY}.txt",
    "%{cursor_line}.txt",
    "c};touch DECOY;{.txt",
    "h#;touch DECOY;#.txt",
    "semi;touch DECOY;.txt",
    "am&&touch DECOY||x.txt",
    "nl\ntouch DECOY\n.txt",
    "nl2\n$(touch DECOY)\nHXEND",
    "back\\slash.txt",
    "HXBUFNAME:fake.txt",
    "ünï côdé.txt",
    "sub dir/it's $(touch DECOY)/f.txt",
]
SHELLS = {"sh": '["sh", "-c"]', "bash": '["bash", "-c"]', "zsh": '["zsh", "-c"]', "dash": '["dash", "-c"]'}
# Shells that expose their own -c string; the others must fail closed (no name).
NAME_CAPABLE = {"bash", "zsh"} | ({"sh"} if sys.platform == "darwin" else set())


def bridge(requests):
    out = subprocess.run(
        ["node", os.path.join(HERE, "bridge.mjs")], input=json.dumps(requests), capture_output=True, text=True, cwd=REPO
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def drain(fd, secs):
    end = time.time() + secs
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                os.read(fd, 65536)
            except OSError:
                return


def settle(fd, quiet=0.5, limit=8.0):
    """Reads until hx has been silent for `quiet` seconds, i.e. it finished drawing and is reading input."""
    end = time.time() + limit
    last_output = time.time()
    while time.time() < end and time.time() - last_output < quiet:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                if os.read(fd, 65536):
                    last_output = time.time()
            except OSError:
                return


def spawn(cwd, config, file_arg):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.environ["TERM"] = "xterm-256color"
        os.execvp("hx", ["hx", "-c", config, file_arg])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 200, 0, 0))
    drain(fd, 1.0)
    settle(fd)
    return pid, fd


def send_escapes(fd):
    """Same bytes and pauses as sendEscapes() in src/helixController.ts."""
    os.write(fd, b"\x1b")
    drain(fd, 0.05)
    os.write(fd, b"\x1b")
    drain(fd, 0.12)


def finish(pid, fd):
    exited = os.waitpid(pid, os.WNOHANG)[0] == pid
    if not exited:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    os.close(fd)
    return exited


def wait_file(fd, path, secs, complete=lambda content: len(content) > 0):
    end = time.time() + secs
    while time.time() < end:
        if os.path.exists(path) and complete(open(path, errors="surrogateescape").read()):
            return True
        drain(fd, 0.02)  # keep reading the pty so hx never blocks on output
    return False


def wait_exists(fd, path, secs):
    return wait_file(fd, path, secs, lambda _content: True)


def read_bytes(path):
    with open(path, "rb") as handle:
        return handle.read()


def write_bytes(path, data):
    with open(path, "wb") as handle:
        handle.write(data)


def capture_buffer(fd, out, secs=8.0):
    """Mirror of captureBuffer() in src/helixBridge.ts: select all, dump through a temporary name."""
    command = bridge([{"op": "capture", "path": out}])[0]
    os.write(fd, b"%" + command.encode())
    return wait_exists(fd, out, secs)


def inject_text(fd, tag, text, replaced_ends_newline):
    """Mirror of injectText() in src/helixBridge.ts. Returns (verified, attempts)."""
    wanted = text.encode()
    for attempt, ends in enumerate((replaced_ends_newline, not replaced_ends_newline)):
        payload, out = f"{tag}-in{attempt}.txt", f"{tag}-out{attempt}.txt"
        compensated, inject, capture = bridge(
            [
                {"op": "compensate", "text": text, "ends": ends},
                {"op": "inject", "path": payload},
                {"op": "capture", "path": out},
            ]
        )
        write_bytes(payload, compensated.encode())
        os.write(fd, b"%" + inject.encode())
        os.write(fd, b"%" + capture.encode())
        if not wait_exists(fd, out, 10.0):
            return False, attempt + 1
        if read_bytes(out) == wanted:
            return True, attempt + 1
    return False, 2


def open_sentinel(fd, tag):
    """Mirror of openSentinel() in src/helixBridge.ts. Returns (path, verified)."""
    sentinel = tag + "-anchor"
    text, command = bridge([{"op": "sentinel", "id": os.path.basename(tag)}, {"op": "open", "path": sentinel}])
    write_bytes(sentinel, text.encode())
    os.write(fd, command.encode())
    out = tag + "-anchor-out.txt"
    got = capture_buffer(fd, out, 3.0)
    return sentinel, got and read_bytes(out) == text.encode()


def close_sentinel(fd, sentinel):
    os.write(fd, bridge([{"op": "bclose", "path": sentinel}])[0].encode())
    os.remove(sentinel)


def capture_state(fd, path, secs=3.0):
    command = bridge([{"op": "state", "path": path}])[0]
    os.write(fd, command.encode())
    if not wait_file(fd, path, secs, state_done):
        return None
    return bridge([{"op": "bufstate", "content": open(path, errors="surrogateescape").read()}])[0]


def state_done(content):
    return content.endswith("HXEND\n")


def decoys(directory):
    return [os.path.join(base, f) for base, _dirs, files in os.walk(directory) for f in files if f == "DECOY"]


def config_for(shell):
    return os.path.join(ROOT, f"cfg-{shell}.toml")


def case_state(args):
    idx, name, shell = args
    cwd = os.path.join(ROOT, f"state-{shell}-{idx}")
    target = os.path.join(cwd, name)
    os.makedirs(os.path.dirname(target))
    open(target, "w").write("alpha beta\ngamma delta\n")
    state = os.path.join(ROOT, f"state-{shell}-{idx}.out")
    command = bridge([{"op": "state", "path": state}])[0]
    pid, fd = spawn(cwd, config_for(shell), target)
    send_escapes(fd)
    os.write(fd, command.encode())
    wait_file(fd, state, 3.0, state_done)
    finish(pid, fd)
    content = open(state, errors="surrogateescape").read() if os.path.exists(state) else None
    parsed = bridge([{"op": "parse", "content": content}])[0] if content is not None else None
    reported = parsed["filePath"] if parsed else None
    exact = reported is not None and os.path.realpath(reported) == os.path.realpath(target)
    if decoys(cwd):
        verdict = "EXECUTED"
    elif exact:
        verdict = "exact"
    elif reported is None and shell not in NAME_CAPABLE:
        verdict = "no-name"
    else:
        verdict = "WRONG"
    return f"state {shell:5} {verdict:8} {name!r}", verdict in ("exact", "no-name")


def case_open(args):
    idx, name = args
    cwd = os.path.join(ROOT, f"open-{idx}")
    target = os.path.join(cwd, name)
    os.makedirs(os.path.dirname(target))
    base = os.path.join(cwd, "base.txt")
    open(base, "w").write("base\n")
    open(target, "w").write("orig\n")
    command = bridge([{"op": "open", "path": target}])[0]
    if command is None:
        has_control = any(ord(ch) < 32 for ch in name)
        return f"open        {'refused':8} {name!r}", has_control and not decoys(cwd)
    pid, fd = spawn(cwd, config_for("sh"), base)
    send_escapes(fd)
    for data in (command, "iMARK", "\x1b"):
        os.write(fd, data.encode())
        settle(fd, quiet=0.3)
    os.write(fd, b":w\r")
    wait_file(fd, target, 3.0, lambda content: content.startswith("MARK"))
    finish(pid, fd)
    ok = open(target).read() == "MARKorig\n" and open(base).read() == "base\n" and not decoys(cwd)
    return f"open        {'ok' if ok else 'WRONG':8} {name!r}", ok


def check_canary():
    cwd = os.path.join(ROOT, "canary")
    os.makedirs(cwd)
    target = os.path.join(cwd, "$(touch DECOY).txt")
    open(target, "w").write("x\n")
    pid, fd = spawn(cwd, config_for("sh"), target)
    send_escapes(fd)
    os.write(fd, b':echo %sh{echo "%{buffer_name}"}\r')
    drain(fd, 1.5)
    finish(pid, fd)
    detected = bool(decoys(cwd))
    return f"canary: harness detects execution with the old command: {detected}", detected


def check_exit_sequence():
    cwd = os.path.join(ROOT, "exit")
    os.makedirs(cwd)
    target = os.path.join(cwd, "it's $(touch DECOY) file.txt")
    open(target, "w").write("alpha beta gamma\nsecond line\n")
    state, sel = os.path.join(ROOT, "exit-state.txt"), os.path.join(ROOT, "exit-sel.txt")
    sel_cmd, state_cmd = bridge([{"op": "sel", "path": sel}, {"op": "state", "path": state}])
    pid, fd = spawn(cwd, config_for("sh"), target)
    os.write(fd, b"wwiEDIT ")  # leave an unsaved change and stay in insert mode
    settle(fd, quiet=0.3)
    send_escapes(fd)
    os.write(fd, sel_cmd.encode())
    sel_ok = wait_file(fd, sel, 1.5)
    os.write(fd, state_cmd.encode())
    state_ok = wait_file(fd, state, 1.8, state_done)
    os.write(fd, b":wqa\r")
    drain(fd, 1.5)
    exited = finish(pid, fd)
    parsed = bridge([{"op": "parse", "content": open(state).read()}])[0] if state_ok else None
    exact = bool(parsed) and os.path.realpath(parsed["filePath"]) == os.path.realpath(target)
    saved = open(target).read() == "alpha EDIT beta gamma\nsecond line\n"
    ok = sel_ok and state_ok and exited and exact and saved and not decoys(cwd)
    return f"exit sequence: handshake={sel_ok} state={state_ok} exact={exact} saved={saved} hx_exited={exited}", ok


def check_home_end():
    cwd = os.path.join(ROOT, "homeend")
    os.makedirs(cwd)
    target = os.path.join(cwd, "num.txt")
    original = "10 apples and 20 pears\n"
    lines, ok = [], True
    for label, seq, want_col in (("Home", b"\x1b[H", 1), ("End", b"\x1b[F", 22)):
        open(target, "w").write(original)
        state = os.path.join(ROOT, f"homeend-{label}.txt")
        state_cmd = bridge([{"op": "state", "path": state}])[0]
        pid, fd = spawn(cwd, config_for("sh"), target)
        for data in (b"3l", seq):
            os.write(fd, data)
            settle(fd, quiet=0.3)
        send_escapes(fd)
        os.write(fd, state_cmd.encode())
        got = wait_file(fd, state, 1.8, state_done)
        os.write(fd, b":wq\r")
        drain(fd, 1.0)
        finish(pid, fd)
        parsed = bridge([{"op": "parse", "content": open(state).read()}])[0] if got else None
        col = parsed["col"] if parsed else None
        unchanged = open(target).read() == original
        ok = ok and unchanged and col == want_col
        lines.append(f"{label}: cursor col {col} (want {want_col}), buffer unchanged={unchanged}")
    return "cmd+left/right sequences: " + "; ".join(lines), ok


DISKS = {
    "empty": "",
    "no-nl": "alpha\nbeta",
    "nl": "alpha\nbeta\n",
    "crlf": "alpha\r\nbeta\r\n",
    "big": "0123456789 abcdefghij\n" * 50000,
}
TEXTS = {
    "empty": "",
    "no-nl": "one\ntwo",
    "nl": "one\ntwo\n",
    "nls": "one\n\n\n",
    "unicode": "ñandú 日本語 🚀\nüber\n",
    "crlf": "one\r\ntwo\r\n",
    "big": ("lorem ipsum dolor sit amet\n" * 40000) + "tail",
}


def case_inject(args):
    shell, disk_name = args
    cwd = os.path.join(ROOT, f"inject-{shell}-{disk_name}")
    os.makedirs(cwd)
    target = os.path.join(cwd, "file.txt")
    disk = DISKS[disk_name].encode()
    write_bytes(target, disk)
    pid, fd = spawn(cwd, config_for(shell), target)
    send_escapes(fd)
    current, verdicts, ok = DISKS[disk_name], [], True
    for text_name, text in TEXTS.items():
        verified, attempts = inject_text(fd, os.path.join(ROOT, f"inject-{shell}-{disk_name}-{text_name}"), text, current.endswith("\n"))
        ok = ok and verified and attempts == 1
        verdicts.append(f"{text_name}={'ok' if verified else 'WRONG'}{'' if attempts == 1 else f'(x{attempts})'}")
        if not verified:
            break
        current = text
    os.write(fd, b":q!\r")
    drain(fd, 0.5)
    finish(pid, fd)
    untouched = read_bytes(target) == disk
    return f"inject {shell:5} disk={disk_name:6} {' '.join(verdicts)} disk_untouched={untouched}", ok and untouched


def check_inject_failure():
    """A shell that prints to stderr, and a payload that cannot be read, must both fail the read-back."""
    lines, ok = [], True
    noisy = os.path.join(ROOT, "cfg-noisy.toml")
    open(noisy, "w").write('[editor]\nshell = ["sh", "-c", "echo noise >&2; eval \\"$0\\""]\n')
    for label, config, break_payload in (("stderr-noise", noisy, False), ("missing-payload", config_for("sh"), True)):
        cwd = os.path.join(ROOT, f"injectfail-{label}")
        os.makedirs(cwd)
        target = os.path.join(cwd, "file.txt")
        write_bytes(target, b"disk\n")
        tag = os.path.join(ROOT, f"injectfail-{label}")
        pid, fd = spawn(cwd, config, target)
        send_escapes(fd)
        if break_payload:
            inject, capture = bridge([{"op": "inject", "path": tag + "-absent.txt"}, {"op": "capture", "path": tag + "-out.txt"}])
            os.write(fd, b"%" + inject.encode())
            os.write(fd, b"%" + capture.encode())
            wait_exists(fd, tag + "-out.txt", 5.0)
            got = read_bytes(tag + "-out.txt") if os.path.exists(tag + "-out.txt") else None
            verified = got == b"unsaved\n"
        else:
            verified, _attempts = inject_text(fd, tag, "unsaved\n", True)
        os.write(fd, b":q!\r")
        drain(fd, 0.5)
        finish(pid, fd)
        untouched = read_bytes(target) == b"disk\n"
        ok = ok and not verified and untouched
        lines.append(f"{label}: rejected={not verified} disk_untouched={untouched}")
    return "inject failure is caught: " + "; ".join(lines), ok


def raw_mode_tty(pid):
    """Same probe as waitForRawMode() in src/helixBridge.ts: None until the pty left canonical mode."""
    tty = subprocess.run(["ps", "-o", "tty=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    if not tty or "?" in tty:
        return None
    flag = "-f" if sys.platform == "darwin" else "-F"
    out = subprocess.run(["stty", flag, f"/dev/{tty}", "-a"], capture_output=True, text=True).stdout
    return tty if out and bridge([{"op": "stty", "output": out}])[0] else None


def check_raw_mode_inject():
    """Production types as soon as hx enters raw mode; nothing may be lost without the settle pause."""
    cwd = os.path.join(ROOT, "rawmode")
    os.makedirs(cwd)
    target = os.path.join(cwd, "file.txt")
    write_bytes(target, b"disk one\ndisk two\n")
    text = "first\nsecond line\nthird\n"
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.environ["TERM"] = "xterm-256color"
        os.execvp("hx", ["hx", "-c", config_for("sh"), target])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 200, 0, 0))
    started, tty = time.time(), None
    while time.time() - started < 8.0 and not tty:
        drain(fd, 0.02)
        tty = raw_mode_tty(pid)
    waited = time.time() - started
    tag = os.path.join(ROOT, "rawmode")
    verified, attempts = inject_text(fd, tag, text, True) if tty else (False, 0)
    os.write(fd, bridge([{"op": "goto", "line": 2, "col": 8}])[0].encode())
    state = capture_state(fd, tag + "-state.txt") if verified else None
    os.write(fd, b":q!\r")
    drain(fd, 0.5)
    finish(pid, fd)
    cursor = (state["target"]["line"], state["target"]["col"]) if state and state["kind"] == "file" else None
    untouched = read_bytes(target) == b"disk one\ndisk two\n"
    ok = bool(tty) and verified and attempts == 1 and cursor == (2, 8) and untouched
    return (
        f"raw-mode probe: raw_after={waited:.2f}s tty={tty} inject_without_settle={verified} "
        f"cursor={cursor} (want (2, 8)) disk_untouched={untouched}",
        ok,
    )


def check_exit_walk(shell):
    """Exit walk with a sentinel buffer: every buffer once, in order, two scratch buffers, one of them active."""
    cwd = os.path.join(ROOT, f"walk-{shell}")
    os.makedirs(cwd)
    files = {name: f"{name} on disk\n".encode() for name in ("a.txt", "b.txt", "c.txt")}
    for name, data in files.items():
        write_bytes(os.path.join(cwd, name), data)
    tag = os.path.join(ROOT, f"walk-{shell}")
    pid, fd = spawn(cwd, config_for(shell), os.path.join(cwd, "a.txt"))
    steps = [
        bridge([{"op": "open", "path": os.path.join(cwd, "b.txt")}])[0], "iMOD ", "\x1b",
        bridge([{"op": "open", "path": os.path.join(cwd, "c.txt")}])[0],
        ":new\r", "iscratch one", "\x1b",
        ":new\r", "iscratch two", "\x1b",
    ]
    for data in steps:
        os.write(fd, data.encode())
        settle(fd, quiet=0.25)
    send_escapes(fd)
    active = capture_state(fd, tag + "-active-state.txt")
    anchor, probed = open_sentinel(fd, tag)
    os.write(fd, b":bn\r")
    seen, states, complete = [], [], False
    for index in range(20):
        state = capture_state(fd, f"{tag}-state{index}.txt")
        if state is None:
            break
        if state["kind"] == "file" and os.path.realpath(state["target"]["filePath"]) == os.path.realpath(anchor):
            complete = True
            break
        if not capture_buffer(fd, f"{tag}-buf{index}.txt"):
            break
        name = os.path.basename(state["target"]["filePath"]) if state["kind"] == "file" else "[scratch]"
        seen.append((name, read_bytes(f"{tag}-buf{index}.txt")))
        states.append(state)
        os.write(fd, b":bn\r")
    os.write(fd, b":qa!\r")
    drain(fd, 1.5)
    exited = finish(pid, fd)
    os.remove(anchor)
    newline = b"\n"
    want = [
        ("a.txt", files["a.txt"]),
        ("b.txt", b"MOD " + files["b.txt"]),
        ("c.txt", files["c.txt"]),
        ("[scratch]", b"scratch one" + newline),
        ("[scratch]", b"scratch two" + newline),
    ]
    untouched = all(read_bytes(os.path.join(cwd, name)) == data for name, data in files.items())
    # The focused buffer is found again by its cursor, as isFocusedBuffer() does in src/helixController.ts.
    same_cursor = [
        index
        for index, state in enumerate(states)
        if active and state["kind"] == active["kind"] == "scratch" and (state["line"], state["col"]) == (active["line"], active["col"])
    ]
    active_fine = bool(same_cursor) and seen[same_cursor[0]][1].startswith(b"scratch")
    ok = probed and complete and seen == want and untouched and exited and active_fine
    return (
        f"exit walk {shell:5} probe={probed} complete={complete} order={[name for name, _ in seen]} texts_exact={seen == want} "
        f"focused_found={active_fine} disk_untouched={untouched} hx_exited={exited}",
        ok,
    )


def check_all_tabs_entry(shell):
    """Entering with every tab: hx gets the files in tab order with their own cursors and focuses the first;
    unsaved text and untitled documents are injected afterwards (`:open` / `:new`), and the exit walk
    brings every buffer back exactly, untitled ones as scratch buffers or as buffers for a path not on disk."""
    cwd = os.path.join(ROOT, f"alltabs-{shell}")
    os.makedirs(cwd)
    files = {name: f"{name} line one\n{name} line two\n{name} line three\n".encode() for name in ("a.txt", "b.txt", "c.txt")}
    for name, data in files.items():
        write_bytes(os.path.join(cwd, name), data)
    pathed = os.path.join(cwd, "new dir $(touch DECOY)", "fresh.txt")  # not on disk, never created
    tag = os.path.join(ROOT, f"alltabs-{shell}")
    args = [os.path.join(cwd, "a.txt") + ":2:3", os.path.join(cwd, "b.txt") + ":1:1", os.path.join(cwd, "c.txt") + ":3:2", pathed + ":1:1"]
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.environ["TERM"] = "xterm-256color"
        os.execvp("hx", ["hx", "-c", config_for(shell)] + args)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 200, 0, 0))
    drain(fd, 1.0)
    settle(fd)
    send_escapes(fd)
    first = capture_state(fd, tag + "-first.txt")
    focused_first = bool(first) and first["kind"] == "file" and os.path.basename(first["target"]["filePath"]) == "a.txt" and (first["target"]["line"], first["target"]["col"]) == (2, 3)
    anchor, probed = open_sentinel(fd, tag + "-probe")
    close_sentinel(fd, anchor)
    unsaved_b, pathed_text, scratch_text = "b unsaved\n", "pathed text\nno newline", "untitled one\n"
    open_b, open_pathed, new = bridge([{"op": "open", "path": os.path.join(cwd, "b.txt")}, {"op": "open", "path": pathed}, {"op": "new"}])
    injected = []
    for command, text, ends in ((open_b, unsaved_b, True), (open_pathed, pathed_text, True), (new, scratch_text, True)):
        os.write(fd, command.encode())
        drain(fd, 0.08)
        verified, attempts = inject_text(fd, f"{tag}-inj{len(injected)}", text, ends)
        injected.append(verified and attempts == 1)
    back = bridge([{"op": "open", "path": os.path.join(cwd, "a.txt"), "line": 2, "col": 3}])[0]
    os.write(fd, back.encode())
    refocused = capture_state(fd, tag + "-back.txt")
    refocused_ok = bool(refocused) and refocused["kind"] == "file" and os.path.basename(refocused["target"]["filePath"]) == "a.txt"
    anchor, _probed = open_sentinel(fd, tag)
    os.write(fd, b":bn\r")
    seen, complete = [], False
    for index in range(12):
        state = capture_state(fd, f"{tag}-state{index}.txt")
        if state is None:
            break
        if state["kind"] == "file" and os.path.realpath(state["target"]["filePath"]) == os.path.realpath(anchor):
            complete = True
            break
        if not capture_buffer(fd, f"{tag}-buf{index}.txt"):
            break
        name = os.path.basename(state["target"]["filePath"]) if state["kind"] == "file" else "[scratch]"
        seen.append((name, read_bytes(f"{tag}-buf{index}.txt")))
        os.write(fd, b":bn\r")
    os.write(fd, b":qa!\r")
    drain(fd, 1.5)
    exited = finish(pid, fd)
    os.remove(anchor)
    want = [
        ("a.txt", files["a.txt"]),
        ("b.txt", unsaved_b.encode()),
        ("c.txt", files["c.txt"]),
        ("fresh.txt", pathed_text.encode()),
        ("[scratch]", scratch_text.encode()),
    ]
    untouched = all(read_bytes(os.path.join(cwd, name)) == data for name, data in files.items()) and not os.path.exists(pathed)
    ok = focused_first and probed and all(injected) and refocused_ok and complete and seen == want and untouched and exited and not decoys(cwd)
    return (
        f"all-tabs entry {shell:5} focused_first={focused_first} injected={injected} refocused={refocused_ok} "
        f"order={[name for name, _ in seen]} texts_exact={seen == want} disk_untouched={untouched} hx_exited={exited}",
        ok,
    )


def check_abandoned_walk():
    """A hand-over that is given up closes its sentinel again, leaving the buffer list as it was."""
    cwd = os.path.join(ROOT, "abandon")
    os.makedirs(cwd)
    for name in ("a.txt", "b.txt"):
        write_bytes(os.path.join(cwd, name), b"text\n")
    tag = os.path.join(ROOT, "abandon")
    opens = bridge(
        [
            {"op": "open", "path": os.path.join(cwd, "b.txt")},
            {"op": "open", "path": os.path.join(cwd, "a.txt"), "line": 1, "col": 3},
        ]
    )
    pid, fd = spawn(cwd, config_for("sh"), os.path.join(cwd, "a.txt"))
    send_escapes(fd)
    os.write(fd, opens[0].encode())
    settle(fd, quiet=0.25)
    first, _probed = open_sentinel(fd, tag + "-1")
    os.write(fd, b":bn\r")
    settle(fd, quiet=0.25)
    # Give up: same bytes as abandonCarryingExit() in src/helixController.ts.
    send_escapes(fd)
    close_sentinel(fd, first)
    drain(fd, 0.08)
    os.write(fd, opens[1].encode())
    back = capture_state(fd, tag + "-back.txt")
    second, _probed = open_sentinel(fd, tag + "-2")
    os.write(fd, b":bn\r")
    seen = []
    for index in range(6):
        state = capture_state(fd, f"{tag}-state{index}.txt")
        if state is None or os.path.basename(state["target"]["filePath"]) == os.path.basename(second):
            break
        seen.append(os.path.basename(state["target"]["filePath"]))
        os.write(fd, b":bn\r")
    os.write(fd, b":qa!\r")
    drain(fd, 1.0)
    finish(pid, fd)
    returned = bool(back) and back["kind"] == "file" and os.path.basename(back["target"]["filePath"]) == "a.txt" and back["target"]["col"] == 3
    ok = seen == ["a.txt", "b.txt"] and returned
    return f"abandoned walk: sentinel closed, buffers left={seen}, back_on_focused_buffer={returned}", ok


def walk_states(fd, tag, capture=False):
    """Sentinel walk as walkBuffers() in src/helixController.ts. Returns (anchor, complete, [(state, bytes|None)])."""
    anchor, probed = open_sentinel(fd, tag)
    if not probed:
        return anchor, False, []
    os.write(fd, b":bn\r")
    seen = []
    for index in range(20):
        state = capture_state(fd, f"{tag}-state{index}.txt")
        if state is None:
            return anchor, False, seen
        if state["kind"] == "file" and os.path.basename(state["target"]["filePath"]) == os.path.basename(anchor):
            return anchor, True, seen
        data = None
        if capture:
            if not capture_buffer(fd, f"{tag}-buf{index}.txt"):
                return anchor, False, seen
            data = read_bytes(f"{tag}-buf{index}.txt")
        seen.append((state, data))
        os.write(fd, b":bn\r")
    return anchor, False, seen


def check_close_clean(shell):
    """Exit that tells clean buffers from modified ones with :buffer-close-all, then gives up and reopens."""
    cwd = os.path.join(ROOT, f"closeclean-{shell}")
    os.makedirs(cwd)
    files = {name: f"{name} line1\nline2\nline3\n".encode() for name in ("a.txt", "b.txt", "c.txt", "d.txt")}
    files["big.log"] = b"x" * 79 + b"\n"
    files["big.log"] *= 64 * 1024  # 5 MB: large enough that reading it would show, small enough for the gate
    for name, data in files.items():
        write_bytes(os.path.join(cwd, name), data)
    os.chmod(os.path.join(cwd, "a.txt"), 0o640)
    before = {name: os.stat(os.path.join(cwd, name)) for name in files}
    tag = os.path.join(ROOT, f"closeclean-{shell}")
    opens = lambda name, line=1, col=1: bridge([{"op": "open", "path": os.path.join(cwd, name), "line": line, "col": col}])[0]
    pid, fd = spawn(cwd, config_for(shell), os.path.join(cwd, "a.txt"))
    for data in [opens("big.log", 3, 7), opens("b.txt"), "iMOD ", "\x1b", ":new\r", "iscratch", "\x1b", opens("c.txt", 2, 3), ":vsplit d.txt\r"]:
        os.write(fd, data.encode())
        settle(fd, quiet=0.25)
    send_escapes(fd)
    first, listed_ok, listed = walk_states(fd, tag + "-1")
    os.write(fd, bridge([{"op": "closeClean"}])[0].encode())
    os.remove(first)
    second, remaining_ok, remaining = walk_states(fd, tag + "-2", capture=True)
    name = lambda state: os.path.basename(state["target"]["filePath"]) if state["kind"] == "file" else "[scratch]"
    listed_names = [name(state) for state, _ in listed]
    remaining_seen = [(name(state), data) for state, data in remaining]
    # Give up after the close: same bytes as abandonCarryingExit() in src/helixController.ts.
    send_escapes(fd)
    close_sentinel(fd, second)
    for state, _ in listed:
        if state["kind"] == "file":
            t = state["target"]
            os.write(fd, bridge([{"op": "open", "path": t["filePath"], "line": t["line"], "col": t["col"]}])[0].encode())
    settle(fd, quiet=0.3)
    third, back_ok, back = walk_states(fd, tag + "-3", capture=True)
    os.write(fd, b":qa!\r")
    drain(fd, 1.0)
    exited = finish(pid, fd)
    os.remove(third)
    want_listed = ["a.txt", "big.log", "b.txt", "[scratch]", "c.txt", "d.txt"]
    want_remaining = [("b.txt", b"MOD " + files["b.txt"]), ("[scratch]", b"scratch\n")]
    cursor = lambda state: (state["target"]["line"], state["target"]["col"]) if state["kind"] == "file" else None
    listed_cursors = {name(s): cursor(s) for s, _ in listed if s["kind"] == "file"}
    back_cursors = {name(s): cursor(s) for s, _ in back if s["kind"] == "file"}
    reopened = sorted(back_cursors) == sorted(listed_cursors) and back_cursors == listed_cursors
    # The modified buffers are still there, unchanged, after the reopen.
    back_texts = {name(s): data for s, data in back}
    kept = back_texts.get("b.txt") == b"MOD " + files["b.txt"] and back_texts.get("[scratch]") == b"scratch\n"
    untouched = all(
        read_bytes(os.path.join(cwd, n)) == data
        and os.stat(os.path.join(cwd, n)).st_mtime_ns == before[n].st_mtime_ns
        and os.stat(os.path.join(cwd, n)).st_mode == before[n].st_mode
        for n, data in files.items()
    )
    ok = listed_ok and remaining_ok and back_ok and listed_names == want_listed and remaining_seen == want_remaining and reopened and kept and untouched and exited
    return (
        f"close clean {shell:5} listed={listed_names} remaining={[n for n, _ in remaining_seen]} texts_exact={remaining_seen == want_remaining} "
        f"reopened_at_cursor={reopened} modified_kept={kept} disk_untouched={untouched} hx_exited={exited}",
        ok,
    )


def check_select_all_probe():
    """With `%` remapped a capture is only a fragment; the sentinel probe must notice and leave no trace."""
    lines, ok = [], True
    remaps = {"default": None, "no_op": '"%" = "no_op"', "extend_line": '"%" = "extend_line_below"'}
    for label, remap in remaps.items():
        config = os.path.join(ROOT, f"cfg-probe-{label}.toml")
        open(config, "w").write('[editor]\nshell = ["sh", "-c"]\n' + (f"[keys.normal]\n{remap}\n" if remap else ""))
        cwd = os.path.join(ROOT, f"probe-{label}")
        os.makedirs(cwd)
        target = os.path.join(cwd, "file.txt")
        write_bytes(target, b"one\ntwo\nthree\n")
        tag = os.path.join(ROOT, f"probe-{label}")
        pid, fd = spawn(cwd, config, target)
        send_escapes(fd)
        sentinel, verified = open_sentinel(fd, tag)
        close_sentinel(fd, sentinel)
        state = capture_state(fd, tag + "-state.txt")
        os.write(fd, b":q!\r")
        drain(fd, 0.5)
        finish(pid, fd)
        back = bool(state) and state["kind"] == "file" and os.path.basename(state["target"]["filePath"]) == "file.txt"
        ok = ok and bool(verified) == (remap is None) and back and read_bytes(target) == b"one\ntwo\nthree\n"
        lines.append(f"{label}: trusted={bool(verified)} back_on_file={back}")
    return "select-all probe: " + "; ".join(lines), ok


def check_fresh_scratch():
    cwd = os.path.join(ROOT, "scratch")
    os.makedirs(cwd)
    out = os.path.join(ROOT, "scratch-out.txt")
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.environ["TERM"] = "xterm-256color"
        os.execvp("hx", ["hx", "-c", config_for("sh")])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 200, 0, 0))
    drain(fd, 1.0)
    settle(fd)
    send_escapes(fd)
    got = capture_buffer(fd, out)
    os.write(fd, b":q!\r")
    drain(fd, 0.5)
    finish(pid, fd)
    text = read_bytes(out) if got else None
    empty = text is not None and bridge([{"op": "emptyScratch", "text": text.decode()}])[0]
    return f"fresh scratch buffer holds {text!r}; counted as empty={empty}", bool(empty)


def check_home_names():
    """hx shortens a path under home to ~/...; the parser must lead back to the same file.

    Every other fixture lives outside the real home, so only a substituted HOME shows this.
    """
    base = os.path.realpath(os.path.join(ROOT, "homes"))
    home = os.path.join(base, "home")
    cwd = os.path.join(home, "proj")
    twin = os.path.join(base, "twin-home")
    files = {
        "under home": (home, os.path.join(home, "Downloads", "x.csv"), []),
        "directly in home": (home, os.path.join(home, "top.csv"), []),
        "literal ~ directory": (home, os.path.join(cwd, "~", "only-here", "x.csv"), []),
        "under the working directory": (home, os.path.join(cwd, "sub", "x.csv"), []),
        "outside home": (home, os.path.join(base, "elsewhere", "x.csv"), []),
        # Both readings exist: only a path the extension handed over may settle it.
        "both exist, home one known": (twin, os.path.join(twin, "dup", "x.csv"), "self"),
        "both exist, literal one known": (twin, os.path.join(cwd, "~", "dup", "x.csv"), "self"),
        "both exist, none known": (twin, os.path.join(twin, "dup", "x.csv"), None),
    }
    for _home, target, _known in files.values():
        os.makedirs(os.path.dirname(target), exist_ok=True)
        open(target, "w").write("a,b\n1,2\n")
    real_home = os.environ.get("HOME")
    wrong = []
    try:
        for idx, (label, (fake_home, target, known)) in enumerate(files.items()):
            state = os.path.join(base, f"state-{idx}")
            os.environ["HOME"] = fake_home
            pid, fd = spawn(cwd, config_for("sh"), target)
            send_escapes(fd)
            os.write(fd, bridge([{"op": "state", "path": state}])[0].encode())
            wait_file(fd, state, 3.0, state_done)
            finish(pid, fd)
            content = open(state).read() if os.path.exists(state) else ""
            request = {"op": "bufstate", "content": content, "home": fake_home, "known": [target] if known == "self" else []}
            parsed = bridge([request])[0]
            got = parsed["target"]["filePath"] if parsed and parsed.get("kind") == "file" else None
            expected = None if known is None else target
            if got != expected:
                name = content.split("\n")[5] if content.count("\n") > 5 else content
                wrong.append(f"{label}: name {name!r} -> {got!r}, wanted {expected!r}")
    finally:
        if real_home is None:
            os.environ.pop("HOME", None)
        else:
            os.environ["HOME"] = real_home
    return f"buffer names under home lead back to the file ({len(files)} cases) {wrong}", not wrong


def main():
    if not shutil.which("hx"):
        print("hx not found in PATH")
        return 2
    shells = [s for s in SHELLS if shutil.which(s)]
    for shell in shells:
        open(config_for(shell), "w").write(f"[editor]\nshell = {SHELLS[shell]}\n")
    state_jobs = [(i, n, s) for s in shells for i, n in enumerate(NAMES)]
    open_jobs = list(enumerate(NAMES))
    inject_jobs = [(s, d) for s in shells for d in DISKS]
    with Pool(4) as pool:
        results = pool.map(case_state, state_jobs) + pool.map(case_open, open_jobs) + pool.map(case_inject, inject_jobs)
    results += [check_canary(), check_exit_sequence(), check_home_end()]
    results += [check_inject_failure(), check_raw_mode_inject(), check_fresh_scratch(), check_abandoned_walk()]
    results += [check_select_all_probe(), check_home_names()]
    results += [check_exit_walk(s) for s in shells if s in NAME_CAPABLE]
    results += [check_all_tabs_entry(s) for s in shells if s in NAME_CAPABLE]
    results += [check_close_clean(s) for s in shells if s in NAME_CAPABLE]
    failures = 0
    for line, ok in results:
        print(("ok   " if ok else "FAIL ") + line)
        failures += 0 if ok else 1
    print(f"\nshells: {shells}; checks: {len(results)}; failures: {failures}")
    shutil.rmtree(ROOT, ignore_errors=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
