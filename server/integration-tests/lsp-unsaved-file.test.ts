import { cpSync, existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { LspClient } from './lsp-client';

// A client that keeps its documents in memory, as a web page does, opens files
// that are never on disk. The analyser makes inlay hints only for the files it
// is told are open, so they show whether it was told about this one.

const SERVER_PATH = join(__dirname, '..', 'out', 'server.js');
const FIXTURE_ROOT = join(__dirname, 'fixtures', 'simple-project');

const UNSAVED_TEXT = `class Animal is
    init() is si
    speak() -> string;
si

class Cat: Animal is
    init() is super.init(); si
    speak() -> string => "meow";
si

mistake() is
    not_defined();
si
`;

describe('an open file that is not on disk, against a real compiler', () => {
    let root: string;
    let client: LspClient;

    beforeEach(() => {
        if (!existsSync(SERVER_PATH)) {
            throw new Error(`${SERVER_PATH} does not exist - build it first (npm run webpack)`);
        }

        root = mkdtempSync(join(tmpdir(), 'ghul-unsaved-'));
        cpSync(FIXTURE_ROOT, root, { recursive: true });
    });

    afterEach(async () => {
        await client?.dispose();
        rmSync(root, { recursive: true, force: true });
    });

    it('has inlay hints', async () => {
        client = new LspClient(SERVER_PATH, root);

        await client.request('initialize', {
            processId: process.pid,
            rootUri: `file://${root}`,
            workspaceFolders: [{ uri: `file://${root}`, name: 'fixture' }],
            capabilities: {
                window: { workDoneProgress: true },
                workspace: { didChangeWatchedFiles: { dynamicRegistration: true }, workspaceFolders: true },
            },
        });

        client.notify('initialized', {});

        const uri = `file://${root}/src/unsaved.ghul`;

        client.notify('textDocument/didOpen', {
            textDocument: { uri, languageId: 'ghul', version: 1, text: UNSAVED_TEXT },
        });

        // The analyser has been through the file once it reports the mistake.
        await client.waitForDiagnostics(uri, diagnostics => diagnostics.length > 0, 60000);

        const hints = await client.request('textDocument/inlayHint', {
            textDocument: { uri },
            range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
        });

        // The abstract method, and the one that overrides it.
        expect(hints.map((hint: any) => hint.position.line)).toEqual(expect.arrayContaining([2, 7]));
    });
});
