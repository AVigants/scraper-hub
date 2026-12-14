import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

export type Proc = { pid: number; ppid: number; cmd: string };

// Every process on the machine (Linux /proc). Parent PIDs come from /proc/<pid>/stat, after the "(comm)" field.
export function allProcs(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      out.push({ pid: Number(name), ppid, cmd: readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() });
    } catch {} // exited while we looked
  }
  return out;
}

export function descendants(pid: number, procs = allProcs()): Proc[] {
  const kids = procs.filter((p) => p.ppid === pid);
  return kids.concat(...kids.map((k) => descendants(k.pid, procs)));
}

// Chromium main processes (no --type=) and Xvfb servers directly under a worker.
export const browsersOf = (workerPid: number) => descendants(workerPid).filter((p) => /chrom/.test(p.cmd.split(' ')[0]) && !p.cmd.includes('--type='));
export const xvfbsOf = (workerPid: number) => descendants(workerPid).filter((p) => /Xvfb/.test(p.cmd.split(' ')[0]));

// A zombie (killed, not yet reaped by its parent) counts as gone, and so does a process whose command line is empty: its address
// space is already released, it is only finishing its exit (seen under load: still listed, not Z, long after the SIGKILL).
export const alive = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z' && readFileSync(`/proc/${pid}/cmdline`, 'utf8') !== '';
  } catch {
    return false;
  }
};

// The X display a process (Xvfb) listens on: its socket fd's inode, looked up in /proc/net/unix as /tmp/.X11-unix/X<n>.
export function displayOf(xvfbPid: number): string | null {
  const inodes = new Set(readdirSync(`/proc/${xvfbPid}/fd`).flatMap((fd) => (/^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${xvfbPid}/fd/${fd}`)) ?? []).slice(1)));
  for (const line of readFileSync('/proc/net/unix', 'utf8').split('\n')) {
    const f = line.trim().split(/\s+/);
    const m = /^\/tmp\/\.X11-unix\/X(\d+)$/.exec(f[7] ?? '');
    if (m && inodes.has(f[6])) return ':' + m[1];
  }
  return null;
}

export async function until(cond: () => boolean, ms = 30_000, step = 50) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, step));
  }
}

// A process with a DRM node (/dev/dri/*) open: Chromium's GPU path, which stalls this host's nouveau driver.
export const holdsDri = (pid: number) => {
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith('/dev/dri/'));
  } catch {
    return false; // exited, or not ours to read
  }
};
