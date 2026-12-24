import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import * as http from 'http';
import * as https from 'https';
import { tmpdir } from 'os';
import * as path from 'path';

// Finds the ghul command-line tool, and installs it with the installer that
// each of its releases carries. Nothing here uses VS Code, so that it can be
// tested without one.

const REPOSITORY = 'https://github.com/ghul-lang/ghul-cli';

// Where the tool was found: the program to run, and the directory a terminal
// needs on its PATH to run it too, where it isn't there already.
export interface FoundTool {
	command: string;
	missing_from_path?: string;
}

export interface Machine {
	platform: string;
	arch: string;
	env: NodeJS.ProcessEnv;
	home: string;
}

function isProgram(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);

		return statSync(file).isFile();
	} catch {
		return false;
	}
}

// Windows names the variable Path, and an environment copied from the
// process's own no longer ignores the case.
function searchPath(machine: Machine): string[] {
	const name = Object.keys(machine.env).find(key => key.toUpperCase() === 'PATH');
	const separator = machine.platform === 'win32' ? ';' : ':';

	return (name ? machine.env[name] ?? '' : '').split(separator).filter(entry => entry.length > 0);
}

function programName(machine: Machine): string {
	return machine.platform === 'win32' ? 'ghul.exe' : 'ghul';
}

// Where the installers put ghul, and where `dotnet tool install -g` does.
function usualDirectories(machine: Machine): string[] {
	const installed = machine.platform === 'win32'
		? path.join(machine.env.LOCALAPPDATA ?? path.join(machine.home, 'AppData', 'Local'), 'ghul')
		: path.join(machine.home, '.local', 'bin');

	return [installed, path.join(machine.home, '.dotnet', 'tools')];
}

// The ghul to run: the one `named` by the setting, whether or not it is
// there, then the first on the PATH, then one in the usual places. An editor
// started from a desktop, and a container's root user, often have a PATH
// without those places. Null where there is none.
export function findTool(named: string | null | undefined, machine: Machine): FoundTool | null {
	if (named?.trim()) {
		return { command: named.trim() };
	}

	for (const directory of searchPath(machine)) {
		const file = path.join(directory, programName(machine));

		if (isProgram(file)) {
			return { command: file };
		}
	}

	for (const directory of usualDirectories(machine)) {
		const file = path.join(directory, programName(machine));

		if (isProgram(file)) {
			return { command: file, missing_from_path: directory };
		}
	}

	return null;
}

// The installer that a ghul release has for this machine, or null where no
// release has a ghul for it.
export function installerFor(machine: Machine): { file: string, run: string[] } | null {
	switch (`${machine.platform}-${machine.arch}`) {
		case 'linux-x64':
		case 'linux-arm64':
		case 'darwin-arm64':
			return { file: 'ghul-cli-install.sh', run: ['sh'] };

		case 'win32-x64':
		case 'win32-arm64':
			return { file: 'ghul-cli-install.ps1', run: ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] };

		default:
			return null;
	}
}

// The machine could not reach the release, rather than the release or the
// installer having something wrong with it.
export class NoConnection extends Error { }

const CONNECTION_CODES = new Set([
	'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT'
]);

const TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;

interface Reply {
	status: number;
	location: string | null;
	body: Buffer;
}

function get(url: string): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const failed = (e: NodeJS.ErrnoException) =>
			reject(e.code && CONNECTION_CODES.has(e.code) ? new NoConnection(`could not connect to ${new URL(url).host}`) : e);

		// VS Code gives an extension's requests the proxy its settings name.
		const request = (url.startsWith('http:') ? http : https).get(url, { headers: { 'User-Agent': 'ghul-vsce' } }, response => {
			const parts: Buffer[] = [];

			response.on('data', part => parts.push(part));
			response.on('error', failed);
			response.on('end', () => resolve({
				status: response.statusCode ?? 0,
				location: response.headers.location ? new URL(response.headers.location, url).toString() : null,
				body: Buffer.concat(parts)
			}));
		});

		request.setTimeout(TIMEOUT_MS, () => request.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
		request.on('error', failed);
	});
}

