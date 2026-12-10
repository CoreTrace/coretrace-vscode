import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { isWslAvailable } from './CommandBuilder';
import { CPPCHECK_RESOLVER_SH, HOMEBREW_INSTALL_SH, installErrors } from './ToolPaths';

let mockPasswordlessSudo: boolean | null = null;

export function setMockPasswordlessSudoForTesting(mock: boolean | null): void {
    mockPasswordlessSudo = mock;
}

export function canRunSudoWithoutPassword(): Promise<boolean> {
    if (mockPasswordlessSudo !== null) {
        return Promise.resolve(mockPasswordlessSudo);
    }
    return new Promise((resolve) => {
        cp.exec('sudo -n true', (err) => {
            resolve(!err);
        });
    });
}

export interface DependencyStatus {
    allInstalled: boolean;
    missing: string[];
    details: {
        cppcheck: boolean;
        cppcheckHomebrew: boolean;
        cppcheckSarif: boolean;
        flawfinder: boolean;
        ikos: boolean;
        tscancode: boolean;
    };
}

/**
 * Executes a shell command inside WSL (on Windows) or natively (on Linux/macOS).
 */
export function execShellCommand(
    cmd: string,
    options: { asRoot?: boolean; distro?: string | null; cwd?: string; onData?: (chunk: string) => void } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve) => {
        let processName = '/bin/sh';
        let processArgs: string[] = ['-c', cmd];

        if (process.platform === 'win32') {
            processName = 'wsl';
            const prefixArgs: string[] = [];
            if (options.distro) {
                prefixArgs.push('-d', options.distro);
            }
            if (options.asRoot) {
                prefixArgs.push('-u', 'root');
            }
            // wsl.exe rewrites arguments passed to `sh -c`, expanding shell
            // variables before the script runs. Feed the script through stdin.
            processArgs = [...prefixArgs, '--exec', 'sh', '-s'];
        } else if (options.asRoot) {
            processName = 'sudo';
            processArgs = ['sh', '-c', cmd];
        }

        const env = { ...process.env };
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        delete env.GIT_INDEX_FILE;
        delete env.GIT_OBJECT_DIRECTORY;
        delete env.GIT_PREFIX;

        const child = cp.spawn(processName, processArgs, { env, cwd: options.cwd });
        if (process.platform === 'win32') {
            child.stdin?.on('error', () => { /* WSL may exit before consuming stdin */ });
            child.stdin?.end(cmd);
        }
        let stdout = '';
        let stderr = '';

        child.stdout?.on('data', (data) => {
            const str = data.toString();
            stdout += str;
            options.onData?.(str);
        });

        child.stderr?.on('data', (data) => {
            const str = data.toString();
            stderr += str;
            options.onData?.(str);
        });

        child.on('close', (code) => {
            resolve({ stdout, stderr, code: code ?? 1 });
        });

        child.on('error', (err) => {
            stderr += err.message;
            resolve({ stdout, stderr, code: 1 });
        });
    });
}

/**
 * Checks which dependencies are present and properly configured.
 */
