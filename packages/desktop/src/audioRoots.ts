// Mixer root selection (Windows screen share). Pure: fed a process snapshot,
// returns the process-tree roots to capture with applicationLoopback:<pid>.
//
// A loopback capture covers a process AND all its descendants, never its
// ancestors, and Chromium has no "this pid only" mode. So the roots must be
// a set of disjoint trees: capturing both a parent and its child would mix
// the child twice and make muting the child impossible.
//
// Candidates are processes that either have a real window, or own a WASAPI
// audio session (what the Windows Volume Mixer lists). Windowless audio
// owners matter: field-hit, League of Legends voice chat plays from
// RiotClientServices.exe — a tray process with no window that is the PARENT
// of the game's tree, so the windowed-only roots never covered it.
//
// The catch: launchers like steam.exe also own (usually idle) sessions and
// are the parent of every game they start. Making them roots would fold each
// game into one "steam" channel and lose its per-app mute. So a windowless
// audio owner that sits ABOVE other candidates only becomes a root ("folds")
// while its session is steadily streaming (FoldTracker: voice chat holds its
// stream open for the whole call; a launcher's notification ping does not),
// and never when the owner itself or anything under it is muted: one
// capture can't be half muted.

export interface AudioRoot {
  pid: number;
  name: string; // normalized: lowercase, no extension
}

export interface ProcRow {
  pid: number;
  ppid: number;
  /** Creation time (any monotonic unit); 0 = unknown. */
  created: number;
  name: string; // normalized
}

/** IAudioSessionControl::GetState values. */
export const SESSION_INACTIVE = 0;
export const SESSION_ACTIVE = 1;

/** Shell/system window hosts: never audio roots, and never counted as a
 * windowed ancestor. explorer is the ancestor of most desktop apps — letting
 * it count folded every app into one "explorer" tree capture whenever a File
 * Explorer window was open (field-hit: League of Legends, three levels deep,
 * went silent while Spotify, a direct explorer child, kept mixing). */
export const SHELL_HOSTS = new Set([
  "explorer",
  "svchost",
  "applicationframehost",
  "sihost",
  "taskhostw",
  "dwm",
]);

export function computeAudioRoots(input: {
  procs: ProcRow[];
  /** PIDs with a real top-level window (MainWindowHandle != 0). */
  windowed: Set<number>;
  /** PIDs owning a (non-expired) audio session on any render endpoint. */
  audible: Set<number>;
  /** Windowless audio owners steadily streaming (FoldTracker.update). */
  foldable: Set<number>;
  /** Normalized app names the user muted in the stream. */
  excluded: Set<string>;
  /** Our own main process: its whole tree is never captured. */
  selfPid: number;
  selfName?: string;
}): AudioRoot[] {
  const { procs, windowed, audible, foldable, excluded, selfPid } = input;
  const selfName = input.selfName ?? "easyscreenshare";
  const byPid = new Map(procs.map((p) => [p.pid, p]));

  /** Ancestors nearest-first. Windows reuses PIDs, so a ParentProcessId may
   * name a newer, unrelated process: the walk stops at a "parent" created
   * after its child (and is cycle-safe for the same reason). */
  const ancestors = (pid: number): ProcRow[] => {
    const out: ProcRow[] = [];
    const seen = new Set<number>([pid]);
    let node = byPid.get(pid);
    while (node) {
      const parent = byPid.get(node.ppid);
      if (!parent || seen.has(parent.pid)) break;
      if (parent.created && node.created && parent.created > node.created) break;
      seen.add(parent.pid);
      out.push(parent);
      node = parent;
    }
    return out;
  };
  const chains = new Map(procs.map((p) => [p.pid, ancestors(p.pid)]));
  const isUnder = (p: ProcRow, owner: number) =>
    chains.get(p.pid)!.some((a) => a.pid === owner);

  const isSelf = (p: ProcRow) =>
    p.pid === selfPid || p.name === selfName || isUnder(p, selfPid);

  const eligible = (p: ProcRow) => !SHELL_HOSTS.has(p.name) && !isSelf(p);

  // Base candidates: anything that shows a window or owns an audio session.
  const base = procs.filter((p) => (windowed.has(p.pid) || audible.has(p.pid)) && eligible(p));

  const candidates = new Set<number>();
  for (const p of base) {
    const above = !windowed.has(p.pid) && base.some((d) => d !== p && isUnder(d, p.pid));
    if (above) {
      // Windowless audio owner above other apps: fold only while steadily
      // streaming, and only if nothing in the tree (owner included, even
      // processes not yet showing a window or session) is muted.
      if (!foldable.has(p.pid) || excluded.has(p.name)) continue;
      if (procs.some((d) => excluded.has(d.name) && isUnder(d, p.pid))) continue;
    }
    candidates.add(p.pid);
  }

  const roots: AudioRoot[] = [];
  for (const pid of candidates) {
    const p = byPid.get(pid)!;
    if (chains.get(pid)!.some((a) => candidates.has(a.pid))) continue;
    roots.push({ pid: p.pid, name: p.name });
  }
  return roots;
}

/** Debounces folding per share: an owner becomes foldable after ACTIVE in
 * FOLD_AFTER consecutive snapshots and stops after UNFOLD_AFTER consecutive
 * non-active ones, so a launcher's one-off ping can't flap captures. The
 * first snapshot of a share is trusted as-is (no history to debounce). */
export class FoldTracker {
  static readonly FOLD_AFTER = 2;
  static readonly UNFOLD_AFTER = 3;
  private streak = new Map<number, { active: number; idle: number }>();
  private stable = new Set<number>();
  private seeded = false;

  /** sessions: pid → best state across endpoints. Returns the foldable set. */
  update(sessions: Map<number, number>): Set<number> {
    const activeNow = new Set(
      [...sessions].filter(([, st]) => st === SESSION_ACTIVE).map(([pid]) => pid),
    );
    if (!this.seeded) {
      this.seeded = true;
      for (const pid of activeNow) {
        this.stable.add(pid);
        this.streak.set(pid, { active: FoldTracker.FOLD_AFTER, idle: 0 });
      }
      return new Set(this.stable);
    }
    for (const pid of new Set([...this.streak.keys(), ...activeNow])) {
      const s = this.streak.get(pid) ?? { active: 0, idle: 0 };
      if (activeNow.has(pid)) {
        s.active++;
        s.idle = 0;
        if (s.active >= FoldTracker.FOLD_AFTER) this.stable.add(pid);
      } else {
        s.idle++;
        s.active = 0;
        if (s.idle >= FoldTracker.UNFOLD_AFTER) this.stable.delete(pid);
      }
      if (!this.stable.has(pid) && s.active === 0) this.streak.delete(pid);
      else this.streak.set(pid, s);
    }
    return new Set(this.stable);
  }
}
