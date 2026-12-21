import { FileChangeType } from 'vscode-languageserver';

import { ExtensionState } from '../src/extension-state';

// ExtensionState now owns the workspace registry only — the LSP Connection
// and per-workspace state (compiler child, watchdog, response handler) live
// on WorkspaceContext. These tests cover the registry + URI router; the
// connect() bootstrap and per-workspace lifecycle are exercised in
// integration testing rather than here.

describe('ExtensionState registry', () => {
    beforeEach(() => {
        ExtensionState.getInstance().reset();
    });

    afterEach(() => {
        ExtensionState.getInstance().reset();
    });

    it('getInstance returns the same instance on subsequent calls', () => {
        expect(ExtensionState.getInstance()).toBe(ExtensionState.getInstance());
    });

    it('allWorkspaces returns an empty list when nothing is registered', () => {
        expect(ExtensionState.getInstance().allWorkspaces()).toEqual([]);
    });

    it('defaultWorkspace returns null when nothing is registered', () => {
        expect(ExtensionState.getInstance().defaultWorkspace()).toBeNull();
    });

    it('getWorkspaceForUri returns null when nothing is registered', () => {
        expect(
            ExtensionState.getInstance().getWorkspaceForUri('file:///some/file.ghul')
        ).toBeNull();
    });

    // A workspace stands in for a registered WorkspaceContext: the router
    // reads its root and asks whether the project's sources include the file,
    // and constructing a real one would start a compiler.
    function registerFake(workspace_root: string, sources: string[] | null) {
        const fake = {
            workspace_root,
            claimsSourceFile: (uri: string) =>
                sources == null || sources.some(source => uri.endsWith(source))
        };

        (ExtensionState.getInstance() as any).workspaces.set(workspace_root, fake);

        return fake;
    }

    // A project file is none of a project's sources, so it is routed to the
    // projects it configures: the one in its directory and those below it.
    describe('project file changes', () => {
        function registerWatching(workspace_root: string) {
            const fake = registerFake(workspace_root, [`${workspace_root}/src/a.ghul`]) as any;

            fake.document_change_tracker = { onDidChangeWatchedFiles: jest.fn() };

            return fake;
        }

        function change(uri: string, type: FileChangeType = FileChangeType.Changed) {
            ExtensionState.getInstance().onDidChangeWatchedFiles({ changes: [{ uri, type }] });
        }

        const delivered = (fake: any) => fake.document_change_tracker.onDidChangeWatchedFiles.mock.calls
            .map((call: any[]) => call[0].changes[0].uri);

        it.each([
            ['ghul-project.json'],
            ['ghul-project.lock.json'],
            ['main.ghulproj'],
            ['test.json'],
            ['Directory.Build.props'],
            ['.config/dotnet-tools.json'],
        ])('a change to the project\'s %s reaches its tracker', file => {
            const project = registerWatching('/w/main');

            change(`file:///w/main/${file}`);

            expect(delivered(project)).toEqual([`file:///w/main/${file}`]);
        });

        it.each([
            [FileChangeType.Created],
            [FileChangeType.Changed],
            [FileChangeType.Deleted],
        ] as [FileChangeType][])('a manifest created, changed or deleted reaches the tracker (type %s)', type => {
            const project = registerWatching('/w/main');

            change('file:///w/main/ghul-project.json', type);

            expect(project.document_change_tracker.onDidChangeWatchedFiles)
                .toHaveBeenCalledWith({ changes: [{ uri: 'file:///w/main/ghul-project.json', type }] });
        });

        it('a props file above two projects reaches both, and a sibling outside it neither', () => {
            const app = registerWatching('/w/repo/app');
            const tests = registerWatching('/w/repo/app/unit-tests');
            const other = registerWatching('/w/other');

            change('file:///w/repo/Directory.Build.props');

            expect(delivered(app)).toEqual(['file:///w/repo/Directory.Build.props']);
            expect(delivered(tests)).toEqual(['file:///w/repo/Directory.Build.props']);
            expect(delivered(other)).toEqual([]);
        });

        it('a nested project\'s manifest reaches that project, not the one around it', () => {
            const outer = registerWatching('/w/main');
            const inner = registerWatching('/w/main/tests/case');

            change('file:///w/main/tests/case/test.json');

            expect(delivered(inner)).toEqual(['file:///w/main/tests/case/test.json']);
            expect(delivered(outer)).toEqual([]);
        });

        it('a folder with both a .ghulproj and a ghul-project.json is told about either', () => {
            const project = registerWatching('/w/main');

            change('file:///w/main/main.ghulproj');
            change('file:///w/main/ghul-project.json');

            expect(delivered(project)).toEqual(['file:///w/main/main.ghulproj', 'file:///w/main/ghul-project.json']);
        });

        it('a source file still goes only to the project that compiles it', () => {
            const outer = registerWatching('/w/main');
            const inner = registerWatching('/w/main/unit-tests');

            change('file:///w/main/unit-tests/src/a.ghul');

            expect(delivered(inner)).toEqual(['file:///w/main/unit-tests/src/a.ghul']);
            expect(delivered(outer)).toEqual([]);
        });
    });

    it('routes a file to the nested project whose sources include it', () => {
        const outer = registerFake('/w/main', ['/w/main/src/a.ghul']);
        const inner = registerFake('/w/main/unit-tests', ['/w/main/unit-tests/src/t.ghul']);

        expect(
            ExtensionState.getInstance()
                .getWorkspaceForUri('file:///w/main/unit-tests/src/t.ghul')
        ).toBe(inner);

        expect(
            ExtensionState.getInstance().getWorkspaceForUri('file:///w/main/src/a.ghul')
        ).toBe(outer);
    });

    it('does not route a file the containing project does not compile', () => {
        registerFake('/w/main', ['/w/main/src/a.ghul']);

        expect(
            ExtensionState.getInstance()
                .getWorkspaceForUri('file:///w/main/unit-tests/src/t.ghul')
        ).toBeNull();
    });

    it('routes by containing folder while a project has no resolved sources', () => {
        const outer = registerFake('/w/main', null);

        expect(
            ExtensionState.getInstance()
                .getWorkspaceForUri('file:///w/main/anything.ghul')
        ).toBe(outer);
    });

    it('getWorkspaceForUri returns null for malformed URIs', () => {
        // A junk string with no parseable scheme: vscode-uri returns an empty
        // fsPath, which the router treats as "no owning workspace" rather than
        // routing arbitrarily.
        expect(
            ExtensionState.getInstance().getWorkspaceForUri('not a uri')
        ).toBeNull();
    });
});