export async function checkDependencies(distro?: string | null): Promise<DependencyStatus> {
    if (process.platform === 'win32' && !isWslAvailable()) {
        return {
            allInstalled: false,
            missing: ['wsl', 'cppcheck', 'flawfinder', 'ikos', 'tscancode'],
            details: {
                cppcheck: false,
                cppcheckHomebrew: false,
                cppcheckSarif: false,
                flawfinder: false,
                ikos: false,
                tscancode: false,
            },
        };
    }

    const checkScript = `
        has_cmd() { command -v "$1" >/dev/null 2>&1; }
        has_file() { [ -f "$1" ] || [ -L "$1" ]; }

        CPPCHECK_SYS=0
        CPPCHECK_BREW=0
        CPPCHECK_SARIF=0
        FLAWFINDER_OK=0
        IKOS_OK=0
        TSCANCODE_OK=0

        ${CPPCHECK_RESOLVER_SH}
        if has_cmd cppcheck; then CPPCHECK_SYS=1; fi
        if has_file "\${CORETRACE_HOMEBREW_BIN:-/opt/homebrew/bin}/cppcheck"; then CPPCHECK_BREW=1; fi
        # Same choice as the analysis command makes (see ToolPaths.ts).
        if [ -n "$(coretrace_resolve_cppcheck)" ]; then CPPCHECK_SARIF=1; fi

        if has_file "$HOME/.coretrace/tools/flawfinder/src/flawfinder-build/flawfinder.py" || has_cmd flawfinder; then
            FLAWFINDER_OK=1
        fi

        if has_file "$HOME/.coretrace/tools/ikos/src/ikos-build/bin/ikos" || has_cmd ikos; then
            IKOS_OK=1
        fi

        if has_file "$HOME/.coretrace/tools/tscancode/src/tscancode/trunk/tscancode" || has_cmd tscancode; then
            TSCANCODE_OK=1
        fi

        echo "$CPPCHECK_SYS|$CPPCHECK_BREW|$CPPCHECK_SARIF|$FLAWFINDER_OK|$IKOS_OK|$TSCANCODE_OK"
    `;

    const res = await execShellCommand(checkScript, { distro });
    const output = res.stdout.trim().split('\n').pop() || '';
    const parts = output.split('|').map((v) => v.trim() === '1');

    const details = {
        cppcheck: Boolean(parts[0]),
        cppcheckHomebrew: Boolean(parts[1]),
        cppcheckSarif: Boolean(parts[2]),
        flawfinder: Boolean(parts[3]),
        ikos: Boolean(parts[4]),
        tscancode: Boolean(parts[5]),
    };

    const missing: string[] = [];
    // Any SARIF-capable Cppcheck will do, wherever it is installed.
    if (!details.cppcheckSarif) {
        missing.push('cppcheck');
    }
    if (!details.flawfinder) {
        missing.push('flawfinder');
    }
    if (!details.ikos) {
        missing.push('ikos');
    }
    if (!details.tscancode) {
        missing.push('tscancode');
    }

    return {
        allInstalled: missing.length === 0,
        missing,
        details,
    };
}

/**
 * Shell script executed inside the target environment (WSL or Linux) to install
 * and wire all CoreTrace tools.
 */
