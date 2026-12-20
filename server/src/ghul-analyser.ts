import {
	readFileSync
} from 'fs';

import { URL, pathToFileURL, fileURLToPath } from 'url';

import { globSync } from 'glob';

import { TextDocuments } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';

import { GhulConfig } from './ghul-config';

import { ConfigEventEmitter } from './config-event-emitter';

import { ServerEventEmitter } from './server-event-emitter';
import { EditQueue } from './edit-queue';
import { normalizeFileUri } from './normalize-file-uri';
import { rootedGlob, sourceFilePath } from './document-change-tracker';

export class GhulAnalyser {
    server_event_emitter: ServerEventEmitter;

    workspace_root: string;
    edit_queue: EditQueue;
    ghul_config: GhulConfig;
    documents: TextDocuments<TextDocument>;

    constructor(
        edit_queue: EditQueue,

        config_event_emitter: ConfigEventEmitter,
        server_event_emitter: ServerEventEmitter,
        documents: TextDocuments<TextDocument>
    ) {
        this.edit_queue = edit_queue;
        this.documents = documents;

        this.server_event_emitter = server_event_emitter;

        config_event_emitter.onConfigAvailable((workspace: string, config: GhulConfig) => {
            this.workspace_root = workspace;
            this.ghul_config = config;
        });

        server_event_emitter.onListening(() => {
            this.analyseEntireProject();
        });
    }

    analyseEntireProject() {
        let config = this.ghul_config;

        let sourceFiles = <URL[]>[];    
       
        config.source.forEach(pattern => {
            sourceFiles
                .push(
                    ...globSync(pattern, { cwd: this.workspace_root, absolute: true, ignore: config.exclude ?? [] })
                        .filter(f => f.endsWith('.ghul'))
                        .map(f => pathToFileURL(f))
                );
        });

        // An open editor buffer can hold edits the user has not saved. Prefer
        // it over the file on disk so the analyser — on first analyse and on
        // every recycle — sees what the user is actually looking at.
        let open_source_by_uri = new Map<string, string>();

        for (let document of this.documents.all()) {
            open_source_by_uri.set(normalizeFileUri(document.uri), document.getText());
        }

        let documents = sourceFiles.map((uri: URL) => {
            let mapped = uri.toString();

            let open_source = open_source_by_uri.get(normalizeFileUri(mapped));

            let source = open_source !== undefined
                ? open_source
                : readFileSync(fileURLToPath(uri)).toString();

            return {
                uri: mapped,
                source
            }
        });

        // An open document need not be on disk: an editor can hold a file it
        // has not saved, and a client that keeps its documents in memory
        // saves none. If the project's patterns take it, it is a source all the same.
        let on_disk = new Set(documents.map(document => normalizeFileUri(document.uri)));

        let globs = config.source.map(glob => rootedGlob(this.workspace_root, glob));
        let exclude_globs = (config.exclude ?? []).map(glob => rootedGlob(this.workspace_root, glob));

        for (let [uri, source] of open_source_by_uri) {
            if (
                !on_disk.has(uri) &&
                sourceFilePath(uri, globs, exclude_globs)?.endsWith('.ghul')
            ) {
                documents.push({ uri, source });
            }
        }

        // Declare which of this project's files are open before the first
        // edit, so the analyser scopes editor-only hints from the very first
        // compile.
        let open_uris = documents
            .map(document => document.uri)
            .filter(uri => open_source_by_uri.has(normalizeFileUri(uri)));

        this.edit_queue.sendOpenFiles(open_uris);

        this.edit_queue.start(documents);
    }
}
