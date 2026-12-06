export declare function resolvePackageJson(pkgName: string, fromDir: string): string | undefined;

export declare function copyPackageTree(
  pkgName: string,
  fromDir: string,
  targetNodeModules: string,
  copied?: Set<string>,
  optional?: boolean,
): Set<string>;
