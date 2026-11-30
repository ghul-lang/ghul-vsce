import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

import { ExtensionState, Use } from '../src/extension-state';

// A WorkspaceContext stands up a compiler's worth of machinery, so the
// registry is exercised against one that only remembers what it was told.
jest.mock('../src/workspace-context', () => ({
    WorkspaceContext: jest.fn().mockImplementation((workspace_root: string) => {
        const context: any = {
            workspace_root,
            started: false,
            boundary_excludes: [] as string[],
            client_supports_configuration: false,
            response_handler: {},
            server_manager: { isAlive: () => context.started },
            edit_queue: { queueEdit: jest.fn() },
            on_library_files: null,
            claimsSourceFile: () => true,
            initializeDetached: jest.fn(() => { context.started = true; }),
            reinitialize: jest.fn(),
            dispose: jest.fn(),
        };

        return context;
    }),
}));

// The open folder, holding the projects.
let root: string;

// Somewhere outside it, standing in for the ghul tool's library cache or a
// library a manifest names by a path outside the folder.
let elsewhere: string;

function project(relative: string) {
    const path = join(root, relative, 'ghul-project.json');

    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{ "name": "p" }');
}

function library(relative: string, read_only: boolean = false): string {
    const path = join(elsewhere, relative);

    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'namespace L is si\n');

    if (read_only) {
        chmodSync(path, 0o444);
    }

    return path;
}

function uri(path: string): string {
    return pathToFileURL(path).toString();
}

function context(state: ExtensionState, relative: string): any {
    return state.allWorkspaces().find(c => c.workspace_root === join(root, relative));
}

// What a project's configuration says it compiles in, as WorkspaceContext
// reports it once its response file is read.
function compiles(state: ExtensionState, relative: string, files: string[]) {
    context(state, relative).on_library_files(files);
}

function change(path: string): any {
    return { document: { uri: uri(path) } };
}

describe('ExtensionState library source files', () => {
    let state: ExtensionState;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'ghul-library-root-'));
        elsewhere = mkdtempSync(join(tmpdir(), 'ghul-library-elsewhere-'));
        state = ExtensionState.getInstance();
        state.reset();
        (state as any).connection = { window: { showInformationMessage: jest.fn() } };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        state.reset();
        rmSync(root, { recursive: true, force: true });
        rmSync(elsewhere, { recursive: true, force: true });
    });

    it('routes a file outside every open folder to the project that compiles it in', () => {
        project('app');
        state.addFolder(root);

        const file = library('runtime/src/pipes.ghul');

        state.getWorkspaceForUri(uri(join(root, 'app/src/main.ghul')));
        compiles(state, 'app', [file]);

        expect(state.getWorkspaceForUri(uri(file))?.workspace_root).toBe(join(root, 'app'));
        expect(state.describeRoute(uri(file))).toBe(`library:${join(root, 'app')}`);
    });

    it('routes nothing for a file outside every folder that no project compiles', () => {
        project('app');
        state.addFolder(root);

        state.getWorkspaceForUri(uri(join(root, 'app/src/main.ghul')));
        compiles(state, 'app', [library('runtime/src/pipes.ghul')]);

        expect(state.getWorkspaceForUri(uri(library('other/src/other.ghul')))).toBeNull();
    });

    it('routes a file two projects compile to the one used most recently', () => {
        project('a');
        project('b');
        state.addFolder(root);

        const file = library('runtime/src/pipes.ghul');

        // Each use is a millisecond after the last, so none tie.
        let now = 1000;
        jest.spyOn(Date, 'now').mockImplementation(() => now++);

        state.getWorkspaceForUri(uri(join(root, 'a/src/main.ghul')));
        state.getWorkspaceForUri(uri(join(root, 'b/src/main.ghul')));
        compiles(state, 'a', [file]);
        compiles(state, 'b', [file]);

        state.getWorkspaceForUri(uri(join(root, 'a/src/main.ghul')));

        expect(state.getWorkspaceForUri(uri(file))?.workspace_root).toBe(join(root, 'a'));

        state.getWorkspaceForUri(uri(join(root, 'b/src/main.ghul')));

        expect(state.getWorkspaceForUri(uri(file))?.workspace_root).toBe(join(root, 'b'));
    });

    it('starts again a project stopped to make room, when a library file it compiles is asked about', () => {
        project('a');
        project('b');
        state.addFolder(root);
        state.setMaxAnalysers(1);
        state.setVisibleDocuments([]);

        const file = library('runtime/src/pipes.ghul');

        state.getWorkspaceForUri(uri(join(root, 'a/src/main.ghul')));
        compiles(state, 'a', [file]);

        state.getWorkspaceForUri(uri(join(root, 'b/src/main.ghul')));

        expect(context(state, 'a')).toBeUndefined();

        const workspace = state.getWorkspaceForUri(uri(file));

        expect(workspace?.workspace_root).toBe(join(root, 'a'));
        expect(workspace?.started).toBe(true);
    });

    it('does not start a stopped project for a library file only watched', () => {
        project('a');
        project('b');
        state.addFolder(root);
        state.setMaxAnalysers(1);
        state.setVisibleDocuments([]);

        const file = library('runtime/src/pipes.ghul');

        state.getWorkspaceForUri(uri(join(root, 'a/src/main.ghul')));
        compiles(state, 'a', [file]);
        state.getWorkspaceForUri(uri(join(root, 'b/src/main.ghul')));

        expect(state.getWorkspaceForUri(uri(file), Use.WATCH)).toBeNull();
        expect(context(state, 'a')).toBeUndefined();
    });

    it('forgets what a project compiles when the folder holding it closes', () => {
        project('app');
        state.addFolder(root);

        const file = library('runtime/src/pipes.ghul');

        state.getWorkspaceForUri(uri(join(root, 'app/src/main.ghul')));
        compiles(state, 'app', [file]);

        state.removeFolder(root);

        expect(state.getWorkspaceForUri(uri(file))).toBeNull();
    });

    it('does not pass on the text of a library file that cannot be written', () => {
        project('app');
        state.addFolder(root);

        const file = library('runtime/src/pipes.ghul', true);

        state.getWorkspaceForUri(uri(join(root, 'app/src/main.ghul')));
        compiles(state, 'app', [file]);

        state.routeContentChange(change(file), false);
        state.routeContentChange(change(file), true);

        expect(context(state, 'app').edit_queue.queueEdit).not.toHaveBeenCalled();
    });

    it('passes on the text of a library file that can be written', () => {
        project('app');
        state.addFolder(root);

        const file = library('lib/src/lib.ghul');

        state.getWorkspaceForUri(uri(join(root, 'app/src/main.ghul')));
        compiles(state, 'app', [file]);

        state.routeContentChange(change(file), false);

        expect(context(state, 'app').edit_queue.queueEdit).toHaveBeenCalledTimes(1);
    });

    it('still passes on the text of the project\'s own sources', () => {
        project('app');
        state.addFolder(root);

        const own = join(root, 'app/src/main.ghul');

        state.getWorkspaceForUri(uri(own));
        compiles(state, 'app', [library('runtime/src/pipes.ghul', true)]);

        state.routeContentChange(change(own), false);

        expect(context(state, 'app').edit_queue.queueEdit).toHaveBeenCalledTimes(1);
    });
});