export function getInstallationScript(): string {
    return `
set -e
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_PREFIX
echo "=== [1/5] Installing base packages... ==="
if command -v apt-get >/dev/null 2>&1; then
    echo "Detected Debian/Ubuntu-based distribution (apt)."
    export DEBIAN_FRONTEND=noninteractive
    dpkg --configure -a || true
    apt-get update -qq || true
    apt-get install -y -qq cppcheck flawfinder ikos git g++ make cmake python3 python3-pip curl || true
elif command -v dnf >/dev/null 2>&1; then
    echo "Detected Fedora/RHEL-based distribution (dnf)."
    dnf install -y -q cppcheck flawfinder gcc-c++ make cmake git python3 python3-pip curl || true
elif command -v yum >/dev/null 2>&1; then
    echo "Detected CentOS/RHEL-based distribution (yum)."
    yum install -y -q cppcheck flawfinder gcc-c++ make cmake git python3 python3-pip curl || true
elif command -v pacman >/dev/null 2>&1; then
    echo "Detected Arch Linux-based distribution (pacman)."
    pacman -Sy --noconfirm --needed cppcheck flawfinder base-devel git cmake python python-pip curl || true
elif command -v zypper >/dev/null 2>&1; then
    echo "Detected openSUSE-based distribution (zypper)."
    zypper --non-interactive install -y cppcheck flawfinder gcc-c++ make cmake git python3 python3-pip curl || true
elif command -v apk >/dev/null 2>&1; then
    echo "Detected Alpine Linux (apk)."
    apk add --no-cache cppcheck flawfinder build-base git cmake python3 py3-pip curl || true
elif command -v brew >/dev/null 2>&1; then
${HOMEBREW_INSTALL_SH}
else
    echo "Warning: Unrecognized package manager. Please ensure git, g++, make, cmake, python3, and curl are installed."
fi

echo "=== [2/5] Creating CoreTrace tools directory structure... ==="
USER_HOME="$CORETRACE_USER_HOME"
if [ -z "$USER_HOME" ] && [ -n "$SUDO_USER" ]; then
    # getent does not exist on macOS; tilde expansion works everywhere.
    USER_HOME=$(eval echo "~$SUDO_USER")
fi
if [ -z "$USER_HOME" ]; then
    USER_HOME="$HOME"
fi
TOOLS_DIR="$USER_HOME/.coretrace/tools"
mkdir -p "$TOOLS_DIR/bin"
mkdir -p "$TOOLS_DIR/flawfinder/src/flawfinder-build"
mkdir -p "$TOOLS_DIR/ikos/src/ikos-build/bin"
mkdir -p "$TOOLS_DIR/tscancode/src/tscancode/trunk"
mkdir -p /opt/homebrew/bin

echo "=== [3/5] Setting up Flawfinder and Ikos symlinks... ==="
FLAWFINDER_BIN=$(command -v flawfinder || true)
if [ -z "$FLAWFINDER_BIN" ]; then
    if command -v pip3 >/dev/null 2>&1; then
        pip3 install --break-system-packages flawfinder 2>/dev/null || pip3 install flawfinder 2>/dev/null || true
    elif command -v pip >/dev/null 2>&1; then
        pip install --break-system-packages flawfinder 2>/dev/null || pip install flawfinder 2>/dev/null || true
    fi
    FLAWFINDER_BIN=$(command -v flawfinder || true)
fi
if [ -n "$FLAWFINDER_BIN" ]; then
    ln -sf "$FLAWFINDER_BIN" "$TOOLS_DIR/flawfinder/src/flawfinder-build/flawfinder.py"
    echo "Linked flawfinder: $FLAWFINDER_BIN -> $TOOLS_DIR/flawfinder/src/flawfinder-build/flawfinder.py"
fi

IKOS_BIN=$(command -v ikos || true)
if [ -n "$IKOS_BIN" ]; then
    ln -sf "$IKOS_BIN" "$TOOLS_DIR/ikos/src/ikos-build/bin/ikos"
    echo "Linked ikos: $IKOS_BIN -> $TOOLS_DIR/ikos/src/ikos-build/bin/ikos"
fi

echo "=== [4/5] Setting up Tscancode... ==="
if [ ! -f "$TOOLS_DIR/tscancode/src/tscancode/trunk/tscancode" ]; then
    TMP_TSC="/tmp/coretrace-TscanCode"
    mkdir -p "$TOOLS_DIR/tscancode/src/tscancode/trunk"
    rm -rf "$TMP_TSC"
    env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git clone --depth 1 https://github.com/CoreTrace/coretrace-TscanCode.git "$TMP_TSC"
    cd "$TMP_TSC/trunk"
    NPROC=$(nproc 2>/dev/null || echo 2)
    make -j"$NPROC"
    cp "$TMP_TSC/trunk/tscancode" "$TOOLS_DIR/tscancode/src/tscancode/trunk/tscancode"
    cp -r "$TMP_TSC/trunk/cfg" "$TOOLS_DIR/tscancode/src/tscancode/trunk/cfg"
    cp "$TMP_TSC/trunk/tscancode" /usr/local/bin/tscancode 2>/dev/null || true
    cp -r "$TMP_TSC/trunk/cfg" /usr/local/bin/cfg 2>/dev/null || true
    chmod +x "$TOOLS_DIR/tscancode/src/tscancode/trunk/tscancode"
    cd /tmp
    rm -rf "$TMP_TSC"
    echo "Built and configured tscancode successfully."
else
    echo "Tscancode is already present."
fi

echo "=== [5/5] Setting up Cppcheck and /opt/homebrew/bin/cppcheck... ==="
check_cppcheck_sarif() {
    local bin="$1"
    [ -n "$bin" ] && [ -x "$bin" ] || return 1
    if "$bin" --output-format=sarif /dev/null >/dev/null 2>&1; then
        return 0
    fi
    local ver=$("$bin" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+' | head -1)
    if [ -n "$ver" ]; then
        local major=$(echo "$ver" | cut -d. -f1)
        local minor=$(echo "$ver" | cut -d. -f2)
        [ "$major" -gt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -ge 14 ]; } && return 0
    fi
    return 1
}

# Check if /usr/local/bin/cppcheck or cppcheck supports --output-format=sarif (Cppcheck >= 2.14)
CPPCHECK_BIN=$(command -v /usr/local/bin/cppcheck || command -v cppcheck || true)
SUPPORTS_SARIF=0
if check_cppcheck_sarif "$CPPCHECK_BIN"; then
    SUPPORTS_SARIF=1
fi

if [ "$SUPPORTS_SARIF" -eq 1 ]; then
    echo "Found SARIF-compatible Cppcheck at $CPPCHECK_BIN."
    ln -sf "$CPPCHECK_BIN" /opt/homebrew/bin/cppcheck
    ln -sf "$CPPCHECK_BIN" "$TOOLS_DIR/bin/cppcheck"
else
    echo "Cppcheck does not support --output-format=sarif. Building Cppcheck 2.16.0..."
    TMP_CPP="/tmp/cppcheck-src"
    rm -rf "$TMP_CPP"
    env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git clone --depth 1 -b 2.16.0 https://github.com/danmar/cppcheck.git "$TMP_CPP"
    mkdir -p "$TMP_CPP/build"
    cd "$TMP_CPP/build"
    cmake .. -DCMAKE_BUILD_TYPE=Release
    NPROC=$(nproc 2>/dev/null || echo 2)
    cmake --build . -j"$NPROC"
    cmake --install .
    cd /tmp
    rm -rf "$TMP_CPP"
    ln -sf /usr/local/bin/cppcheck /opt/homebrew/bin/cppcheck
    ln -sf /usr/local/bin/cppcheck "$TOOLS_DIR/bin/cppcheck"
    echo "Cppcheck 2.16.0 built and installed to /usr/local/bin/cppcheck."
fi

# Ensure permissions
TOOLS_OWNER="$CORETRACE_USER_NAME"
if [ -z "$TOOLS_OWNER" ]; then TOOLS_OWNER="$SUDO_USER"; fi
if [ -n "$TOOLS_OWNER" ]; then chown -R "$TOOLS_OWNER" "$TOOLS_DIR" 2>/dev/null || true; fi
chmod -R 755 "$TOOLS_DIR" 2>/dev/null || true

echo "=== All CoreTrace dependencies installed and verified successfully! ==="
`;
}

