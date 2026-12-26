import { loadKoffi } from "./koffi-native.js";

/**
 * Windows has no process groups: a Job Object plays their part. Whatever a process of the job
 * starts is in the job too, even after its parent is gone, so the whole tree can be counted and
 * ended. The system closes the job when siliconflower ends, and that ends whatever is in it: nothing
 * outlives siliconflower, even if it is killed. If koffi does not load, `shell.ts` uses taskkill.
 */
interface Kernel32 {
  CreateJobObjectW(attributes: null, name: null): Handle | null;
  SetInformationJobObject(job: Handle, kind: number, info: Uint8Array, size: number): number;
  OpenProcess(access: number, inherit: number, pid: number): Handle | null;
  AssignProcessToJobObject(job: Handle, process: Handle): number;
  TerminateJobObject(job: Handle, exitCode: number): number;
  QueryInformationJobObject(job: Handle, kind: number, info: Uint8Array, size: number, returned: null): number;
  CloseHandle(handle: Handle): number;
}
type Handle = bigint;

const PROTOTYPES: Record<keyof Kernel32, string> = {
  CreateJobObjectW: "void* __stdcall CreateJobObjectW(void*, void*)",
  SetInformationJobObject: "int __stdcall SetInformationJobObject(void*, int, uint8_t*, uint32_t)",
  OpenProcess: "void* __stdcall OpenProcess(uint32_t, int, uint32_t)",
  AssignProcessToJobObject: "int __stdcall AssignProcessToJobObject(void*, void*)",
  TerminateJobObject: "int __stdcall TerminateJobObject(void*, uint32_t)",
  QueryInformationJobObject: "int __stdcall QueryInformationJobObject(void*, int, _Out_ uint8_t*, uint32_t, void*)",
  CloseHandle: "int __stdcall CloseHandle(void*)",
};

const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;
const BASIC_ACCOUNTING = 1;
const BASIC_ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
/** JOBOBJECT_EXTENDED_LIMIT_INFORMATION with only KILL_ON_JOB_CLOSE. */
const EXTENDED_LIMITS = 9;
const KILL_ON_CLOSE = new Uint8Array(144);
new DataView(KILL_ON_CLOSE.buffer).setUint32(16, 0x2000, true);

let kernel: Kernel32 | null | undefined;
/** Jobs that may still have a process, by the PID that started each one. */
const jobs = new Map<number, Handle>();

function kernel32(): Kernel32 | null {
  if (kernel !== undefined) return kernel;
  kernel = null;
  if (process.platform !== "win32") return kernel;
  try {
    const library = loadKoffi().load("kernel32.dll");
    kernel = Object.fromEntries(Object.entries(PROTOTYPES).map(([name, prototype]) => [name, library.func(prototype)])) as unknown as Kernel32;
  } catch {
    /* taskkill it is */
  }
  return kernel;
}

/** Puts a process that has just started in a job of its own. */
export function adoptProcess(pid: number): void {
  const k = kernel32();
  if (!k) return;
  // At the `exit` event the job still counts the process: the ones left from before go now.
  for (const old of [...jobs.keys()]) jobAlive(old);
  // The number of a process that ended may come back. What it left running goes on: its job stays open.
  jobs.delete(pid);
  const job = k.CreateJobObjectW(null, null);
  if (!job) return;
  k.SetInformationJobObject(job, EXTENDED_LIMITS, KILL_ON_CLOSE, KILL_ON_CLOSE.length);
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
