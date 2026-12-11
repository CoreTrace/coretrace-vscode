import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DMG_ATTACH_RETRY_DELAYS_MS, extractDmg } from '../ctrace/BinaryUpdater';

/**
 * hdiutil and ditto are replaced by scripts on PATH, so the retry is
 * checked on every platform that has a POSIX shell.
 */
suite('BinaryUpdater disk image mount retry', function () {
    let work = '';
    let originalPath: string | undefined;
    const originalDelays = [...DMG_ATTACH_RETRY_DELAYS_MS];

    setup(function () {
        if (process.platform === 'win32') { this.skip(); }
        work = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrace-dmg-retry-'));
        const bin = path.join(work, 'bin');
        fs.mkdirSync(bin);
        // Fails with the given message until the counter reaches the given
        // number, then "mounts" a release layout at the mount point.
        fs.writeFileSync(path.join(bin, 'hdiutil'), `#!/bin/sh
[ "$1" = detach ] && exit 0
n=$(cat "${work}/attempts" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${work}/attempts"
if [ "$n" -le "$(cat "${work}/failures")" ]; then echo "hdiutil: attach failed - $(cat "${work}/message")" >&2; exit 1; fi
while [ "$1" != -mountpoint ]; do shift; done
mkdir -p "$2/coretrace/bin" && echo cli > "$2/coretrace/bin/ctrace"
`, { mode: 0o755 });
        fs.writeFileSync(path.join(bin, 'ditto'), '#!/bin/sh\nmkdir -p "$2" && cp -R "$1"/. "$2"\n', { mode: 0o755 });
        originalPath = process.env.PATH;
        process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
        DMG_ATTACH_RETRY_DELAYS_MS.splice(0, DMG_ATTACH_RETRY_DELAYS_MS.length, 1, 1, 1);
    });

    teardown(() => {
        if (originalPath !== undefined) { process.env.PATH = originalPath; }
        DMG_ATTACH_RETRY_DELAYS_MS.splice(0, DMG_ATTACH_RETRY_DELAYS_MS.length, ...originalDelays);
        if (work) { fs.rmSync(work, { recursive: true, force: true }); }
    });

    function scenario(failures: number, message: string): { dmg: string; target: string; attempts: () => number } {
        fs.writeFileSync(path.join(work, 'failures'), String(failures));
        fs.writeFileSync(path.join(work, 'message'), message);
        const dmgDir = path.join(work, 'image');
        fs.mkdirSync(dmgDir);
        const dmg = path.join(dmgDir, 'coretrace.dmg');
        fs.writeFileSync(dmg, '');
        return { dmg, target: path.join(work, 'out'), attempts: () => Number(fs.readFileSync(path.join(work, 'attempts'), 'utf8')) };
    }

    test('a busy disk image service is waited for', async () => {
        const s = scenario(2, 'Resource temporarily unavailable');
        await extractDmg(s.dmg, s.target);
        assert.strictEqual(s.attempts(), 3);
        assert.strictEqual(fs.readFileSync(path.join(s.target, 'bin', 'ctrace'), 'utf8').trim(), 'cli');
    });

    test('it gives up after the last retry', async () => {
        const s = scenario(99, 'Resource temporarily unavailable');
        await assert.rejects(extractDmg(s.dmg, s.target), /temporarily unavailable/);
        assert.strictEqual(s.attempts(), DMG_ATTACH_RETRY_DELAYS_MS.length + 1);
    });

    test('any other failure is reported at once', async () => {
        const s = scenario(99, 'image not recognized');
        await assert.rejects(extractDmg(s.dmg, s.target), /image not recognized/);
        assert.strictEqual(s.attempts(), 1);
    });
});
