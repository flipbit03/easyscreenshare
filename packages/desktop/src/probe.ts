// Client for ess-probe.exe (native/probe, Rust), the Windows process probe
// behind the per-app audio mixer. The app starts it once per share and sends
// one request per stdin line, getting one JSON line back:
//   snap              → ProbeSnapshot
//   window "<title>"  → {Id,ProcessName} for the main window with exactly
//                       that title (JSON string), or null
// The probe runs at below-normal priority and exits on stdin EOF. Here it is
// stopped after a quiet spell, so it only lives while a share is polling.
// Pure Node: no Electron imports.
import { type ChildProcess, spawn } from "node:child_process";

export interface ProbeSnapshot {
  procs: { ProcessId: number; ParentProcessId: number; Created: number; Name: string }[];
  windowed: number[];
  audible: string[];
}

interface Job {
  line: string;
  resolve: (json: unknown) => void;
}

export class ProcessProbe {
  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private queue: Job[] = [];
  private current: Job | null = null;
  private jobTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly opts: { exe: string; timeoutMs?: number; idleMs?: number };

  constructor(opts: { exe: string; timeoutMs?: number; idleMs?: number }) {
    this.opts = opts;
  }

  /** Processes, windowed PIDs and audio sessions; null if the probe failed. */
  async snapshot(): Promise<ProbeSnapshot | null> {
    const r = (await this.request("snap")) as ProbeSnapshot | null;
    return r && Array.isArray(r.procs) && r.procs.length ? r : null;
  }

  /** Owning process of the window whose main-window title matches exactly. */
  async windowByTitle(title: string): Promise<{ pid: number; exe: string } | null> {
    // JSON.stringify escapes newlines: the request stays one line.
    const r = (await this.request(`window ${JSON.stringify(title)}`)) as {
      Id?: number;
      ProcessName?: string;
    } | null;
    return r?.Id ? { pid: Number(r.Id), exe: String(r.ProcessName ?? "") } : null;
  }

  dispose() {
    this.clearIdle();
    const c = this.child;
    this.child = null;
    if (c) {
      c.stdin?.end();
      c.kill();
    }
  }

  /** Serialized: one probe, one request at a time. */
  private request(line: string): Promise<unknown> {
    return new Promise((resolve) => {
      this.queue.push({ line, resolve });
      this.pump();
    });
  }

  private spawnChild(): ChildProcess | null {
    let c: ChildProcess;
    try {
      c = spawn(this.opts.exe, [], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return null;
    }
    this.stdoutBuf = "";
    c.stdout?.setEncoding("utf8");
    c.stdout?.on("data", (chunk: string) => this.onData(c, chunk));
    const gone = () => this.onExit(c);
    c.on("exit", gone);
    c.on("error", gone); // e.g. ENOENT: exe missing → every request resolves null
    c.stdin?.on("error", () => {}); // EPIPE after a crash surfaces via exit
    return c;
  }

  private pump() {
    if (this.current || !this.queue.length) return;
    this.clearIdle();
    const job = this.queue.shift()!;
    this.current = job;
    if (!this.child) this.child = this.spawnChild();
    const c = this.child;
    if (!c?.stdin) {
      this.child = null;
      this.finish(null);
      return;
    }
    this.jobTimer = setTimeout(() => {
      if (this.child === c) this.child = null; // wedged: recycle
      c.kill();
      this.finish(null);
    }, this.opts.timeoutMs ?? 5000);
    c.stdin.write(`${job.line}\n`);
  }

  private onData(c: ChildProcess, chunk: string) {
    if (c !== this.child) return;
    this.stdoutBuf += chunk;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, nl).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!this.current) continue;
      let json: unknown = null;
      try {
        json = JSON.parse(line);
      } catch {
        /* malformed → null */
      }
      this.finish(json);
    }
  }

  private onExit(c: ChildProcess) {
    if (c !== this.child) return; // already recycled (timeout / dispose)
    this.child = null;
    if (this.current) this.finish(null);
  }

  private finish(json: unknown) {
    if (this.jobTimer) clearTimeout(this.jobTimer);
    this.jobTimer = null;
    const job = this.current;
    this.current = null;
    job?.resolve(json);
    if (this.queue.length) this.pump();
    else this.armIdle();
  }

  private armIdle() {
    this.clearIdle();
    if (!this.child) return;
    this.idleTimer = setTimeout(() => this.dispose(), this.opts.idleMs ?? 30000);
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
