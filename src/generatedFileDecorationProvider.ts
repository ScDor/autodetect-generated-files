import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

export class GeneratedFileDecorationProvider {
	private regexPatterns: RegExp[] = [];
	private gitAttributes: string[] = [];
	private hasRunGit = false;
	private excludePatterns: string[] = [];
	private maxSearchLines: number = 5;
	private maxSearchChars: number = 1024;

	private cache = new Map<string, { generated: boolean; retry: boolean }>();

	getGeneratedFiles(): string[] {
		const generated: string[] = [];
		for (const [uriStr, entry] of this.cache.entries()) {
			if (entry.generated) {
				try {
					const uri = vscode.Uri.parse(uriStr);
					const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
					if (workspaceFolder) {
						const relativePath = path.relative(workspaceFolder.uri.fsPath, uri.fsPath);
						generated.push(relativePath);
					} else {
						generated.push(uri.fsPath);
					}
				} catch (e) {
					// skip
				}
			}
		}
		return generated;
	}

	constructor() {
		this.loadConfig();
	}

	private loadConfig() {
		const config = vscode.workspace.getConfiguration('autodetectGenerated');
		this.regexPatterns = (config.get<string[]>('regexPatterns') || []).reduce((acc, p) => {
			try {
				acc.push(new RegExp(p));
			} catch (e) {
				console.error(`Invalid regex pattern: ${p}`, e);
			}
			return acc;
		}, [] as RegExp[]);
		this.gitAttributes = config.get<string[]>('gitAttributes') || [];
		this.excludePatterns = config.get<string[]>('excludePatterns') || [];
		this.maxSearchLines = config.get<number>('maxSearchLines') ?? 5;
		this.maxSearchChars = config.get<number>('maxSearchChars') ?? 1024;
		this.cache.clear();
	}

	refresh() {
		this.loadConfig();
	}

	update(uri: vscode.Uri) {
		this.cache.delete(uri.toString());
	}

	async checkAndCache(uri: vscode.Uri, force = false): Promise<boolean> {
		if (uri.scheme !== 'file') {
			return false;
		}

		const key = uri.toString();
		const previous = this.cache.get(key);
		if (!force && previous && !previous.retry) {
			return previous.generated;
		}

		// Replacing the entry invalidates older reads, as do deletion and refresh.
		const entry = { generated: previous?.generated ?? false, retry: false };
		this.cache.set(key, entry);
		const result = await this.checkFile(uri);
		entry.retry = result === undefined;
		if (this.cache.get(key) !== entry || result === undefined) {
			return Boolean(this.cache.get(key)?.generated);
		}

		entry.generated = result;
		if (result || previous?.generated) {
			vscode.commands.executeCommand('autodetect-generated.syncReadOnly');
		}
		return result;
	}

	private async checkFile(uri: vscode.Uri): Promise<boolean | undefined> {
		if (this.excludePatterns.length > 0) {
			const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
			const relativePath = workspaceFolder ? path.relative(workspaceFolder.uri.fsPath, uri.fsPath) : uri.fsPath;

			for (const pattern of this.excludePatterns) {
				const regex = new RegExp(pattern.replace(/\*/g, '.*').replace(/\?/g, '.'));
				if (regex.test(relativePath)) {
					return false;
				}
			}
		}

		const git = await this.checkGitAttributes(uri);
		if (git) return true;
		const content = await this.checkContent(uri);
		if (content) return true;
		// Only two definite negatives can remove existing protection.
		return git === undefined || content === undefined ? undefined : false;
	}

	private async checkGitAttributes(uri: vscode.Uri): Promise<boolean | undefined> {
		if (this.gitAttributes.length === 0) {
			return false;
		}

		const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
		const cwd = workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(uri.fsPath);

		return new Promise((resolve) => {
			const args = ['check-attr', ...this.gitAttributes, '--', uri.fsPath];

			// Keep Git's no-repository diagnostic stable across locales.
			const options = { cwd, timeout: 1000, env: { ...process.env, LC_ALL: 'C' } };
			cp.execFile('git', args, options, (err, stdout, stderr) => {
				if (err) {
					// Support header-only workspaces without Git, but retry if Git disappeared.
					const noGit = err.code === 'ENOENT' && !this.hasRunGit;
					const outsideRepo = stderr?.startsWith('fatal: not a git repository (or any ');
					resolve(noGit || outsideRepo ? false : undefined);
					return;
				}

				this.hasRunGit = true;
				const lines = stdout.toString().split('\n');
				for (const line of lines) {
					const parts = line.split(': ');
					if (parts.length >= 3) {
						const attrName = parts[1].trim();
						const attrValue = parts[2].trim();

						if (this.gitAttributes.includes(attrName) && (attrValue === 'set' || attrValue === 'true')) {
							resolve(true);
							return;
						}
					}
				}
				resolve(false);
			});
		});
	}

	private async checkContent(uri: vscode.Uri): Promise<boolean | undefined> {
		if (this.regexPatterns.length === 0) {
			return false;
		}

		try {
			let text = '';
			if (uri.scheme === 'file') {
				if (this.maxSearchChars <= 0) {
					text = await fs.promises.readFile(uri.fsPath, 'utf-8');
				} else {
					const fd = await fs.promises.open(uri.fsPath, 'r');
					const buffer = Buffer.alloc(this.maxSearchChars);
					const { bytesRead } = await fd.read(buffer, 0, this.maxSearchChars, 0);
					await fd.close();
					text = buffer.slice(0, bytesRead).toString('utf-8');
				}
			} else {
				const uint8Array = await vscode.workspace.fs.readFile(uri);
				if (this.maxSearchChars <= 0) {
					text = new TextDecoder('utf-8').decode(uint8Array);
				} else {
					text = new TextDecoder('utf-8').decode(uint8Array.slice(0, this.maxSearchChars));
				}
			}

			if (this.maxSearchLines > 0) {
				const lines = text.split('\n');
				text = lines.slice(0, this.maxSearchLines).join('\n');
			}

			for (const regex of this.regexPatterns) {
				if (regex.test(text)) {
					return true;
				}
			}
		} catch (e) {
			return undefined;
		}
		return false;
	}
}
