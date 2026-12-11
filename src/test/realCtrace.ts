import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { downloadAndExtract, getAssetForPlatform } from '../ctrace/BinaryUpdater';

let pending: Promise<string> | undefined;

/**
 * A real ctrace for the tests that run it, or '' to skip them:
 * - CTRACE_BIN when set;
 * - with CORETRACE_E2E_DOWNLOAD=1 (CI), the latest release, downloaded and
 *   installed by the extension's own code, once per release;
 * - else `fallback`, if it exists.
 * Windows runs ctrace through WSL, which these tests do not drive.
 */
export function realCtrace(fallback = ''): Promise<string> {
    if (process.env.CTRACE_BIN) { return Promise.resolve(process.env.CTRACE_BIN); }
    if (process.platform === 'win32') { return Promise.resolve(''); }
    if (process.env.CORETRACE_E2E_DOWNLOAD !== '1') {
        return Promise.resolve(fallback && fs.existsSync(fallback) ? fallback : '');
    }
    pending ??= downloadLatestRelease();
    return pending;
}

async function downloadLatestRelease(): Promise<string> {
    const headers: Record<string, string> = { 'User-Agent': 'vscode-coretrace-tests' };
    if (process.env.GITHUB_TOKEN) { headers.Authorization = `token ${process.env.GITHUB_TOKEN}`; }
    const response = await fetch('https://api.github.com/repos/CoreTrace/coretrace/releases/latest', { headers });
    if (!response.ok) { throw new Error(`GitHub API answered HTTP ${response.status}`); }
    const release = await response.json() as { tag_name: string; assets: any[] };
    const asset = getAssetForPlatform(release.assets);
    if (!asset) { throw new Error(`release ${release.tag_name} has no file for ${process.platform} ${process.arch}`); }

    // Shared by the unit and workspace test runs, which are separate processes.
    const dir = path.join(os.tmpdir(), `coretrace-e2e-${release.tag_name}`);
    const binary = path.join(dir, 'bin', 'ctrace');
    if (!fs.existsSync(binary)) {
        fs.mkdirSync(dir, { recursive: true });
        await downloadAndExtract(asset.url, asset.name, dir, { report: () => { /* no UI in tests */ } });
    }
    return binary;
}
