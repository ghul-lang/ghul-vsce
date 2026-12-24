import { createHash } from 'crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { Server, createServer } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { Machine, NoConnection, findTool, installTool, installerEnvironment, installerFor } from '../../client/src/ghul-tool';

let home: string;

function machine(extra: Partial<Machine> = {}): Machine {
    return { platform: 'linux', arch: 'x64', env: { PATH: '/usr/bin:/bin' }, home, ...extra };
}

function program(directory: string, text = '#!/bin/sh\necho ghul 1.2.3\n') {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'ghul'), text);
    chmodSync(join(directory, 'ghul'), 0o755);
}

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ghul-tool-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('findTool', () => {
    it('finds none where there is none', () => {
        expect(findTool(null, machine())).toBeNull();
    });

    it('takes the one the setting names before any other', () => {
        program(join(home, '.local', 'bin'));

        expect(findTool('/opt/ghul', machine())).toEqual({ command: '/opt/ghul' });
    });

    it('takes the one on the PATH before one in its usual place', () => {
        program(join(home, 'mine'));
        program(join(home, '.local', 'bin'));

        expect(findTool(null, machine({ env: { PATH: `/usr/bin:${join(home, 'mine')}` } })))
            .toEqual({ command: join(home, 'mine', 'ghul') });
    });

    it('finds an installed one that is not on the PATH, and says what the PATH lacks', () => {
        const directory = join(home, '.local', 'bin');

        program(directory);

        expect(findTool('', machine())).toEqual({ command: join(directory, 'ghul'), missing_from_path: directory });
    });

    it('finds one installed as a .NET tool', () => {
        program(join(home, '.dotnet', 'tools'));

        expect(findTool(null, machine())?.command).toBe(join(home, '.dotnet', 'tools', 'ghul'));
    });

    it('leaves out a directory and a file that cannot be run', () => {
        mkdirSync(join(home, 'a', 'ghul'), { recursive: true });
        mkdirSync(join(home, 'b'));
        writeFileSync(join(home, 'b', 'ghul'), '', { mode: 0o644 });

        expect(findTool(null, machine({ env: { PATH: `${join(home, 'a')}:${join(home, 'b')}` } }))).toBeNull();
    });
});

describe('installerFor', () => {
    it('has one for each machine a release is built for', () => {
        expect(installerFor(machine())?.file).toBe('ghul-cli-install.sh');
        expect(installerFor(machine({ platform: 'darwin', arch: 'arm64' }))?.file).toBe('ghul-cli-install.sh');
        expect(installerFor(machine({ platform: 'win32' }))?.file).toBe('ghul-cli-install.ps1');
    });

    it('has none for any other', () => {
        expect(installerFor(machine({ platform: 'darwin', arch: 'x64' }))).toBeNull();
        expect(installerFor(machine({ platform: 'freebsd' }))).toBeNull();
    });
});

describe('installerEnvironment', () => {
    it('gives the installer the editor\'s proxy, unless the environment has one', () => {
        expect(installerEnvironment({}, 'http://proxy:1').https_proxy).toBe('http://proxy:1');
        expect(installerEnvironment({ HTTPS_PROXY: 'http://own:2' }, 'http://proxy:1').https_proxy).toBeUndefined();
        expect(installerEnvironment({}, '').https_proxy).toBeUndefined();
    });

    it('has the installer refuse an archive with no checksum', () => {
        expect(installerEnvironment({}, null).GHUL_CLI_REQUIRE_CHECKSUM).toBe('1');
    });
});

describe('installTool', () => {
    let server: Server;
    let files: Map<string, string>;
    let base: string;
    let lines: string[];

    const INSTALLER = [
        '#!/bin/sh',
        'echo "installing, checksum required: $GHUL_CLI_REQUIRE_CHECKSUM"',
        'mkdir -p "$HOME/.local/bin"',
        'printf \'#!/bin/sh\\necho ghul 9.9.9\\n\' > "$HOME/.local/bin/ghul"',
        'chmod +x "$HOME/.local/bin/ghul"',
        ''
    ].join('\n');

    beforeEach(async () => {
        files = new Map();
        lines = [];

        server = createServer((request, response) => {
            const url = request.url!;

            if (url === '/releases/latest') {
                response.writeHead(302, { location: '/releases/tag/v9.9.9' }).end();
            } else if (url.startsWith('/download/')) {
                // GitHub redirects a release's files to where it stores them.
                response.writeHead(302, { location: url.replace('/download/', '/stored/') }).end();
            } else if (files.has(url)) {
                response.writeHead(200).end(files.get(url));
            } else {
                response.writeHead(404).end('not found');
            }
        });

        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => new Promise(resolve => server.close(resolve)));

    function publish(script: string, checksum = createHash('sha256').update(script).digest('hex')) {
        files.set('/stored/v9.9.9/ghul-cli-install.sh', script);
        files.set('/stored/v9.9.9/ghul-cli-install.sh.sha256', `${checksum}  ghul-cli-install.sh\n`);
    }

    const install = () => installTool(
        machine({
            env: {
                PATH: '/usr/bin:/bin', HOME: home,
                GHUL_CLI_LATEST: `${base}/releases/latest`, GHUL_CLI_RELEASES: `${base}/download`
            }
        }), null, line => lines.push(line));

    it('runs the latest release\'s installer and returns what it installed', async () => {
        publish(INSTALLER);

        expect(await install()).toEqual({
            command: join(home, '.local', 'bin', 'ghul'), missing_from_path: join(home, '.local', 'bin')
        });

        expect(lines).toContain('installing, checksum required: 1');
        expect(lines).toContain('ghul 9.9.9');
    });

    it('doesn\'t run an installer that its checksum doesn\'t match', async () => {
        publish(INSTALLER, '0'.repeat(64));

        await expect(install()).rejects.toThrow('sha256 mismatch');
        expect(findTool(null, machine())).toBeNull();
    });

    it('doesn\'t run an installer that has no checksum', async () => {
        publish(INSTALLER);
        files.delete('/stored/v9.9.9/ghul-cli-install.sh.sha256');

        await expect(install()).rejects.toThrow('status 404');
        expect(findTool(null, machine())).toBeNull();
    });

    it('reports what the installer said when it fails', async () => {
        publish('echo "ghul: fetching" >&2\necho "ghul: cannot fetch the archive" >&2\nexit 1\n');

        await expect(install()).rejects.toThrow('cannot fetch the archive');
    });

    it('reports a ghul that was installed and cannot start', async () => {
        publish(INSTALLER.replace('echo ghul 9.9.9', 'echo wrong C library >&2; exit 127'));

        await expect(install()).rejects.toThrow('doesn\'t run: wrong C library');
    });

    it('tells a missing connection apart from other failures', async () => {
        const failed = installTool(
            machine({ env: { PATH: '/usr/bin:/bin', HOME: home, GHUL_CLI_LATEST: 'http://127.0.0.1:1/latest' } }), null, () => { });

        await expect(failed).rejects.toBeInstanceOf(NoConnection);
    });
});