/**
 * Installs and configures all CoreTrace dependencies.
 */
export async function installDependencies(
    output: vscode.OutputChannel,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    distro?: string | null
): Promise<boolean> {
    output.show(true);
    output.appendLine('[CoreTrace] Starting automated dependency installation...');
    progress.report({ message: 'Initializing installer...', increment: 5 });

    if (process.platform === 'win32' && !isWslAvailable()) {
        const errorMsg = 'WSL is required on Windows to install CoreTrace analyzers.';
        output.appendLine(`[CoreTrace] Error: ${errorMsg}`);
        vscode.window.showErrorMessage(errorMsg);
        return false;
    }

    let script = getInstallationScript();
    if (process.platform === 'win32') {
        const user = await execShellCommand('printf "%s\\n%s\\n" "$HOME" "$(id -un)"', { distro });
        const [userHome, userName] = user.stdout.trim().split(/\r?\n/).map(value => value.trim());
        if (user.code !== 0 || !userHome || !userName || !userHome.startsWith('/')) {
            output.appendLine('[CoreTrace] Could not determine the WSL user home directory.');
            vscode.window.showErrorMessage('CoreTrace could not determine the WSL user home directory.');
            return false;
        }
        const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
        script = `CORETRACE_USER_HOME=${quote(userHome)}\nCORETRACE_USER_NAME=${quote(userName)}\n${script}`;
    }

    progress.report({ message: 'Installing packages & building analyzers in WSL/Linux...', increment: 20 });

    if (process.platform !== 'win32' && !(await canRunSudoWithoutPassword())) {
        output.appendLine('[CoreTrace] sudo requires a password on this machine. Launching installer in interactive VS Code terminal...');
        vscode.window.showInformationMessage(
            'CoreTrace dependency installation requires administrator (sudo) privileges. Please enter your password in the opened terminal to proceed.'
        );
        progress.report({ message: 'Waiting for the installer in the terminal...' });
        const log = await runInstallerInTerminal(script);
        output.append(log);
        progress.report({ message: 'Verifying installed tools...', increment: 5 });
        return reportVerification(await checkDependencies(distro), installErrors(log), output);
    }

    const result = await execShellCommand(script, {
        asRoot: true,
        distro,
        onData: (chunk) => {
            output.append(chunk);
            if (chunk.includes('[1/5]')) {
                progress.report({ message: 'Installing system packages...', increment: 15 });
            } else if (chunk.includes('[2/5]')) {
                progress.report({ message: 'Creating directory structure...', increment: 10 });
            } else if (chunk.includes('[3/5]')) {
                progress.report({ message: 'Configuring Flawfinder & Ikos...', increment: 15 });
            } else if (chunk.includes('[4/5]')) {
                progress.report({ message: 'Building Tscancode...', increment: 20 });
            } else if (chunk.includes('[5/5]')) {
                progress.report({ message: 'Configuring Cppcheck & Homebrew symlinks...', increment: 20 });
            }
        },
    });

    if (result.code !== 0) {
        output.appendLine(`[CoreTrace] Installation script failed with exit code ${result.code}`);
        vscode.window.showErrorMessage(`CoreTrace dependency installation failed (code ${result.code}). See Output channel for details.`);
        return false;
    }

    // Verify after installation
    progress.report({ message: 'Verifying installed tools...', increment: 5 });
    return reportVerification(await checkDependencies(distro), installErrors(result.stdout + result.stderr), output);
}

