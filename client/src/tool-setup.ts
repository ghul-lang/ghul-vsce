import { homedir } from 'os';
import { delimiter } from 'path';

import {
	ConfigurationTarget, Disposable, ExtensionContext, OutputChannel, ProgressLocation, Uri, commands, env, window, workspace
} from 'vscode';

import { FoundTool, Machine, NoConnection, findTool, installTool, installerFor } from './ghul-tool';

const INSTRUCTIONS = 'https://github.com/ghul-lang/ghul-cli#installing';

const INSTALL = 'Install';
const NOT_NOW = 'Not Now';
const NEVER = "Don't Ask Again";
const TRY_AGAIN = 'Try Again';
const SHOW_LOG = 'Show Log';
const HOW = 'How to Install';

// Which ghul the extension runs, and the offer to install one where there is
// none.
export class ToolSetup {
	private tool: FoundTool | null;

	// One offer a session: a folder can hold many projects, and each of them
	// needs the same ghul.
	private offered = false;
	private installing = false;

	constructor(
		private readonly context: ExtensionContext,
		private readonly output: () => OutputChannel,
		private readonly restart: () => Promise<void>
	) {
		this.tool = this.find();
		this.updateTerminals();
	}

	// What the server is told: the ghul to run, and that this client offers
	// to install one, so the server leaves saying it is missing to us.
	get serverOptions() {
		return { toolPath: this.tool?.command ?? null, offersTool: true };
	}

	register(): Disposable[] {
		return [
			commands.registerCommand('ghul.installTool', () => this.install()),

			workspace.onDidChangeConfiguration(async e => {
				if (e.affectsConfiguration('ghul.toolPath')) {
					this.tool = this.find();
					this.updateTerminals();
					await this.restart();
				}
			})
		];
	}

	// The server could not find ghul for a project that needs it.
	async missing() {
		if (this.offered || this.installing) {
			return;
		}

		this.offered = true;

		const named = this.setting<string>('toolPath');

		if (named) {
			window.showErrorMessage(`ghūl: could not find ${named}. Set ghul.toolPath to the full path of the ghul command-line tool, or remove the setting.`);
			return;
		}

		// It can have been installed since the extension started.
		const found = this.find();

		if (found && !this.tool) {
			await this.use(found);
			return;
		}

		if (!installerFor(this.machine())) {
			await this.explain(
				'ghūl: to analyze this project, install the ghul command-line tool. The extension can\'t download it for this machine, ' +
				'but you can install it with the .NET SDK: dotnet tool install -g ghul.cli');
			return;
		}

		const mode = this.setting<string>('installTool') ?? 'ask';

		if (mode === 'never') {
			await this.explain('ghūl: to analyze this project, install the ghul command-line tool.');
			return;
		}

		if (mode === 'always') {
			await this.install();
			return;
		}

		const answer = await window.showInformationMessage(
			'ghūl: the extension uses the ghul command-line tool to analyze this project, and ghul isn\'t installed. ' +
			'Do you want to download it from GitHub and install it for your user account?',
			INSTALL, NOT_NOW, NEVER);

		if (answer === INSTALL) {
			await this.install();
		} else if (answer === NEVER) {
			await workspace.getConfiguration('ghul').update('installTool', 'never', ConfigurationTarget.Global);
		}
	}

	async install() {
		if (this.installing) {
			return;
		}

		this.installing = true;

		const log = (line: string) => this.output().appendLine(line);

		let found: FoundTool;

		try {
			found = await window.withProgress(
				{ location: ProgressLocation.Notification, title: 'ghūl: installing the ghul command-line tool' },
				() => installTool(this.machine(), workspace.getConfiguration('http').get<string>('proxy'), log));
		} catch (e) {
			this.installing = false;

			const detail = e instanceof Error ? e.message : String(e);

			log(`could not install ghul: ${detail}`);

			this.askToRetry(e instanceof NoConnection
				? `ghūl: could not download ghul: ${detail}. Check your network connection, then try again.`
				: `ghūl: could not install ghul: ${detail}`);

			return;
		}

		this.installing = false;

		log(`installed ${found.command}`);

		await this.use(found);

		window.showInformationMessage(found.missing_from_path
			? 'ghūl: ghul is installed. To use it in a terminal in VS Code, open a new terminal.'
			: 'ghūl: ghul is installed.');
	}

	private async askToRetry(message: string) {
		const answer = await window.showErrorMessage(message, TRY_AGAIN, SHOW_LOG);

		if (answer === TRY_AGAIN) {
			await this.install();
		} else if (answer === SHOW_LOG) {
			this.output().show();
		}
	}

	private async explain(message: string) {
		if (await window.showErrorMessage(message, HOW) === HOW) {
			await env.openExternal(Uri.parse(INSTRUCTIONS));
		}
	}

	private async use(found: FoundTool) {
		this.tool = found;
		this.updateTerminals();
		await this.restart();
	}

	private find(): FoundTool | null {
		return findTool(this.setting<string>('toolPath'), this.machine());
	}

	// A terminal gets the same ghul as the editor, where its PATH lacks it.
	private updateTerminals() {
		const variables = this.context.environmentVariableCollection;

		variables.clear();

		if (this.tool?.missing_from_path) {
			variables.description = 'Adds the directory that holds the ghul command-line tool';

			// A login shell's profile can set PATH again after the terminal
			// starts, so it is added once the shell is ready as well.
			variables.append('PATH', delimiter + this.tool.missing_from_path,
				{ applyAtProcessCreation: true, applyAtShellIntegration: true });
		}
	}

	private setting<T>(name: string): T | null | undefined {
		return workspace.getConfiguration('ghul').get<T | null>(name);
	}

	private machine(): Machine {
		return { platform: process.platform, arch: process.arch, env: process.env, home: homedir() };
	}
}
