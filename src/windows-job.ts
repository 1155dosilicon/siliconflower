import { createRequire } from "node:module";

/**
 * Windows has no process groups: a Job Object plays their part. Whatever a process of the job
 * starts is in the job too, even after its parent is gone, so the whole tree can be counted and
 * ended. Bun has a job of its own around these, which ends with it: nothing outlives siliconflower,
 * even if it is killed. Without Bun (the source on Node) there is no FFI, and `shell.ts` uses taskkill.
 */
interface Kernel32 {
  CreateJobObjectW(attributes: null, name: null): number | null;
  OpenProcess(access: number, inherit: number, pid: number): number | null;
  AssignProcessToJobObject(job: number, process: number): number;
  TerminateJobObject(job: number, exitCode: number): number;
  QueryInformationJobObject(job: number, kind: number, info: Uint8Array, size: number, returned: null): number;
  CloseHandle(handle: number): number;
}

const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;
const BASIC_ACCOUNTING = 1;
const BASIC_ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;

let kernel: Kernel32 | null | undefined;
/** Jobs that may still have a process, by the PID that started each one. */
const jobs = new Map<number, number>();

function kernel32(): Kernel32 | null {
  if (kernel !== undefined) return kernel;
  kernel = null;
  if (process.platform !== "win32" || !process.versions.bun) return kernel;
  try {
    const { dlopen } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi");
    kernel = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
      TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
      QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    }).symbols as unknown as Kernel32;
  } catch {
    /* taskkill it is */
  }
  return kernel;
}

/** Puts a process that has just started in a job of its own. */
export function adoptProcess(pid: number): void {
  const k = kernel32();
  if (!k) return;
  release(pid); // the number of a process that ended may come back
  // At the `exit` event the job still counts the process: the ones left from before go now.
  for (const old of [...jobs.keys()]) jobAlive(old);
  const job = k.CreateJobObjectW(null, null);
  if (!job) return;
  const handle = k.OpenProcess(PROCESS_TERMINATE_AND_SET_QUOTA, 0, pid);
  const adopted = handle ? k.AssignProcessToJobObject(job, handle) : 0;
  if (handle) k.CloseHandle(handle);
  if (adopted) jobs.set(pid, job);
  else k.CloseHandle(job);
}

function release(pid: number): void {
  const job = jobs.get(pid);
  if (job === undefined) return;
  jobs.delete(pid);
  kernel32()?.CloseHandle(job);
}

/** Whether something of the job still runs; undefined when `pid` has no job. An empty job is dropped. */
export function jobAlive(pid: number): boolean | undefined {
  const job = jobs.get(pid);
  if (job === undefined) return undefined;
  const info = new Uint8Array(BASIC_ACCOUNTING_SIZE);
  const read = kernel32()!.QueryInformationJobObject(job, BASIC_ACCOUNTING, info, info.length, null);
  if (read && new DataView(info.buffer).getUint32(ACTIVE_PROCESSES_OFFSET, true) > 0) return true;
  release(pid);
  return false;
}

/** Ends every process of the job at once. False when `pid` has no job. */
export function terminateJob(pid: number): boolean {
  const job = jobs.get(pid);
  return job !== undefined && kernel32()!.TerminateJobObject(job, 1) !== 0;
}
