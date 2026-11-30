import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { LspClient } from './lsp-client';

// A wasm or llvm build compiles the runtime from source, out of the ghul
// tool's library cache, which is outside every folder the editor has open.
// Definition on a runtime name lands in that cache, and the analyser of the
// project it was reached from answers there.
//
// Needs the real ghul command-line tool on the PATH, which fetches the
// runtime and the compiler on first use; skipped where there is none.

const SERVER_PATH = join(__dirname, '..', 'out', 'server.js');
const FIXTURE_ROOT = join(__dirname, 'fixtures', 'cli-library-project');
const SOURCE_PATH = join(FIXTURE_ROOT, 'src', 'main.ghul');

const has_ghul = spawnSync('ghul', ['version']).status === 0;

function withDiagnostics<T>(promise: Promise<T>, client: LspClient, step: string, ms: number): Promise<T> {
    return Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(
            () => reject(new Error(
                `${step} did not resolve within ${ms}ms.\n` +
                `logs:\n${client.logMessages.join('\n')}\n` +
                `stderr:\n${client.stderr.join('')}`
            )),
            ms
        ).unref()),
    ]);
}

function asFileUri(uri: string): string {
    return uri.startsWith('/') ? pathToFileURL(uri).toString() : uri;
}

function firstLocation(result: any): any {
    return Array.isArray(result) ? result[0] : result;
}

(has_ghul ? describe : describe.skip)('library source reached from a ghul-project.json project', () => {
    beforeAll(() => {
        if (!existsSync(SERVER_PATH)) {
            throw new Error(
                `${SERVER_PATH} does not exist — build it first: ` +
                `npm run genversion && webpack --mode production --config ./server/webpack.config.js`
            );
        }
    });

    let client: LspClient;

    afterEach(async () => {
        await client?.dispose();
    });

    it('answers hover and definition in a runtime file that definition led to', async () => {
        client = new LspClient(SERVER_PATH, FIXTURE_ROOT);

        const uri = 'file://' + SOURCE_PATH;

        await withDiagnostics(client.request('initialize', {
            processId: process.pid,
            rootUri: 'file://' + FIXTURE_ROOT,
            workspaceFolders: [{ uri: 'file://' + FIXTURE_ROOT, name: 'fixture' }],
            capabilities: {
                window: { workDoneProgress: true },
                workspace: {
                    didChangeWatchedFiles: { dynamicRegistration: true },
                    workspaceFolders: true,
                },
            },
        }), client, 'initialize', 30000);

        client.notify('initialized', {});

        const text = readFileSync(SOURCE_PATH, 'utf8');

        client.notify('textDocument/didOpen', {
            textDocument: { uri, languageId: 'ghul', version: 1, text },
        });

        const line = text.split('\n').findIndex(l => l.includes('Pipes.map('));
        const character = text.split('\n')[line].indexOf('map(');

        // Answered once the analyser has compiled the project, which on a
        // first run includes fetching the runtime and the compiler.
        let definition: any = null;

        for (let attempt = 0; attempt < 60 && !definition; attempt++) {
            definition = firstLocation(await withDiagnostics(
                client.request('textDocument/definition', { textDocument: { uri }, position: { line, character } }),
                client, 'definition in the project', 60000));

            if (!definition) {
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }

        expect(definition?.uri).toMatch(/\.ghul$/);

        // A location names its file by path, which an editor reads as a file
        // URI, and the editor then names the file it opens by that URI.
        const library_uri = asFileUri(definition.uri);
        const library_path = fileURLToPath(library_uri);

        expect(library_path.startsWith(FIXTURE_ROOT)).toBe(false);

        client.notify('textDocument/didOpen', {
            textDocument: { uri: library_uri, languageId: 'ghul', version: 1, text: readFileSync(library_path, 'utf8') },
        });

        const position = definition.range.start;

        const hover = await withDiagnostics(
            client.request('textDocument/hover', { textDocument: { uri: library_uri }, position }),
            client, 'hover in the library file', 60000) as any;

        expect(JSON.stringify(hover?.contents ?? null)).toContain('map');

        // On to a type the declaration names, declared in another file.
        const library_line = readFileSync(library_path, 'utf8').split('\n')[position.line];
        const named = { line: position.line, character: library_line.indexOf('Iterable', position.character) };

        expect(named.character).toBeGreaterThan(position.character);

        const again = firstLocation(await withDiagnostics(
            client.request('textDocument/definition', { textDocument: { uri: library_uri }, position: named }),
            client, 'definition in the library file', 60000));

        expect(again?.uri).toMatch(/\.ghul$/);
        expect(asFileUri(again.uri)).not.toBe(library_uri);
    });
});
