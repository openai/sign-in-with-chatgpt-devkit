import { readFileSync } from 'node:fs';

// Vite follows CSS font URLs but does not copy adjacent licence files.
/**
 * @param {{ licenseFile?: string, includeDevKitFonts?: boolean }} [options]
 * @returns {import('vite').Plugin}
 */
export function includeThirdPartyNotices({ licenseFile = 'LICENSE', includeDevKitFonts = true } = {}) {
  return {
    name: 'include-third-party-notices',
    apply: 'build',
    generateBundle() {
      const files = [
        ['LICENSE', licenseFile],
        ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
        ['docs/dependency-inventory.json', 'docs/dependency-inventory.json'],
      ];
      if (includeDevKitFonts) {
        for (const path of ['assets/fonts/inter-OFL.txt', 'assets/fonts/open-sans-OFL.txt']) {
          files.push([path, path]);
        }
      }
      for (const [fileName, sourcePath] of files) {
        const source = readFileSync(new URL(`../${sourcePath}`, import.meta.url), 'utf8');
        this.emitFile({
          type: 'asset',
          fileName,
          source,
        });
      }
    },
  };
}
