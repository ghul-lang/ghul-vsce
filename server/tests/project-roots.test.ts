import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { boundariesFor, boundaryExcludes, classify, discoverRoots } from '../src/project-roots';

let root: string;

function write(relative: string, text: string = '') {
    const path = join(root, relative);

    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
}

function project(relative: string) {
    write(join(relative, 'ghul-project.json'), '{ "name": "p" }');
}

function relativeTo(paths: string[]): string[] {
    return paths.map(p => p.slice(root.length + 1)).sort();
}

describe('classify', () => {
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ghul-roots-')); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it('answers null for a directory with no marker', () => {
        expect(classify(root)).toBeNull();
    });

    it('reads a .ghulproj as a project, even beside a manifest', () => {
        write('a.ghulproj', '<Project />');
        write('ghul-project.json', '{ "kind": "collection" }');

        expect(classify(root)?.kind).toBe('project');
    });

    it('reads a manifest with no kind, and one that cannot be read, as a project', () => {
        write('ghul-project.json', '{ "name": "p" }');
        expect(classify(root)?.kind).toBe('project');

        write('ghul-project.json', '{ not json');
        expect(classify(root)?.kind).toBe('project');
    });

    it('reads the kinds a manifest can carry, with comments and trailing commas', () => {
        write('ghul-project.json', '{ // note\n "kind": "workspace", "members": ["a", "b/*",], }');
        expect(classify(root)).toEqual({ kind: 'workspace', members: ['a', 'b/*'] });

        write('ghul-project.json', '{ "kind": "collection" }');
        expect(classify(root)?.kind).toBe('collection');
    });
});

describe('discoverRoots', () => {
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ghul-roots-')); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it('finds several projects under a bare repository folder, which is not a root itself', () => {
        project('cli');
        project('tools/lint');
        write('docs/readme.md');

        const found = discoverRoots(root);

        expect(found.self).toBe('none');
        expect(relativeTo(found.projects)).toEqual(['cli', 'tools/lint']);
        expect(found.collections).toEqual([]);
    });

    it('is a project itself with no marker when it is opened as one', () => {
        const found = discoverRoots(root, false, true);

        expect(found.self).toBe('project');
        expect(discoverRoots(root).self).toBe('none');
    });

    it('is a project itself when its own marker says so, and still finds the projects nested in it', () => {
        project('.');
        project('unit-tests');

        const found = discoverRoots(root);

        expect(found.self).toBe('project');
        expect(relativeTo(found.projects)).toEqual(['unit-tests']);
    });

    // ghul.projectFile manifest: the folder's manifest covers wasm/ and
    // llvm/, so their own .ghulproj files are part of it; unit-tests/ is not.
    it('takes a nested project the preferred manifest covers as part of it', () => {
        write('ghul.ghulproj', '<Project />');
        write('ghul-project.json', '{ "name": "ghul", "sources": ["src/**/*.ghul", "wasm/src/**/*.ghul", "llvm/src/**/*.ghul"] }');
        write('wasm/wasm.ghulproj', '<Project />');
        write('llvm/llvm.ghulproj', '<Project />');
        write('unit-tests/unit-tests.ghulproj', '<Project />');

        expect(relativeTo(discoverRoots(root, true).projects)).toEqual(['unit-tests']);
        expect(relativeTo(discoverRoots(root, false).projects)).toEqual(['llvm', 'unit-tests', 'wasm']);
    });

    it('does not take a folder with only a ghul.json for a project', () => {
        write('ghul.json', '{}');

        expect(discoverRoots(root).self).not.toBe('project');
    });

    it('takes a workspace manifest\'s members and does not scan', () => {
        write('ghul-project.json', '{ "kind": "workspace", "members": ["cli", "tools/*"] }');
        project('cli');
        project('tools/a');
        project('tools/b');
        project('other');

        const found = discoverRoots(root);

        expect(found.self).toBe('workspace');
        expect(relativeTo(found.projects)).toEqual(['cli', 'tools/a', 'tools/b']);
    });

    it('records a collection and does not descend into it', () => {
        write('tests/ghul-project.json', '{ "kind": "collection" }');
        project('tests/one');
        project('tests/two');
        project('src');

        const found = discoverRoots(root);

        expect(relativeTo(found.collections)).toEqual(['tests']);
        expect(relativeTo(found.projects)).toEqual(['src']);
    });

    it('is a collection itself when its own manifest says so, with nothing else found', () => {
        write('ghul-project.json', '{ "kind": "collection" }');
        project('one');

        const found = discoverRoots(root);

        expect(found.self).toBe('collection');
        expect(found.collections).toEqual([root]);
        expect(found.projects).toEqual([]);
    });

    it('does not enter build output, dependencies or hidden directories', () => {
        project('bin/hidden');
        project('obj/hidden');
        project('node_modules/dep');
        project('.git/x');
        project('real');

        expect(relativeTo(discoverRoots(root).projects)).toEqual(['real']);
    });
});

describe('boundaryExcludes', () => {
    it('excludes the roots inside a root and ignores the rest', () => {
        expect(boundaryExcludes('/r', ['/r', '/r/tests', '/elsewhere', '/r2/x'])).toEqual(['tests/**']);
    });

    it('keeps only the outermost of a nested group', () => {
        expect(boundaryExcludes('/r', ['/r/tests/a', '/r/tests', '/r/tools'])).toEqual(['tests/**', 'tools/**']);
    });

    it('does not mistake a sibling with a shared prefix for a nested root', () => {
        expect(boundaryExcludes('/r/a', ['/r/ab'])).toEqual([]);
    });
});

describe('boundariesFor', () => {
    const excludes = ['machine/x/**', 'tests/**'];

    it('lets in a nested project\'s files that the sources name', () => {
        expect(boundariesFor(excludes, ['src/*.ghul', 'machine/x/common/*.ghul'])).toEqual(['tests/**']);
        expect(boundariesFor(excludes, ['./tests/**/*.ghul'])).toEqual(['machine/x/**']);
        expect(boundariesFor(excludes, ['tests/one.ghul'])).toEqual(['machine/x/**']);
    });

    it('keeps out the ones that only a wildcard further out reaches', () => {
        expect(boundariesFor(excludes, ['**/*.ghul', 'machine/**/*.ghul', '*/x/*.ghul', 'tests2/*.ghul'])).toEqual(excludes);
    });
});
