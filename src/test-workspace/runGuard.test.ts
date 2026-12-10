import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as AnalysisRunner from '../ctrace/AnalysisRunner';
import * as BinaryUpdater from '../ctrace/BinaryUpdater';
import { setMockWslAvailableForTesting } from '../ctrace/CommandBuilder';
import { setScanDirectoryForTesting } from '../ctraceRunner';

/** The Run Analysis guard, with a stubbed ctrace that can be held open. */
suite('Run Analysis guard', function () {
    this.timeout(60000);

    const runner = AnalysisRunner as { runCommand: typeof AnalysisRunner.runCommand };
    const updater = BinaryUpdater as { ensureBinary: typeof BinaryUpdater.ensureBinary };
    const originalRunCommand = runner.runCommand;
    const originalEnsureBinary = updater.ensureBinary;
    let work = '';
    let root = '';
    let launched: string[] = [];
    let gate: Promise<void> | undefined;

    // A run needs one tool: invoked alone, it skips the C dependency check and its prompt.
    const stackOnly = { staticEnabled: false, staticTools: [], dynamicEnabled: false, dynamicTools: [], invokedTools: ['ctrace_stack_analyzer'] };
    const run = (filePath: string, uiState: object = stackOnly) =>
        vscode.commands.executeCommand('ctrace.runAnalysis', { filePath, uiState });
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    suiteSetup(async () => {
        root = vscode.workspace.workspaceFolders![0].uri.fsPath;
        work = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrace-guard-'));
        const fakeBinary = path.join(work, 'ctrace');
        fs.writeFileSync(fakeBinary, '#!/bin/sh\n', { mode: 0o755 });
        updater.ensureBinary = async () => fakeBinary;
        runner.runCommand = async (command: string) => {
            launched.push(command);
            if (gate) { await gate; }
            return { stdout: '', stderr: '', exitCode: 0 };
        };
        setMockWslAvailableForTesting(true);
        setScanDirectoryForTesting(path.join(work, 'scan'));
        await vscode.extensions.getExtension('CoreTrace.coretrace')!.activate();
    });

    suiteTeardown(() => {
        runner.runCommand = originalRunCommand;
        updater.ensureBinary = originalEnsureBinary;
        setMockWslAvailableForTesting(null);
        setScanDirectoryForTesting(undefined);
        fs.rmSync(work, { recursive: true, force: true });
    });

    setup(() => { launched = []; gate = undefined; });

    test('a second request while a run is active starts nothing', async () => {
        let release!: () => void;
        gate = new Promise(resolve => { release = resolve; });
        const first = run(path.join(root, 'sample.c'));
        try {
            // Setup goes through wsl.exe on Windows, which can take seconds.
            for (let waited = 0; launched.length === 0 && waited < 20000; waited += 100) { await sleep(100); }
            const launchedByFirst = launched.length;
            assert.ok(launchedByFirst > 0, 'the first run should have started ctrace');

            // Returns at once instead of waiting for, or racing, the first run.
            await run(path.join(root, 'sample.c'));
            assert.strictEqual(launched.length, launchedByFirst, 'the second request launched ctrace');
        } finally {
            // A failed assertion must not leave the first run, and the guard, held.
            release();
            await first;
        }
    });

    test('two requests sent together run once', async () => {
        await run(path.join(root, 'sample.c'));
        const perRun = launched.length;
        launched = [];
        await Promise.all([run(path.join(root, 'sample.c')), run(path.join(root, 'sample.c'))]);
        // Counting launches, not --sarif-format: on Windows the arguments are in a WSL script.
        assert.strictEqual(launched.length, perRun, launched.join('\n'));
    });

    test('a setup step that fails releases the guard, and the next run works', async () => {
        // Automatic entry points open the file: a missing one makes setup throw.
        const missing = path.join(root, 'deleted-before-setup.c');
        await run(missing, { ...stackOnly, autoEntryPoints: true });
        assert.deepStrictEqual(launched, []);

        await run(path.join(root, 'sample.c'));
        assert.ok(launched.length > 0, 'the guard stayed taken after the failed setup');
    });
});
