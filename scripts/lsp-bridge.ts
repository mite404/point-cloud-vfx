// Serves TypeScript and Python language servers to Amp's Files pane over one private Unix socket.
// Each connection starts one server per language and routes each request by the file it names.
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Subprocess } from "bun";

type Lang = "ts" | "py";
type Id = string | number;
type Rpc = {
  id?: Id;
  method?: string;
  params?: { textDocument?: { uri: string } } & Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
type Proc = Subprocess<"pipe", "pipe", "inherit">;
type Session = {
  write: (text: string) => void;
  procs: Record<Lang, Proc>;
  serverRequests: Map<string, { lang: Lang; id: Id }>; // rewritten id → original owner
  dropFromPy: Set<Id>; // python answers to requests both servers got, so the client sees one
  parseClient: (chunk: Uint8Array) => void;
};

const LANGS: Lang[] = ["ts", "py"];
const BROADCAST = new Set(["initialize", "initialized", "shutdown", "exit", "$/cancelRequest"]);

// Data: repo path → socket Amp connects to, named by the first 32 hex chars of sha256(path)
const root = realpathSync(process.cwd()); // → "/home/user/workspace/repo"
const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
const hash = createHash("sha256").update(root).digest("hex").slice(0, 32);
const sockPath = join(cacheHome, "amp", "lsp", `${hash}.sock`); // → socket path

const commands: Record<Lang, string[]> = {
  ts: [join(root, "node_modules/.bin/tsc"), "--lsp", "-stdio"],
  py: [join(root, ".venv/bin/ty"), "server"],
};

// Data: JSON-RPC message → Content-Length framed text
const frame = (msg: object) => {
  const body = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

// Data: buffered bytes → first complete message and the bytes after it, or null
function takeFrame(buf: Buffer<ArrayBufferLike>): { msg: Rpc; rest: Buffer } | null {
  const head = buf.indexOf("\r\n\r\n");
  if (head < 0) return null;
  const len = Number(/Content-Length: *(\d+)/i.exec(buf.subarray(0, head).toString())?.[1]);
  const end = head + 4 + len;
  if (buf.length < end) return null;
  const msg = JSON.parse(buf.subarray(head + 4, end).toString()) as Rpc;
  return { msg, rest: buf.subarray(end) };
}

// Data: byte chunks → one onMessage call per complete message
function frameParser(onMessage: (msg: Rpc) => void) {
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  return (chunk: Uint8Array) => {
    buf = Buffer.concat([buf, chunk]);
    for (let next = takeFrame(buf); next; next = takeFrame(buf)) {
      onMessage(next.msg);
      buf = next.rest;
    }
  };
}

// Data: request or notification → the language that owns its file, or null if none names one
const langOf = (msg: Rpc): Lang | null => {
  const uri = msg.params?.textDocument?.uri;
  if (uri === undefined) return null;
  return /\.pyi?$/.test(uri) ? "py" : "ts";
};

const isRequest = (msg: Rpc): msg is Rpc & { id: Id; method: string } =>
  msg.id !== undefined && msg.method !== undefined;

// Data: a reply the client must not see → true once, then forgotten
const dropped = (s: Session, msg: Rpc) => msg.id !== undefined && s.dropFromPy.delete(msg.id);

const toProc = (s: Session, lang: Lang, msg: Rpc) => {
  void s.procs[lang].stdin.write(frame(msg));
  void s.procs[lang].stdin.flush();
};

// Amp's answer to a server request → back to the server that asked
function answer(s: Session, msg: Rpc) {
  const key = String(msg.id);
  const owner = s.serverRequests.get(key);
  if (!owner) return;
  s.serverRequests.delete(key);
  toProc(s, owner.lang, { ...msg, id: owner.id });
}

// Session-wide messages, such as initialize, go to both servers
function broadcast(s: Session, msg: Rpc) {
  if (msg.id !== undefined) s.dropFromPy.add(msg.id);
  for (const lang of LANGS) toProc(s, lang, msg);
}

// Amp's message → the server(s) that should see it
function fromClient(s: Session, msg: Rpc) {
  if (msg.method === undefined) return answer(s, msg);
  if (BROADCAST.has(msg.method)) return broadcast(s, msg);
  toProc(s, langOf(msg) ?? "ts", msg);
}

// Server request: rename its id so Amp's reply finds the server that asked
function askClient(s: Session, lang: Lang, msg: Rpc & { id: Id; method: string }) {
  const key = `${lang}:${msg.id}`;
  s.serverRequests.set(key, { lang, id: msg.id });
  s.write(frame({ ...msg, id: key }));
}

// Server's message → Amp
function fromServer(s: Session, lang: Lang, msg: Rpc) {
  if (isRequest(msg)) return askClient(s, lang, msg);
  if (lang === "py" && dropped(s, msg)) return;
  s.write(frame(msg));
}

// Server stdout → parsed messages
async function pump(out: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void) {
  for await (const chunk of out) onChunk(chunk);
}

// Data: server command → child process rooted at this repo, with its stderr in the service log
function spawn(cmd: string[]): Proc {
  return Bun.spawn(cmd, { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
}

mkdirSync(dirname(sockPath), { recursive: true });
rmSync(sockPath, { force: true }); // drop a socket left by a previous run

Bun.listen<Session>({
  unix: sockPath,
  socket: {
    open(socket) {
      const procs = {
        ts: spawn(commands.ts),
        py: spawn(commands.py),
      };
      const session: Session = {
        write: (text) => socket.write(text),
        procs,
        serverRequests: new Map(),
        dropFromPy: new Set(),
        parseClient: frameParser((msg) => fromClient(session, msg)),
      };
      socket.data = session;
      for (const lang of LANGS) {
        void pump(procs[lang].stdout, frameParser((msg) => fromServer(session, lang, msg)));
        // Either server exiting ends the session, so Amp reconnects to a fresh one
        void procs[lang].exited.then(() => socket.end());
      }
    },
    data(socket, bytes) {
      socket.data.parseClient(bytes);
    },
    close(socket) {
      for (const proc of Object.values(socket.data.procs)) proc.kill();
    },
  },
});

console.log(`LSP bridge listening on ${sockPath}`);