/**
 * Tells the user what the installation achieved. A package-manager error
 * (e.g. Homebrew refusing an untrusted tap formula for IKOS) is shown as
 * is, since it says what to do; returns whether every tool now works.
 */
function reportVerification(status: DependencyStatus, errors: string[], output: vscode.OutputChannel): boolean {
    if (status.allInstalled) {
        output.appendLine('[CoreTrace] All dependencies (cppcheck, flawfinder, ikos, tscancode) are operational!');
        vscode.window.showInformationMessage('CoreTrace analyzers (cppcheck, flawfinder, ikos, tscancode) have been successfully installed and configured!');
        return true;
    }
    const missingList = status.missing.join(', ');
    output.appendLine(`[CoreTrace] Some dependencies could not be verified: ${missingList}`);
    errors.forEach(error => output.appendLine(`[CoreTrace] Installer error: ${error}`));
    if (errors.length > 0) {
        vscode.window.showErrorMessage(
            `Could not install ${missingList}. ${errors.join(' ')} Fix this, then install the analyzers again.`, 'Show Output'
        ).then(action => { if (action) { output.show(true); } });
    } else {
        vscode.window.showWarningMessage(`Dependency setup finished, but some tools could not be verified: ${missingList}. Check the Output channel.`);
    }
    return false;
}

/**
 * Runs the installer with sudo in a terminal, where the user types the
 * password, and resolves with its output once the terminal is closed.
 * The script and its log live in a private folder: a predictable name in
 * the shared temporary directory could be replaced before sudo runs it.
 */
async function runInstallerInTerminal(script: string): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coretrace-install-'));
    const scriptPath = path.join(dir, 'install.sh');
    const logPath = path.join(dir, 'install.log');
    await fs.promises.writeFile(scriptPath, script, { mode: 0o700 });
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    try {
        await new Promise<void>(resolve => {
            const terminal = vscode.window.createTerminal({
                name: 'CoreTrace: Install Dependencies',
                shellPath: '/bin/sh',
                shellArgs: ['-c', `sudo sh ${quote(scriptPath)} 2>&1 | tee ${quote(logPath)}; echo; echo 'Installer finished: press Enter to close this terminal.'; read _`],
            });
            const disposable = vscode.window.onDidCloseTerminal(closed => {
                if (closed === terminal) {
                    disposable.dispose();
                    resolve();
                }
            });
            terminal.show(true);
        });
        return await fs.promises.readFile(logPath, 'utf8').catch(() => '');
    } finally {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { /* best effort */ });
    }
}
