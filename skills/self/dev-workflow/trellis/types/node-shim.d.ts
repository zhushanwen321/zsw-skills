// 骨架期 Node 内置模块的最小类型声明（仓库未装 @types/node，见 D125）。
// 为什么手写而不是加依赖：技能包自包含，本仓只有 typescript 一个 devDependency；
// 需要新 API 时按需补声明，不引入隐式 any。

declare var process: {
  argv: string[];
  env: Record<string, string | undefined>;
  platform: string;
  cwd(): string;
  chdir(directory: string): void;
  exit(code?: number): never;
  exitCode: number | undefined;
  stdout: { write(text: string): boolean };
  stderr: { write(text: string): boolean };
  on(event: string, listener: (payload: unknown) => void): void;
  kill(pid: number, signal?: string | number): void;
};

declare var Buffer: {
  concat(list: Array<{ length: number; toString(encoding?: string): string }>): { toString(encoding?: string): string };
};

interface ImportMeta {
  url: string;
}

declare var console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
};

declare function setTimeout(handler: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;

declare module "node:fs" {
  export function readFileSync(file: string, encoding: "utf8"): string;
  export function writeFileSync(file: string, data: string, encoding?: "utf8"): void;
  export function writeFileSync(fd: number, data: string, encoding?: "utf8"): void;
  export function appendFileSync(file: string, data: string, encoding?: "utf8"): void;
  export function existsSync(file: string): boolean;
  export function mkdirSync(dir: string, options?: { recursive?: boolean }): void;
  export function readdirSync(dir: string): string[];
  export function renameSync(from: string, to: string): void;
  export function openSync(file: string, flags: "wx" | "w"): number;
  export function closeSync(fd: number): void;
  export function rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function realpathSync(target: string): string;
  export function mkdtempSync(prefix: string): string;
  export function statSync(target: string): { isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number };
  export function lstatSync(target: string): { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; size: number };
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(target: string): string;
  export function basename(target: string): string;
  export function relative(from: string, to: string): string;
  export function isAbsolute(target: string): boolean;
  export const sep: string;
}

declare module "node:os" {
  export function tmpdir(): string;
  export function homedir(): string;
  export function cpus(): Array<{ model: string }>;
}

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string): { digest(encoding: "hex"): string };
  };
}

declare module "node:child_process" {
  export interface ChildProcess {
    pid: number;
    stdin: { end(): void; write(text: string): boolean };
    stdio: Array<{
      on(event: string, listener: (chunk: { length: number; toString(encoding?: string): string }) => void): void;
      destroy(): void;
    } | null>;
    on(event: "close" | "exit", listener: (code: number | null) => void): void;
    on(event: "error", listener: (err: Error) => void): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    unref(): void;
  }
  export function spawn(
    command: string,
    args: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      detached?: boolean;
      stdio?: Array<"pipe" | "ignore">;
    },
  ): ChildProcess;
  export function spawnSync(
    command: string,
    args: string[],
    options?: {
      cwd?: string;
      input?: string;
      encoding?: "utf8";
      maxBuffer?: number;
      env?: Record<string, string | undefined>;
    },
  ): { status: number | null; stdout: string; stderr: string; error?: { message: string } };
}

declare module "node:url" {
  export function fileURLToPath(url: string): string;
  export function pathToFileURL(target: string): { href: string };
}

declare module "node:assert/strict" {
  const assert: {
    ok(value: unknown, message?: string): void;
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    match(value: string, pattern: RegExp, message?: string): void;
    throws(fn: () => unknown, expected?: RegExp | Error, message?: string): void;
    rejects(fn: () => Promise<unknown>, expected?: RegExp | Error, message?: string): Promise<void>;
  };
  export default assert;
}

declare module "node:test" {
  export default function test(name: string, fn: () => void | Promise<void>): void;
  export default function test(name: string, options: { skip?: boolean | string; todo?: boolean | string }, fn: () => void | Promise<void>): void;
  export function describe(name: string, fn: () => void): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
}