async function download(url: string): Promise<Buffer> {
	let next = url;

	for (let i = 0; i <= MAX_REDIRECTS; i++) {
		const reply = await get(next);

		if (reply.status >= 300 && reply.status < 400 && reply.location) {
			next = reply.location;
		} else if (reply.status === 200) {
			return reply.body;
		} else {
			throw new Error(`could not download ${url}: status ${reply.status}`);
		}
	}

	throw new Error(`could not download ${url}: too many redirects`);
}

// The latest release's tag, from where its page redirects to, so that the
// installer and its checksum come from one release.
async function latestTag(env: NodeJS.ProcessEnv): Promise<string> {
	const page = env.GHUL_CLI_LATEST || `${REPOSITORY}/releases/latest`;
	const tag = /\/releases\/tag\/([^/?#]+)$/.exec((await get(page)).location ?? '');

	if (!tag) {
		throw new Error(`could not find the latest release from ${page}`);
	}

	return tag[1];
}

// The environment the installer runs in: the editor's own, with the proxy
// from the editor's settings where the environment names none, and told to
// refuse a release that has no checksum.
export function installerEnvironment(env: NodeJS.ProcessEnv, proxy: string | null | undefined): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = { ...env, GHUL_CLI_REQUIRE_CHECKSUM: '1' };

	if (proxy && !env.https_proxy && !env.HTTPS_PROXY && !env.all_proxy && !env.ALL_PROXY) {
		result.https_proxy = proxy;
	}

	return result;
}

function run(command: string[], env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command[0], command.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });

		let last = '';

		const take = (data: Buffer) => {
			// The installer redraws a spinner with carriage returns and
			// escape sequences where it thinks it has a terminal.
			for (const line of data.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/)) {
				if (line.trim()) {
					last = line.trim();
					log(last);
				}
			}
		};

		child.stdout.on('data', take);
		child.stderr.on('data', take);

		child.on('error', reject);
		child.on('close', status => status === 0 ? resolve() : reject(new Error(last || `${command[0]} exited with status ${status}`)));
	});
}

// Installs the latest ghul in its usual place and returns it. Rejects with a
// NoConnection where the release couldn't be reached, and otherwise with what
// went wrong.
export async function installTool(machine: Machine, proxy: string | null | undefined, log: (line: string) => void): Promise<FoundTool> {
	const installer = installerFor(machine);

	if (!installer) {
		throw new Error(`no ghul release for ${machine.platform}-${machine.arch}`);
	}

	const tag = await latestTag(machine.env);
	const url = `${machine.env.GHUL_CLI_RELEASES || `${REPOSITORY}/releases/download`}/${tag}/${installer.file}`;

	log(`downloading ${url}`);

	const [script, published] = await Promise.all([download(url), download(`${url}.sha256`)]);

	const expected = published.toString().trim().split(/\s+/)[0].toLowerCase();
	const actual = createHash('sha256').update(script).digest('hex');

	if (expected !== actual) {
		throw new Error(`${installer.file}: sha256 mismatch: expected ${expected}, got ${actual}`);
	}

	const directory = mkdtempSync(path.join(tmpdir(), 'ghul-install-'));

	try {
		const file = path.join(directory, installer.file);

		writeFileSync(file, script);

		await run([...installer.run, file], installerEnvironment(machine.env, proxy), log);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}

	const found = findTool(null, machine);

	if (!found) {
		throw new Error('the installer finished, but ghul was not found');
	}

	// A system the release wasn't built for, such as one with another C
	// library, installs a ghul that can't start.
	await run([found.command, 'version'], machine.env, log).catch(e => {
		throw new Error(`${found.command} was installed, but doesn't run: ${e instanceof Error ? e.message : e}`);
	});

	return found;
}
