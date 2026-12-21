import { DidChangeWatchedFilesParams, FileChangeType, TextDocuments } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { debounce } from "throttle-debounce";
import type { debounce as Debounced } from "throttle-debounce";

import { normalizeFileUri } from "./normalize-file-uri";
import { EditQueue } from "./edit-queue";
import { LOCKFILE, MANIFEST } from "./manifest-project";

import { log } from "console";
import { minimatch } from 'minimatch';
import { readFileSync } from "fs";
import { posix } from "path";

// A project's glob made absolute under the workspace root, in the form the
// tracker matches file paths against. minimatch reads a `.` segment as a
// literal path segment, so the join is normalised: `./**/*.ghul`, the default
// for a project with no .ghulproj, would otherwise match no file at all. A glob
// that is already absolute is kept as it is.
export function rootedGlob(workspace_root: string, glob: string): string {
    const root = workspace_root.replace(/\\/g, "/");
    const pattern = glob.replace(/\\/g, "/");

    if (pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern)) {
        return posix.normalize(pattern);
    }

    return posix.normalize(`${root}/${pattern}`);
}

// The path of the file a URI names, where a project's globs, made absolute by
// rootedGlob, take it as one of its sources, and null otherwise. It asks about
// the name alone: the file need not exist.
export function sourceFilePath(uri: string, globs: string[], exclude_globs: string[]): string | null {
    const parsed_uri = URI.parse(uri);

    if (parsed_uri.scheme != "file" || !parsed_uri.fsPath) {
        return null;
    }

    const path = parsed_uri.fsPath.replace(/\\/g, "/");

    if (
        globs.some(glob => minimatch(path, glob)) &&
        !exclude_globs.some(glob => minimatch(path, glob))
    ) {
        return parsed_uri.fsPath;
    }

    return null;
}

// A file that changes what a project's analyser is started with: its project
// file or manifest and the lock file beside it, a test's test.json, the MSBuild
// props files around it, and the .NET tool manifest that pins the compiler.
export const PROJECT_FILE = new RegExp(
    `(^|/)([^/]+\\.ghulproj|Directory\\.(Build|Packages)\\.props|dotnet-tools\\.json|test\\.json|` +
    `${MANIFEST.replace(/\./g, '\\.')}|${LOCKFILE.replace(/\./g, '\\.')})$`
);

// Minimal contract DocumentChangeTracker needs from its owning workspace.
// Declared structurally to avoid an import cycle with WorkspaceContext.
export interface ReinitializableWorkspace {
    reinitialize(): void;
}

export class DocumentChangeTracker {
    workspace: ReinitializableWorkspace;
    edit_queue: EditQueue;
    globs: string[];
    exclude_globs: string[];
    documents: TextDocuments<TextDocument>;
    missing_assemblies: Set<string>;

    private debounced_reinitialize: Debounced<() => void>;

    constructor(
        workspace: ReinitializableWorkspace,
        edit_queue: EditQueue,
        globs: string[],
        documents: TextDocuments<TextDocument>,
        missing_assemblies: string[] = [],
        exclude_globs: string[] = []
    ) {
        this.workspace = workspace;
        this.edit_queue = edit_queue;
        this.globs = globs;
        this.exclude_globs = exclude_globs;
        this.documents = documents;
        this.missing_assemblies = new Set(
            missing_assemblies.map(assembly => assembly.replace(/\\/g, '/'))
        );

        // Per-instance: with multi-workspace, each workspace runs its own
        // debounce so a save in one folder cannot rate-limit a save in
        // another.
        this.debounced_reinitialize = debounce(5000, () => { this.workspace.reinitialize(); });
    }

    // Drops any re-initialization this tracker has pending. Called when the
    // workspace replaces the tracker: the run that replaced it has already
    // read everything the pending one would have re-read, so letting it fire
    // afterwards repeats the whole setup for a change that has been picked up.
    dispose() {
        this.debounced_reinitialize.cancel();
    }

    onDidChangeWatchedFiles(params: DidChangeWatchedFilesParams) {
        if (!params?.changes) {
            return;
        }

        for (let c of params.changes) {
            if (PROJECT_FILE.test(c.uri)) {
                log("project file changed: " + c.uri);

                this.debounced_reinitialize();

                return;
            } else if(c.uri.endsWith(".block-compiler")) {
                log("compiler block requested: " + c.uri);

                this.workspace.reinitialize();
            } else if (this.isMissingAssembly(c.uri)) {
                log("referenced assembly appeared: " + c.uri);

                this.debounced_reinitialize();

                return;
            }

            let fn = this.tryGetValidSourceFile(c.uri);

            if (!fn) {
                continue;
            }

            let uri = normalizeFileUri(c.uri);

            if(c.type == FileChangeType.Deleted) {
                log("source file deleted: '", uri, "', clearing in memory");

                this.edit_queue.queueEdit3(uri, null, "");
            } else if(c.type == FileChangeType.Created || c.type == FileChangeType.Changed) {
                // A file open in an editor is tracked through textDocument
                // sync; its buffer — not the file on disk — is the source of
                // truth. Re-reading the saved file here could clobber unsaved
                // edits, so leave open files to the sync path and only reload
                // closed files (e.g. those rewritten by a git pull).
                if (this.isOpenInEditor(uri)) {
                    continue;
                }

                log("source file changed on disk: '", uri, "', reloading from file contents");

                let file_contents = readFileSync(fn, "utf8");

                this.edit_queue.queueEdit3(uri, null, file_contents);
            }
        }
    }

    // A reference the analyser started without. Matched on the resolved path
    // rather than a suffix: an assembly of the same name built elsewhere in
    // the tree is a different file and must not count.
    isMissingAssembly(uri: string) {
        if (!this.missing_assemblies.size) {
            return false;
        }

        let parsed = URI.parse(uri);

        if (parsed.scheme != "file" || !parsed.fsPath) {
            return false;
        }

        return this.missing_assemblies.has(parsed.fsPath.replace(/\\/g, "/"));
    }

    isOpenInEditor(uri: string) {
        for (let document of this.documents.all()) {
            if (normalizeFileUri(document.uri) == uri) {
                return true;
            }
        }

        return false;
    }

    tryGetValidSourceFile(uri: string) {
        return sourceFilePath(uri, this.globs, this.exclude_globs);
    }
}
