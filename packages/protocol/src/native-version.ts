export function stableAtLeast(version: string | undefined, minimum: string): version is string {
  if (!version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return false;
  const actual = version.split('.').map(Number);
  if (!actual.every(Number.isSafeInteger)) return false;
  const required = minimum.split('.').map(Number);
  const difference = actual.findIndex((part, index) => part !== required[index]);
  return difference === -1 || actual[difference]! > required[difference]!;
}
