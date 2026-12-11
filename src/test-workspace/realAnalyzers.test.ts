import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as BinaryUpdater from '../ctrace/BinaryUpdater';
import { CPPCHECK_RESOLVER_SH } from '../ctrace/ToolPaths';
import { realCtrace } from '../test/realCtrace';

/**
 * Run Analysis on a C file with the real ctrace and the real Cppcheck and
 * Flawfinder: nothing is replaced but the binary lookup. Skipped where
 * they are not installed, except with CORETRACE_REQUIRE_REAL_ANALYZERS=1
 * (macOS CI), where a skip would hide a broken setup.
 */
suite('Run Analysis with the real Cppcheck and Flawfinder', function () {
    this.timeout(600000);

    const updater = BinaryUpdater as { ensureBinary: typeof BinaryUpdater.ensureBinary };
    const window = vscode.window as { showWarningMessage: typeof vscode.window.showWarningMessage };
    const originalEnsureBinary = updater.ensureBinary;
    const originalShowWarningMessage = window.showWarningMessage;
    const required = process.env.CORETRACE_REQUIRE_REAL_ANALYZERS === '1';
    let work = '';
    let source = '';
    let installPrompts: string[] = [];

    function missing(context: Mocha.Context, what: string): void {
        if (required) { assert.fail(`${what}, but CORETRACE_REQUIRE_REAL_ANALYZERS=1`); }
        context.skip();
    }

    suiteSetup(async function () {
        if (process.platform === 'win32') { this.skip(); }
        const binary = await realCtrace();
        if (!binary) { missing(this, 'no ctrace (set CTRACE_BIN or CORETRACE_E2E_DOWNLOAD=1)'); }
        const cppcheck = cp.execFileSync('/bin/sh', ['-c', `${CPPCHECK_RESOLVER_SH}\ncoretrace_resolve_cppcheck`], { encoding: 'utf8' }).trim();
        if (!cppcheck) { missing(this, 'no SARIF-capable Cppcheck'); }
        try {
            cp.execFileSync('/bin/sh', ['-c', 'command -v flawfinder']);
        } catch {
            missing(this, 'no flawfinder on PATH');
        }

        updater.ensureBinary = async () => binary;
        // The dependency check must find both tools: any install prompt is a failure.
        window.showWarningMessage = ((message: string, ...items: string[]) => {
            if (items.includes('Install Analyzers')) {
                installPrompts.push(message);
                return Promise.resolve('Run Anyway');
            }
            return originalShowWarningMessage(message, ...items);
        }) as typeof vscode.window.showWarningMessage;

        work = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrace-real-tools-'));
        source = path.join(work, 'double_free.c');
        fs.writeFileSync(source, [
            '#include <stdlib.h>',
            '#include <string.h>',
            'void copy(char *dst, const char *src) { strcpy(dst, src); }',
            'int main(void) {',
            '    char *p = malloc(8);',
            '    free(p);',
            '    free(p);',
            '    return 0;',
            '}',
            '',
        ].join('\n'));
        await vscode.extensions.getExtension('CoreTrace.coretrace')!.activate();
    });

    suiteTeardown(() => {
        updater.ensureBinary = originalEnsureBinary;
        window.showWarningMessage = originalShowWarningMessage;
        if (work) { fs.rmSync(work, { recursive: true, force: true }); }
    });

    test('a double free and a strcpy reach the Problems panel', async () => {
        await vscode.commands.executeCommand('ctrace.runAnalysis', {
            filePath: source,
            uiState: { staticEnabled: true, staticTools: ['cppcheck', 'flawfinder'], dynamicEnabled: false, dynamicTools: [] },
        });
        assert.deepStrictEqual(installPrompts, [], 'the installed tools must pass the dependency check');

        const diagnostics = vscode.languages.getDiagnostics(vscode.Uri.file(source));
        const found = diagnostics.map(d => `${d.source} ${String((d.code as { value?: unknown })?.value ?? d.code)} line ${d.range.start.line + 1}`);
        const doubleFree = diagnostics.find(d => d.source === 'CoreTrace (cppcheck)'
            && String((d.code as { value?: unknown })?.value ?? d.code).startsWith('doubleFree'));
        assert.ok(doubleFree, `no Cppcheck doubleFree, got: ${found.join(' | ') || 'none'}`);
        assert.strictEqual(doubleFree.range.start.line + 1, 7);
        const strcpy = diagnostics.find(d => d.source === 'CoreTrace (flawfinder)');
        assert.ok(strcpy, `no Flawfinder finding, got: ${found.join(' | ') || 'none'}`);
        assert.strictEqual(strcpy.range.start.line + 1, 3);
    });
});
