import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import { GeneratedFileDecorationProvider } from '../../generatedFileDecorationProvider';

vi.mock('vscode', () => {
	class EventEmitter {
		event = vi.fn();
		fire = vi.fn();
	}
	return {
		EventEmitter,
		workspace: {
			getConfiguration: vi.fn(),
			getWorkspaceFolder: vi.fn(),
			fs: {
				readFile: vi.fn(),
			},
		},
		commands: {
			executeCommand: vi.fn(),
		},
		Uri: {
			file: (path: string) => ({
				fsPath: path,
				path: path,
				scheme: 'file',
				toString: () => `file://${path}`,
			}),
			parse: (uri: string) => ({
				fsPath: uri.replace('file://', ''),
				path: uri.replace('file://', ''),
				scheme: uri.split(':')[0],
				toString: () => uri,
			}),
		},
	};
});

vi.mock('child_process', () => ({
	execFile: vi.fn(),
}));

vi.mock('fs', () => ({
	promises: {
		open: vi.fn(),
	},
}));

describe('GeneratedFileDecorationProvider', () => {
	let provider: GeneratedFileDecorationProvider;
	let mockConfig: any;

	beforeEach(() => {
		vi.clearAllMocks();
		mockConfig = {
			get: vi.fn((key: string) => {
				if (key === 'regexPatterns') return ['@generated'];
				if (key === 'gitAttributes') return ['generated'];
				if (key === 'excludePatterns') return [];
				if (key === 'maxSearchLines') return 5;
				if (key === 'maxSearchChars') return 1024;
				return undefined;
			}),
		};
		(vscode.workspace.getConfiguration as any).mockReturnValue(mockConfig);
		provider = new GeneratedFileDecorationProvider();
	});

	it('should be initialized with default config', () => {
		expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith('autodetectGenerated');
	});

	describe('checkAndCache', () => {
		it('should return false for non-file schemes', async () => {
			const uri = vscode.Uri.parse('http://example.com');
			expect(await provider.checkAndCache(uri)).toBe(false);
			expect(cp.execFile).not.toHaveBeenCalled();
			expect(fs.promises.open).not.toHaveBeenCalled();
			expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
			expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
		});

		it('should detect and cache generated files', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/test/file.ts: generated: set');
			});

			const result1 = await provider.checkAndCache(uri as any);
			expect(result1).toBe(true);
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith('autodetect-generated.syncReadOnly');

			// Second call should use cache
			vi.clearAllMocks();
			const result2 = await provider.checkAndCache(uri as any);
			expect(result2).toBe(true);
			expect(cp.execFile).not.toHaveBeenCalled();
			expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
		});

		it('should return false for non-generated files', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/test/file.ts: generated: unset');
			});
			(fs.promises.open as any).mockRejectedValue(new Error('File not found'));

			const result = await provider.checkAndCache(uri as any);
			expect(result).toBe(false);
		});
	});

	describe('checkGitAttributes', () => {
		it('should detect generated file via git attributes (set)', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue({ uri: { fsPath: '/test' } });
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/test/file.ts: generated: set');
			});

			const result = await (provider as any).checkGitAttributes(uri as any);
			expect(result).toBe(true);
		});
	});

	describe('getGeneratedFiles', () => {
		it('keeps a workspace-relative path when only the absolute path is excluded', async () => {
			const settings = { excludePatterns: ['/work/gen.ts'], gitAttributes: ['generated'] };
			mockConfig.get.mockImplementation((key: keyof typeof settings) => settings[key]);
			provider.refresh();
			const uri = vscode.Uri.file('/work/gen.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue({ uri: { fsPath: '/work' } });
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/work/gen.ts: generated: set');
			});

			await provider.checkAndCache(uri as any);
			const generated = provider.getGeneratedFiles();
			expect(generated).toContain('gen.ts');
		});

		it('should return absolute paths for generated files outside workspace', async () => {
			const uri = vscode.Uri.file('/outside/gen.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue(undefined);
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/outside/gen.ts: generated: set');
			});

			await provider.checkAndCache(uri as any);
			const generated = provider.getGeneratedFiles();
			expect(generated).toContain('/outside/gen.ts');
		});
	});

	describe('edge cases and error handling', () => {
		it('should handle invalid regex patterns gracefully', () => {
			mockConfig.get.mockImplementation((key: string) => {
				if (key === 'regexPatterns') return ['[invalid'];
				return [];
			});
			const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			provider.refresh();
			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('should handle git check-attr errors', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(new Error('git error'));
			});
			const result = await (provider as any).checkGitAttributes(uri as any);
			expect(result).toBe(false);
		});

		it('should handle missing git attributes values', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, 'only: two: parts'); // Should have at least 3 parts when split by ': '
			});
			const result = await (provider as any).checkGitAttributes(uri as any);
			expect(result).toBe(false);
		});

		it('should call update and refresh', () => {
			const uri = vscode.Uri.file('/test/file.ts');
			provider.update(uri as any);
			provider.refresh();
		});

		it('should handle git check-attr with multiple lines', async () => {
			const uri = vscode.Uri.file('/test/file.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue({ uri: { fsPath: '/test' } });
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, 'other: attr: unset\n/test/file.ts: generated: set');
			});

			const result = await (provider as any).checkGitAttributes(uri as any);
			expect(result).toBe(true);
		});
	});

	describe('header detection through checkAndCache', () => {
		function configureHeader(maxSearchLines: number, maxSearchChars: number) {
			const settings = { regexPatterns: ['@generated$'], maxSearchLines, maxSearchChars };
			mockConfig.get.mockImplementation((key: keyof typeof settings) => settings[key]);
			provider.refresh();
		}

		function mockHeaderRead(read: (buffer: Buffer) => Promise<{ bytesRead: number }>) {
			const close = vi.fn();
			vi.mocked(fs.promises.open).mockResolvedValueOnce({ read, close } as unknown as fs.promises.FileHandle);
			return close;
		}

		it('closes the file and leaves it unprotected when reading the header fails', async () => {
			configureHeader(5, 1024);
			const close = mockHeaderRead(vi.fn().mockRejectedValue(new Error('read error')));

			expect(await provider.checkAndCache(vscode.Uri.file('/test/error.ts'))).toBe(false);
			expect(close).toHaveBeenCalledOnce();
			expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
		});

		it.each([
			[2, 1024, true],
			[1, 1024, false],
			[0, 16, true],
			[0, 15, false],
		] as const)('checks %i lines and %i bytes', async (lines, bytes, expected) => {
			configureHeader(lines, bytes);
			const close = mockHeaderRead(async (buffer) => ({ bytesRead: buffer.write('first\n@generated') }));

			expect(await provider.checkAndCache(vscode.Uri.file('/test/file.ts'))).toBe(expected);
			expect(close).toHaveBeenCalledOnce();
		});

		it('reads the entire file when both limits are zero', async () => {
			configureHeader(0, 0);
			const uri = vscode.Uri.file('/test/file.ts');
			fs.promises.readFile = vi.fn().mockResolvedValue('first\n'.repeat(200) + '@generated');

			expect(await provider.checkAndCache(uri)).toBe(true);
			expect(fs.promises.readFile).toHaveBeenCalledWith(uri.fsPath, 'utf-8');
		});
	});

	describe('exclusion patterns', () => {
		it.each([
			['/work', '/work/gen.ts', 'gen.ts'],
			[undefined, '/outside/gen.ts', '/outside/gen.ts'],
		])('matches the protection path for %s and %s before detection', async (root, file, pattern) => {
			const settings = { excludePatterns: [pattern], gitAttributes: ['generated'], regexPatterns: ['@generated'] };
			mockConfig.get.mockImplementation((key: keyof typeof settings) => settings[key]);
			provider.refresh();
			vi.mocked(vscode.workspace.getWorkspaceFolder).mockReturnValue(
				root ? { uri: vscode.Uri.file(root), name: 'work', index: 0 } : undefined,
			);

			expect(await provider.checkAndCache(vscode.Uri.file(file))).toBe(false);
			expect(cp.execFile).not.toHaveBeenCalled();
			expect(fs.promises.open).not.toHaveBeenCalled();
			expect(provider.getGeneratedFiles()).toEqual([]);
		});

		it('should exclude files matching glob patterns', async () => {
			mockConfig.get.mockImplementation((key: string) => {
				if (key === 'regexPatterns') return ['@generated'];
				if (key === 'gitAttributes') return ['generated'];
				if (key === 'excludePatterns') return ['*.test.ts'];
				return undefined;
			});
			provider.refresh();

			const uri = vscode.Uri.file('/work/gen.test.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue({ uri: { fsPath: '/work' } });
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/work/gen.test.ts: generated: set');
			});

			const result = await provider.checkAndCache(uri as any);
			expect(result).toBe(false);
		});

		it('should exclude files matching complex glob patterns', async () => {
			mockConfig.get.mockImplementation((key: string) => {
				if (key === 'excludePatterns') return ['**/temp/*'];
				return [];
			});
			provider.refresh();

			const uri = vscode.Uri.file('/work/src/temp/file.ts');
			(vscode.workspace.getWorkspaceFolder as any).mockReturnValue({ uri: { fsPath: '/work' } });
			(cp.execFile as any).mockImplementation((cmd: string, args: any, opts: any, cb: any) => {
				cb(null, '/work/src/temp/file.ts: generated: set');
			});

			const result = await provider.checkAndCache(uri as any);
			expect(result).toBe(false);
		});
	});
});
