// Product versions: the `vX.Y.Z` (or `vX.Y.Z-beta.N`) releases a product's repo has published.

const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

// Semantic Versioning's order for two pre-release identifiers: numbers by value, and below words.
function compareIdentifiers(a: string, b: string): number {
  const [aIsNumber, bIsNumber] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  if (aIsNumber && bIsNumber) return Number(a) - Number(b);
  if (aIsNumber !== bIsNumber) return aIsNumber ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePreReleases(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  // A stable version is above its own pre-releases.
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const [as, bs] = [a.split('.'), b.split('.')];
  const shared = as.slice(0, bs.length).map((part, i) => compareIdentifiers(part, bs[i] ?? ''));
  return shared.find((order) => order !== 0) ?? as.length - bs.length;
}

// Highest version first; tags that aren't versions are left out.
export function newestVersions(tags: readonly string[]): string[] {
  return tags
    .flatMap((tag) => {
      const match = SEMVER_TAG.exec(tag);
      return match ? [{ tag, core: match.slice(1, 4).map(Number), pre: match[4] }] : [];
    })
    .sort((a, b) => {
      const core = b.core.map((part, i) => part - (a.core[i] ?? 0)).find((difference) => difference !== 0);
      return core ?? comparePreReleases(b.pre, a.pre);
    })
    .map(({ tag }) => tag);
}

// `v1.0.0-beta.3` for the released commit itself, `v1.0.0-beta.3 + 5 commits` for a later one.
export const describeVersion = (tag: string, commitsAfter: number): string =>
  commitsAfter === 0 ? tag : `${tag} + ${commitsAfter} commit${commitsAfter === 1 ? '' : 's'}`;
