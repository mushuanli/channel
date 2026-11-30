import {execFileSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const channel = fileURLToPath(new URL('..', import.meta.url));
const host = resolve(channel, '..');
const outdir = resolve(channel, 'dist');
const committed = process.argv.includes('--committed');
const hostRevision = git(host, 'rev-parse', 'HEAD').trim();
const channelRevision = git(channel, 'rev-parse', 'HEAD').trim();
const dirty = committed ? changedFiles(host) : new Set();
if (committed && git(channel, 'status', '--porcelain', '--untracked-files=normal').trim())
    throw new Error('Committed builds require a clean Channel checkout.');

const result = await build({
    absWorkingDir: host, entryPoints: {wechat: resolve(channel, 'wechat.ts'), host: resolve(channel, 'plugins/nestos/host.ts')}, outdir,
    outExtension: {'.js': '.mjs'}, bundle: true,
    platform: 'node', target: 'node24', format: 'esm', metafile: true, write: false,
    banner: {js: 'import {createRequire as bundleRequire} from "node:module"; const require = bundleRequire(import.meta.url);'},
    plugins: committed ? [trackedHostSources()] : []
});
if (committed) verifyInputs(Object.keys(result.metafile.inputs));
await mkdir(outdir, {recursive: true});
for (const file of result.outputFiles) await writeFile(file.path, file.contents);
await writeFile(resolve(outdir, 'build.json'), JSON.stringify({channelRevision, hostRevision, committed}) + '\n');

function git(cwd, ...args) {return execFileSync('git', args, {cwd, encoding: 'utf8'});}
function changedFiles(cwd) {
    const tracked = git(cwd, 'diff', '--name-only', '--no-renames', '-z', 'HEAD').split('\0');
    const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').split('\0');
    return new Set([...tracked, ...untracked].filter(Boolean));
}
function trackedHostSources() {
    return {name: 'committed-host-sources', setup(builder) {
        builder.onLoad({filter: /\.tsx?$/}, args => {
            const file = relative(host, args.path);
            if (!dirty.has(file)) return;
            const contents = git(host, 'show', hostRevision + ':' + file);
            return {contents, loader: file.endsWith('.tsx') ? 'tsx' : 'ts', resolveDir: dirname(args.path)};
        });
    }};
}
function verifyInputs(inputs) {
    for (const file of inputs) {
        if (dirty.has(file) && !/\.tsx?$/.test(file))
            throw new Error('Uncommitted build input: ' + file);
        const submodule = [...dirty].find(path => file.startsWith(path + '/'));
        if (submodule && submodule !== relative(host, channel))
            throw new Error('Modified submodule build input: ' + submodule);
    }
}
