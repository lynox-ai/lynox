/**
 * The document reader's child process ships wherever the engine does: in the npm package and in
 * the image. `extractDocumentText` starts it from `document-extract-child.js` beside its own
 * module, so the build has to emit that file into `dist/core/`, the package has to carry
 * `dist/`, and the image has to copy the built `dist/` whole. A change to any of the three that
 * dropped the file would leave every PDF and Word upload unread, with no test of the reader
 * itself failing, because those run from the TypeScript source.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

describe('the document reader ships with the engine', () => {
	it('starts its child from the file the build emits beside it', () => {
		const source = read('src/core/document-extract.ts');
		expect(source).toContain("join(dirname(here), 'document-extract-child.js')");
		expect(existsSync(join(ROOT, 'src/core/document-extract-child.ts'))).toBe(true);
	});

	it('is compiled: the build reads all of src/ and leaves out only tests', () => {
		const tsconfig = JSON.parse(read('tsconfig.json')) as { include?: string[]; exclude?: string[]; compilerOptions?: { rootDir?: string; outDir?: string } };
		expect(tsconfig.include).toEqual(['src']);
		expect(tsconfig.exclude).toEqual(['src/**/*.test.ts', 'tests']);
		expect(tsconfig.compilerOptions?.outDir).toBe('dist');
	});

	it('is in the npm package', () => {
		const pkg = JSON.parse(read('package.json')) as { files?: string[] };
		expect(pkg.files).toContain('dist/');
		const npmignore = existsSync(join(ROOT, '.npmignore')) ? read('.npmignore') : '';
		expect(npmignore).not.toMatch(/document-extract|dist\/core/);
	});

	it('is in the image: the runtime copies the built dist/ whole', () => {
		const dockerfile = read('Dockerfile');
		expect(dockerfile).toMatch(/^COPY src\/ src\/$/m);
		expect(dockerfile).toMatch(/^COPY --from=build-engine \/app\/dist\/ \/app\/dist\/$/m);
	});
});
