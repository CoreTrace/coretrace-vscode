import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cppcheckEnvironment } from './ToolPaths';

export interface BuiltCommand {
    /** Shell command string to execute via cp.exec. */
    command: string;
    /** Temporary files to clean up after execution (Windows only) */
    tempFiles: string[];
}

// ─── Parameter parsing ────────────────────────────────────────────────────────

/**
 * Parses a raw params string into individual tokens and validates every token
 * against shell injection metacharacters.
 */
export function parseAndValidateParams(raw: string): string[] {
    const tokens: string[] = [];
    const re = /("[^"]*"|'[^']*'|\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
        tokens.push(m[1].replace(/^["']|["']$/g, ''));
    }

    // The name is strict. The value only has to stay free of what a shell
    // interprets: every token is single-quoted again before use, and real
    // paths contain spaces, parentheses, ~ (C:\Users\RUNNER~1) or accents.
    const safeName = /^--?[a-zA-Z0-9][a-zA-Z0-9._\-]*$/;
    const unsafeValue = /[$`;&|<>'"\r\n\0]/;
    // Entry points are function names, never paths.
    const functionList = /^[a-zA-Z0-9_:~,]*$/;
    for (const token of tokens) {
        const eq = token.indexOf('=');
        const name = eq < 0 ? token : token.slice(0, eq);
        const value = eq < 0 ? '' : token.slice(eq + 1);
        if (!safeName.test(name) || unsafeValue.test(value)
            || (name === '--entry-points' && !functionList.test(value))) {
            throw new Error(`Unsafe CLI parameter rejected: "${token}"`);
        }
    }
    return tokens;
}

/**
 * Escapes a single argument for embedding inside a POSIX sh -c "…" string.
 * Wraps the value in single quotes and escapes any literal single quotes.
 * Only used for WSL execution paths that cannot avoid spawning a shell.
 */
export function shellEscapeArg(arg: string): string {
    return "'" + arg.replace(/'/g, "'\\''") + "'";
}

type WslExec = (args: string[], options: { encoding?: BufferEncoding; timeout: number }) => string | Buffer;

let wslExec: WslExec = (args, options) => cp.execFileSync('wsl', args, options);

/**
 * Replaces the calls to wsl.exe, so the Windows command builders can be
 * tested on any platform.
 */
export function setWslExecForTesting(fake: WslExec | null): void {
    wslExec = fake ?? ((args, options) => cp.execFileSync('wsl', args, options));
}

/** The Windows builder, for tests on other platforms (with setMockWslAvailableForTesting). */
export function buildWindowsCommandForTesting(ctracePath: string, inputFilePath: string, params: string): Promise<BuiltCommand> {
    return buildWindowsCommand(ctracePath, inputFilePath, params, false);
}

/**
 * Converts a Windows-style path to its WSL POSIX equivalent using `wslpath`.
 * Falls back to a simple `/mnt/<drive>/` prefix substitution if the command fails.
 */
function toWslPath(winPath: string, distroName: string | null = null): string {
    const normalized = winPath.replace(/\\/g, '/');
    try {
        const args = [
            ...(distroName ? ['-d', distroName] : []),
            '--exec', 'wslpath', '-u', normalized,
        ];
        return wslExec(args, { timeout: 5000 }).toString().trim();
    } catch {
        return normalized.replace(/^([a-zA-Z]):/, (_, d) => `/mnt/${d.toLowerCase()}`);
    }
}

/**
 * Builds the ctrace command for the current platform.
 * - Linux / macOS: uses cp.execFile (no shell, safest option)
 * - Windows: WSL-aware execution with automatic distro detection and temp-file fallback
 *
 * When `compileCommands` is true, `inputFilePath` is treated as a path to a
 * `compile_commands.json` database and is passed to the `--compile-commands` 
 * flag (for stack analyzer configuration) as well as `--input` (for file discovery).
 *
 * Async because the Windows fallback path copies files to the system temp
 * directory using non-blocking I/O rather than blocking the extension host.
 */
export async function buildCommand(
    ctracePath: string,
    inputFilePath: string,
    params: string,
    compileCommands = false,
    target?: ExecutionTarget
): Promise<BuiltCommand> {
    if (process.platform !== 'win32') {
        return buildNativeCommand(ctracePath, inputFilePath, params, compileCommands);
    }
    return await buildWindowsCommand(ctracePath, inputFilePath, params, compileCommands, target);
}

// ─── Linux / macOS ───────────────────────────────────────────────────────────

export function enterToolsDirectory(): string {
    const dir = process.platform === 'win32' ? '"$HOME/.coretrace/tools"' : shellEscapeArg(path.join(os.homedir(), '.coretrace', 'tools'));
    return `cd ${dir} 2>/dev/null || true; `;
}

function buildNativeCommand(
    ctracePath: string,
    inputFilePath: string,
    params: string,
    compileCommands = false
): BuiltCommand {
    // Paths are single-quoted: a workspace file named e.g. `a$(cmd).c` must
    // not be expanded by the shell.
    const input = shellEscapeArg(inputFilePath);
    const bin = shellEscapeArg(ctracePath);
    const extraArgs = compileCommands ? ` --compile-commands ${input}` : '';
    const toolsDir = path.posix.join(os.homedir().replace(/\\/g, '/'), '.coretrace', 'tools');
    const q = (p: string) => shellEscapeArg(`${toolsDir}/${p}`);
    // Cppcheck is resolved like the dependency check does (ToolPaths.ts).
    const envExports = `${cppcheckEnvironment()}export CORETRACE_IKOS_BIN=${q('ikos/src/ikos-build/bin/ikos')} CORETRACE_TSCANCODE_BIN=${q('tscancode/src/tscancode/trunk/tscancode')} CORETRACE_FLAWFINDER_SCRIPT=${q('flawfinder/src/flawfinder-build/flawfinder.py')} && `;
    const command = `${enterToolsDirectory()}${envExports}chmod +x ${bin} && ${bin} --input ${input}${extraArgs} ${params}`;
    return { command, tempFiles: [] };
}

// ─── Windows / WSL ───────────────────────────────────────────────────────────

function parseWslUNC(p: string): { distro: string; internalPath: string } | null {
    const normalized = p.replace(/\\/g, '/');
    const uncMatch = normalized.match(/^\/{2,}[^\/]+\/([^\/]+)\/(.+)$/i);
    if (uncMatch) {
        return { distro: uncMatch[1], internalPath: '/' + uncMatch[2] };
    }
    const distroMatch = normalized.match(/^\/([^\/]+)\/(home|mnt|etc|usr|var|opt|tmp)\/(.+)$/i);
    if (distroMatch) {
        return { distro: distroMatch[1], internalPath: '/' + distroMatch[2] + '/' + distroMatch[3] };
    }
    return null;
}

/**
 * The WSL distribution a scan of these paths runs in: the one named by a
 * WSL path (\\wsl$\Debian\...) when it is not the default one, else null
 * for the default distribution. Same rule as trySmartDistroExecution(), so
 * the analyzers are checked and installed where they will run.
 */
export function executionDistro(...paths: (string | undefined)[]): string | null {
    const detected = paths.map(p => p ? parseWslUNC(p) : null).find(Boolean)?.distro;
    if (!detected) { return null; }
    try {
        const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F-\u009F\uFEFF\uFFFD]/g, '').trim();
        const lines = wslExec(['-l', '-v'], { encoding: 'utf16le', timeout: 5000 }).toString().split(/[\r\n]+/).filter(l => l.trim());
        let defaultDistro = '';
        let matched = '';
        for (const line of lines) {
            if (line.includes('NAME') && line.includes('STATE')) { continue; }
            const name = clean(line.replace('*', '').trim().split(/\s+/)[0] ?? '');
            if (line.trim().startsWith('*')) { defaultDistro = name; }
            if (name.toLowerCase() === detected.toLowerCase()) { matched = name; }
        }
        if (!matched || matched === defaultDistro) { return null; }
        return resolveDistroName(matched);
    } catch {
        return null;
    }
}

let cachedWslAvailable: { result: boolean; timestamp: number } | null = null;
let mockWslAvailable: boolean | null = null;

export function setMockWslAvailableForTesting(mock: boolean | null): void {
    mockWslAvailable = mock;
}

/**
 * Checks whether Windows Subsystem for Linux (WSL) is installed and has at least
 * one Linux distribution ready to execute commands.
 */
export function isWslAvailable(): boolean {
    if (mockWslAvailable !== null) {
        return mockWslAvailable;
    }
    if (process.platform !== 'win32') {
        return false;
    }
    const now = Date.now();
    if (cachedWslAvailable && now - cachedWslAvailable.timestamp < 5000) {
        return cachedWslAvailable.result;
    }
    try {
        const stdout = wslExec(['-l', '-q'], { encoding: 'utf16le', timeout: 5000 }).toString();
        const clean = stdout.replace(/[\u0000-\u001F\u007F-\u009F\uFEFF\uFFFD]/g, '').trim();
        const available = Boolean(clean) && !/no installed distributions|no distribution/i.test(clean);
        cachedWslAvailable = { result: available, timestamp: now };
        return available;
    } catch {
        cachedWslAvailable = { result: false, timestamp: now };
        return false;
    }
}

async function buildWindowsCommand(
    ctracePath: string,
    inputFilePath: string,
    params: string,
    compileCommands: boolean,
    target = windowsExecutionTarget(ctracePath, inputFilePath)
): Promise<BuiltCommand> {
    if (!isWslAvailable()) {
        throw new Error('Windows Subsystem for Linux (WSL) is required to run Ctrace on Windows. Please install WSL (run "wsl --install" or visit https://learn.microsoft.com/windows/wsl/install).');
    }

    const tempFiles: string[] = [];

    if (target.uncDistro) {
        const script = buildDistroScript(ctracePath, inputFilePath, params, target, compileCommands);
        return await writeWslScript(script, target.distro, tempFiles);
    }

    // Fallback: copy files to Windows temp folder, run via default WSL distro
    return await buildFallbackCommand(ctracePath, inputFilePath, params, tempFiles, compileCommands);
}

/**
 * The WSL distribution named in a `\\wsl$\<distro>\…` path, if reachable:
 * `distro` is null for the default one, else its sanitized name.
 */
function matchWslDistro(detectedDistro: string): { distro: string | null } | null {
    try {
        const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F-\u009F\uFEFF\uFFFD]/g, '').trim();
        // execFileSync avoids spawning a shell (cmd.exe); encoding:'utf16le' is
        // supported by Node's execFileSync just as it is by execSync.
        const stdout = wslExec(['-l', '-v'], { encoding: 'utf16le', timeout: 5000 }).toString();
        const lines = stdout.split(/[\r\n]+/).filter(l => l.trim());

        let defaultDistro = '';
        let matchedDistro = '';

        for (const line of lines) {
            if (line.includes('NAME') && line.includes('STATE')) { continue; }
            const isDefault = line.trim().startsWith('*');
            const parts = line.replace('*', '').trim().split(/\s+/);
            if (!parts.length) { continue; }
            const name = clean(parts[0]);
            if (isDefault) { defaultDistro = name; }
            if (name === detectedDistro || name.toLowerCase() === detectedDistro.toLowerCase()) {
                matchedDistro = name;
            }
        }

        if (!matchedDistro) { return null; }
        if (matchedDistro === defaultDistro) { return { distro: null }; }
        const distro = resolveDistroName(matchedDistro);
        return distro === null ? null : { distro };
    } catch {
        return null;
    }
}

/** The WSL distribution named in a path, if any. */
export function wslDistroOf(p: string): string | undefined {
    return parseWslUNC(p)?.distro;
}

export interface ExecutionTarget {
    binary: string;
    distro: string | null;
    /** Includes the default distro's name when the command uses its UNC path. */
    uncDistro?: string;
}

export function pathInExecutionTarget(file: string, target: ExecutionTarget): string {
    return process.platform === 'win32' ? pathInWsl(file, target) : file;
}

function pathInWsl(file: string, target: ExecutionTarget): string {
    const unc = parseWslUNC(file);
    if (unc && unc.distro.toLowerCase() === target.uncDistro?.toLowerCase()) { return unc.internalPath; }
    if (!unc && path.posix.isAbsolute(file)) { return file; }
    return toWslPath(file, target.distro);
}

/**
 * Where buildCommand runs ctrace for this input: the WSL distribution (null:
 * the default one, or the host off Windows) and the path of ctrace there.
 */
export function executionTarget(ctracePath: string, inputFilePath: string): ExecutionTarget {
    if (process.platform !== 'win32') { return { distro: null, binary: ctracePath }; }
    return windowsExecutionTarget(ctracePath, inputFilePath);
}

function windowsExecutionTarget(ctracePath: string, inputFilePath: string): ExecutionTarget {
    const binWsl = parseWslUNC(ctracePath);
    const detectedDistro = binWsl?.distro ?? parseWslUNC(inputFilePath)?.distro;
    const target = detectedDistro ? matchWslDistro(detectedDistro) : null;
    if (target) {
        const binary = binWsl && binWsl.distro === detectedDistro ? binWsl.internalPath : toWslPath(ctracePath, target.distro);
        return { distro: target.distro, binary, uncDistro: detectedDistro };
    }
    // The fallback runs a copy of ctrace from /tmp, with no release next to it.
    return { distro: null, binary: '/tmp/ctrace' };
}

function buildDistroScript(
    ctracePath: string,
    inputFilePath: string,
    params: string,
    target: ExecutionTarget,
    compileCommands: boolean
): string {
    const finalInput = pathInWsl(inputFilePath, target);
    const validatedParamsTokens = parseAndValidateParams(params).map(token => {
        const eqIndex = token.indexOf('=');
        if (eqIndex < 0) { return token; }
        const val = token.slice(eqIndex + 1);
        if (parseWslUNC(val) || /^[a-zA-Z]:[\\/]/.test(val)) {
            return token.slice(0, eqIndex + 1) + pathInWsl(val, target);
        }
        return token;
    });
    const validatedParams = validatedParamsTokens.map(shellEscapeArg).join(' ');

    const extraArgs = compileCommands ? ` --compile-commands ${shellEscapeArg(finalInput)}` : '';

    const libDir = getLibDirForBinary(ctracePath);
    let libEnv = '';
    if (libDir) {
        const wslLib = pathInWsl(libDir, target);
        libEnv = `export LD_LIBRARY_PATH=${shellEscapeArg(wslLib)}:"$LD_LIBRARY_PATH" && `;
    }

    return `${wslToolEnvironment()}${libEnv}chmod +x ${shellEscapeArg(target.binary)} && ${shellEscapeArg(target.binary)} --input ${shellEscapeArg(finalInput)}${extraArgs} ${validatedParams}`;
}

/**
 * Validates that a WSL distro is reachable and returns its sanitized name,
 * or null if it cannot be reached.
 *
 * The probe is shell-free (`cp.execFileSync` with an args array) so
 * cmd.exe's lack of single-quote quoting is irrelevant.
 * The returned name has shell-significant characters (`"`, `'`, `` ` ``,
 * `\`) stripped so the caller can safely embed it inside a double-quoted
 * cmd.exe argument: `wsl -d "<name>"`.
 */
function resolveDistroName(distro: string): string | null {
    const safeDistro = distro.replace(/["'`\\]/g, '');
    if (!safeDistro) { return null; }
    try {
        wslExec(['-d', safeDistro, 'true'], { timeout: 5000 });
        return safeDistro;
    } catch {
        // fall through
    }
    return null;
}

function getLibDirForBinary(binaryPath: string): string | null {
    const candidateDirs = [
        path.resolve(path.dirname(binaryPath), '..', 'lib'),
        path.resolve(path.dirname(binaryPath), 'lib')
    ];
    for (const d of candidateDirs) {
        if (fs.existsSync(d)) {
            return d;
        }
    }
    return null;
}

async function buildFallbackCommand(
    ctracePath: string,
    inputFilePath: string,
    params: string,
    tempFiles: string[],
    compileCommands: boolean
): Promise<BuiltCommand> {
    const stamp = `${Date.now()}-${process.pid}`;

    const tempBin   = path.join(os.tmpdir(), `ctrace-bin-${stamp}`);
    const lBin      = `/tmp/ctrace-${stamp}`;

    // Validated before the CLI is copied: a rejected argument leaves nothing behind.
    const validatedParamsTokens = parseAndValidateParams(params).map(token => {
        const eqIndex = token.indexOf('=');
        if (eqIndex > 0) {
            const key = token.substring(0, eqIndex);
            const val = token.substring(eqIndex + 1);
            if (val.match(/^[a-zA-Z]:[\\/]/) || val.startsWith('\\\\') || val.startsWith('//')) {
                return `${key}=${toWslPath(val)}`;
            }
        }
        return token;
    });
    const validatedParams = validatedParamsTokens.map(shellEscapeArg).join(' ');

    await fs.promises.copyFile(ctracePath, tempBin);
    tempFiles.push(tempBin);
    try {
        return await finishFallbackCommand(ctracePath, inputFilePath, validatedParams, tempBin, lBin, tempFiles, compileCommands);
    } catch (error) {
        await Promise.all(tempFiles.map(file => fs.promises.unlink(file).catch(() => { /* already gone */ })));
        throw error;
    }
}

async function finishFallbackCommand(
    ctracePath: string,
    inputFilePath: string,
    validatedParams: string,
    tempBin: string,
    lBin: string,
    tempFiles: string[],
    compileCommands: boolean
): Promise<BuiltCommand> {
    const wBin = toWslPath(tempBin);
    const wInput = toWslPath(inputFilePath);
    const extraArgs = compileCommands ? ` --compile-commands ${shellEscapeArg(wInput)}` : '';

    const libDir = getLibDirForBinary(ctracePath);
    const libEnv = libDir ? `export LD_LIBRARY_PATH=${shellEscapeArg(toWslPath(libDir))}:"$LD_LIBRARY_PATH" && ` : '';

    const script = `${wslToolEnvironment()}${libEnv}cp ${shellEscapeArg(wBin)} ${shellEscapeArg(lBin)} && chmod +x ${shellEscapeArg(lBin)} && ${shellEscapeArg(lBin)} --input ${shellEscapeArg(wInput)}${extraArgs} ${validatedParams}; status=$?; rm -f ${shellEscapeArg(lBin)}; exit "$status"`;
    return await writeWslScript(script, null, tempFiles);
}

function wslToolEnvironment(): string {
    const toolsDir = '$HOME/.coretrace/tools';
    return `${enterToolsDirectory()}${cppcheckEnvironment()}export CORETRACE_IKOS_BIN="${toolsDir}/ikos/src/ikos-build/bin/ikos" CORETRACE_TSCANCODE_BIN="${toolsDir}/tscancode/src/tscancode/trunk/tscancode" CORETRACE_FLAWFINDER_SCRIPT="${toolsDir}/flawfinder/src/flawfinder-build/flawfinder.py" && `;
}

async function writeWslScript(script: string, distro: string | null, tempFiles: string[]): Promise<BuiltCommand> {
    const scriptPath = path.join(os.tmpdir(), `ctrace-run-${Date.now()}-${process.pid}.sh`);
    await fs.promises.writeFile(scriptPath, script + '\n', 'utf8');
    tempFiles.push(scriptPath);
    const wslScriptPath = toWslPath(scriptPath, distro);
    const distroArg = distro ? ` -d "${distro}"` : '';
    return { command: `wsl${distroArg} --exec sh "${wslScriptPath}"`, tempFiles };
}
