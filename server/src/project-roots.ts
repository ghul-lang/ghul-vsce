import { readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

import { globSync } from 'glob';

import { log } from './log';
import { coveredBySources, isManifestProject, MANIFEST, manifestKind, manifestSources } from './manifest-project';
import { isTestRoot } from './test-root';

// What a directory is to the extension. A project is analysed; a workspace
// owns no sources and lists the projects under it; a collection owns no
// sources and holds independent programs that are not analysed as one.
export type RootKind = 'project' | 'workspace' | 'collection';

// Directories the scan does not enter: build output, dependencies and version
// control, none of which holds a project the user is working on.
const IGNORED_DIRECTORIES = new Set(['bin', 'obj', 'out', 'node_modules']);

// Stops a scan of a very large tree, such as a home directory opened by
// mistake, from walking all of it.
const MAX_DIRECTORIES_VISITED = 50000;

export interface DiscoveredRoots {
    // How the folder itself was classified: a project is analysed as one, a
    // workspace or a collection is not a project, and 'none' is a folder with
    // no marker, which is not one either.
    self: RootKind | 'none';

    // Every project found under the folder, not including the folder itself.
    projects: string[];

    // Every collection found, which may include the folder itself.
    collections: string[];
}

interface Classified {
    kind: RootKind;
    members: string[];
}

// The kind a directory's marker gives it, or null when it has none. A
// directory holding a .ghulproj is a .ghulproj project whether or not it also
// holds a manifest, as isManifestProject decides. An unreadable manifest is a
// project: the ghul tool reports what is wrong with it, better than this can.
export function classify(directory: string): Classified | null {
    let entries: string[];

    try {
        entries = readdirSync(directory);
    } catch {
        return null;
    }

    if (entries.some(e => e.endsWith('.ghulproj'))) {
        return { kind: 'project', members: [] };
    }

    if (entries.includes(MANIFEST)) {
        return manifestKind(directory);
    }

    return null;
}

// A folder opened that holds a test's settings is that test's project.
function isOpenedAsProject(directory: string): boolean {
    return isTestRoot(directory);
}

// The directories a workspace's members name: each entry is a path or a glob
// relative to the workspace, and only directories count.
export function expandMembers(workspace: string, members: string[]): string[] {
    let found = new Set<string>();

    for (let member of members) {
        let pattern = member.replace(/\\/g, '/');

        try {
            for (let match of globSync(pattern, { cwd: workspace, absolute: true, ignore: ['**/node_modules/**'] })) {
                try {
                    if (statSync(match).isDirectory()) {
                        found.add(match);
                    }
                } catch {
                    // vanished between the glob and the stat
                }
            }
        } catch (e) {
            log(`could not expand workspace member ${member}: ${e}`);
        }
    }

    return Array.from(found).sort();
}

// Finds where analysers belong under an open folder, without descending into
// anything that is not part of one project: a collection is recorded and left
// alone, and a workspace's members replace a scan of what it holds.
//
// The folder itself is never returned as a project unless it is one: a
// workspace and a folder with no marker own no sources, so they get no
// analyser of their own.
//
// Where `prefer_manifest` says to take a folder's manifest even beside a
// .ghulproj, as the `ghul.projectFile` setting `manifest` does, a nested
// project under it whose directory the manifest's own source globs cover is
// part of the folder's project, not a project of its own.
//
// `opened_as_project` makes the folder a project of its own whatever it
// holds, as a host that names the compiler for it asks.
export function discoverRoots(folder: string, prefer_manifest: boolean = false, opened_as_project: boolean = false): DiscoveredRoots {
    let own = classify(folder);

    let result: DiscoveredRoots = { self: 'none', projects: [], collections: [] };

    if (own?.kind === 'collection') {
        result.self = 'collection';
        result.collections.push(folder);

        return result;
    }

    if (own?.kind === 'workspace') {
        result.self = 'workspace';
        result.projects.push(...expandMembers(folder, own.members));

        return result;
    }

    if (own?.kind === 'project' || opened_as_project || isOpenedAsProject(folder)) {
        result.self = 'project';
    }

    let absorbing = prefer_manifest && result.self === 'project' && isManifestProject(folder, true)
        ? manifestSources(folder)
        : [];

    scan(folder, result, absorbing);

    return result;
}

// Every project and collection strictly under `start`. A project is scanned
// through, since a nested project is a project of its own; a collection is not
// entered.
function scan(start: string, result: DiscoveredRoots, absorbing: string[] = []) {
    let visited = 0;
    let stack: string[] = [start];

    while (stack.length > 0) {
        let directory = stack.pop()!;

        let children: string[];

        try {
            children = readdirSync(directory, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
                .map(entry => entry.name)
                .filter(name => !name.startsWith('.') && !IGNORED_DIRECTORIES.has(name))
                .sort();
        } catch {
            continue;
        }

        for (let name of children) {
            if (++visited > MAX_DIRECTORIES_VISITED) {
                log(`stopped looking for ghūl projects under ${start} after ${MAX_DIRECTORIES_VISITED} directories`);
                return;
            }

            let child = join(directory, name);
            let found = classify(child);

            if (found?.kind === 'collection') {
                result.collections.push(child);
                continue;
            }

            if (found?.kind === 'workspace') {
                result.projects.push(...expandMembers(child, found.members));
                continue;
            }

            if (found?.kind === 'project') {
                if (absorbing.length && coveredBySources(relative(start, child), absorbing)) {
                    log(`${child} is part of the project ${join(start, MANIFEST)} describes, which covers its sources`);
                    stack.push(child);
                    continue;
                }

                result.projects.push(child);
            }

            stack.push(child);
        }
    }
}

// The directories strictly under `root` that belong to some other root, as
// globs relative to `root` that exclude their contents from root's own
// sources. Only the outermost of any nested group is needed, since excluding
// a directory excludes everything below it.
export function boundaryExcludes(root: string, others: Iterable<string>): string[] {
    let inside: string[] = [];

    for (let other of others) {
        let path = relative(root, other).replace(/\\/g, '/');

        if (path === '' || path.startsWith('..') || /^[A-Za-z]:/.test(path)) {
            continue;
        }

        inside.push(path);
    }

    inside.sort();

    let outermost: string[] = [];

    for (let path of inside) {
        if (!outermost.some(parent => path === parent || path.startsWith(parent + '/'))) {
            outermost.push(path);
        }
    }

    return outermost.map(path => `${path}/**`);
}

// The `excludes` of boundaryExcludes that apply to a project with these
// source patterns. A pattern that names a nested project's directory, or one
// inside it, asks for those files on purpose, and the build compiles them. A
// pattern that only reaches them through a wildcard further out doesn't.
export function boundariesFor(excludes: string[], sources: string[]): string[] {
    let named = sources.map(pattern => {
        let parts = pattern.replace(/\\/g, '/').split('/').filter(part => part !== '.');
        let wildcard = parts.findIndex(part => /[*?[{]/.test(part));

        return `${parts.slice(0, wildcard < 0 ? undefined : wildcard).join('/')}/`;
    });

    return excludes.filter(exclude => {
        let directory = exclude.slice(0, -'**'.length);

        return !named.some(name => name.startsWith(directory));
    });
}
